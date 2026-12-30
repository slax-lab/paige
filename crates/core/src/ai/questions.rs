//! The life of a question: who answers it, the stream of its answer, and the queue.
//!
//! A question is a `qa` record. `claim` names the device that works on it, so that one computer of several answers a
//! queued question, and so that an app that stopped does not leave a question without an end.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{Notify, mpsc};
use tokio::task::AbortHandle;
use tokio::time::Instant;

use super::prompt::Reading;
use super::{Prompt, daily, prompt, source};
use crate::store::now_ms;
use crate::sync::Computer;
use crate::{App, Error, Place, Record, Result, Store, sync};

pub const KIND: &str = "qa";
/// A claim that is older than this belongs to a device that stopped. It is longer than the longest answer.
const LEASE_MS: u64 = 10 * 60 * 1000;
/// The time between a claim and the answer. Other computers get the claim by sync in this time.
const QUEUE_WAIT: Duration = Duration::from_secs(5);
/// How often a computer looks for claims that became too old.
const QUEUE_CHECK: Duration = Duration::from_secs(60);
/// The interface gets the text at most this often.
const EVENT_GAP: Duration = Duration::from_millis(50);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Answering,
    Done,
    Queued,
    Failed,
    Stopped,
}

/// The same shape as `Question` in src/commands.ts.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote_id: Option<String>,
    /// The highlight whose note goes to the model with this question. The reader asked from its conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reaction: bool,
    /// Empty for a conversation that is not about one book.
    pub book_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
    #[serde(flatten)]
    pub reading: Reading,
    #[serde(alias = "reply")]
    pub question: String,
    pub answer: String,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Claim {
    device: String,
    at: u64,
}

/// The record of a question.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Stored {
    #[serde(flatten, serialize_with = "store_question")]
    question: Question,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claim: Option<Claim>,
    /// Only a queued question has it. The computer that answers does not need the book.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt: Option<Prompt>,
    /// The device that asked. A phone answers only its own questions from the queue. An older app does not save it.
    #[serde(default, rename = "askedBy", skip_serializing_if = "Option::is_none")]
    asked_by: Option<String>,
}

/// Older queues require the field `question`. They must skip replies or they will discard the topic and quote.
fn store_question<S: serde::Serializer>(question: &Question, serializer: S) -> std::result::Result<S::Ok, S::Error> {
    if question.topic_id.is_none() {
        return question.serialize(serializer);
    }
    let mut data = serde_json::to_value(question).map_err(serde::ser::Error::custom)?;
    if let Some(fields) = data.as_object_mut()
        && let Some(text) = fields.remove("question")
    {
        fields.insert("reply".into(), text);
    }
    data.serialize(serializer)
}

/// Who answers a question. The same shape as `AiRoute` in src/commands.ts.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    via: Via,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

impl Route {
    const LOCAL: Self = Self {
        via: Via::Local,
        name: None,
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Via {
    Local,
    Computer,
    None,
}

impl Via {
    fn name(self) -> &'static str {
        match self {
            Self::Local => "this device",
            Self::Computer => "another computer",
            Self::None => "nobody",
        }
    }
}

/// The work of this app on a question. Whoever removes it from the map writes the end of the question.
struct Work {
    run: u64,
    text: String,
    queued: bool,
    task: Option<AbortHandle>,
}

#[derive(Default)]
pub struct Running {
    work: Mutex<HashMap<String, Work>>,
    changing: Mutex<()>,
    /// Tells `watch` that a source or the work changed.
    pub wake: Notify,
}

impl Running {
    /// Hold this while you change the record of a question together with its work, or decide about one from the other.
    /// Without it, another task sees only one half of the change, or saves an old record over a new one.
    pub fn change(&self) -> MutexGuard<'_, ()> {
        self.changing.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn work(&self) -> MutexGuard<'_, HashMap<String, Work>> {
        self.work.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn start(&self, id: &str, queued: bool) -> u64 {
        let run = random();
        let work = Work {
            run,
            text: String::new(),
            queued,
            task: None,
        };
        if let Some(old) = self.work().insert(id.into(), work) {
            old.stop();
        }
        run
    }

    fn set_task(&self, id: &str, run: u64, task: AbortHandle) {
        match self.work().get_mut(id) {
            Some(work) if work.run == run => work.task = Some(task),
            // The work ended or was stopped before this call.
            _ => task.abort(),
        }
    }

    /// Ends one run. Returns its text, or `None` if another caller ended it.
    fn end(&self, id: &str, run: u64) -> Option<String> {
        let mut work = self.work();
        if work.get(id)?.run != run {
            return None;
        }
        work.remove(id).map(|work| work.text)
    }

    /// Stops the work on a question. Returns the text so far.
    fn stop(&self, id: &str) -> Option<String> {
        let work = self.work().remove(id)?;
        work.stop();
        Some(work.text)
    }

    pub fn stop_all(&self) {
        for (_, work) in self.work().drain() {
            work.stop();
        }
    }
}

impl Work {
    /// Dropping the future also stops the program or the request.
    fn stop(&self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

pub fn random() -> u64 {
    RandomState::new().hash_one(now_ms())
}

fn claim(app: &App) -> Result<Option<Claim>> {
    Ok(Some(Claim {
        device: app.device_id()?,
        at: now_ms(),
    }))
}

impl Stored {
    fn is_mine(&self, device: &str) -> bool {
        self.claim.as_ref().is_some_and(|claim| claim.device == device)
    }

    fn is_free(&self) -> bool {
        self.claim
            .as_ref()
            .is_none_or(|claim| claim.at.saturating_add(LEASE_MS) < now_ms())
    }

    /// What the interface shows.
    fn view(mut self, app: &App) -> Question {
        let running = app.ai().running.work();
        if let Some(work) = running.get(&self.question.id) {
            self.question.answer.clone_from(&work.text);
        } else if self.question.status == Status::Answering && self.is_free() {
            if self.prompt.is_some() {
                self.question.status = Status::Queued;
            } else {
                self.question.status = Status::Failed;
                self.question.error_code = Some("interrupted".into());
            }
        }
        self.question
    }
}

/// A computer uses its own source first. A phone asks a computer first, and uses its own API when none can answer. The user
/// can also put the API first.
/// `whole_book` is for a translation or a plugin. A phone stops an app in the background, so only a computer does them.
pub async fn route(app: &App, whole_book: bool) -> Result<Route> {
    let route = |via, name| Route { via, name };
    let own = || Ok::<_, Error>(source::selected(app)?.map(|source| route(Via::Local, Some(source.name()))));
    if (app.config().computer || (!whole_book && source::phone_first(app)?))
        && let Some(own) = own()?
    {
        return Ok(own);
    }
    let without_source = match sync::computer_online(app).await {
        Computer::Answers(name) => return Ok(route(Via::Computer, Some(name))),
        Computer::NoSource(name) => Some(name),
        Computer::Offline => None,
    };
    if !app.config().computer
        && !whole_book
        && let Some(own) = own()?
    {
        return Ok(own);
    }
    Ok(route(Via::None, without_source))
}

pub(super) fn ask(app: &App, args: super::Ask) -> Result<Question> {
    let super::Ask {
        mut book_id,
        place,
        here,
        question,
        topic_id,
        quote_id,
        highlight_id,
        reaction,
    } = args;
    let question = prompt::check_question(&question)?.to_string();
    let _change = app.ai().running.change();
    if reaction && (topic_id.is_none() || quote_id.is_some() || !matches!(question.as_str(), "👍" | "👎")) {
        return Err(Error::new("badRequest", "invalid reaction"));
    }
    if let Some(id) = &topic_id {
        let store = app.store()?;
        if !book_id.is_empty() || place.is_some() || here.is_some() {
            return Err(Error::new("badRequest", "invalid topic"));
        }
        let root = store
            .get::<Stored>(KIND, id)?
            .filter(|root| root.question.topic_id.is_none())
            .ok_or_else(|| Error::new("badRequest", "invalid topic"))?;
        // A full book deletion removes the topic and its replies, including queued prompts.
        book_id = root.question.book_id;
        if let Some(quote) = &quote_id
            && quote != id
            && store
                .get::<Stored>(KIND, quote)?
                .is_none_or(|item| item.question.topic_id.as_ref() != Some(id))
        {
            return Err(Error::new("badRequest", "invalid quote"));
        }
    } else if quote_id.is_some() {
        return Err(Error::new("badRequest", "a quote needs a topic"));
    }
    let reading = Reading::new(app, &book_id, here)?;
    let created_at = now_ms();
    answer(
        app,
        Question {
            id: format!("{created_at:x}{:016x}", random()),
            topic_id,
            quote_id,
            highlight_id,
            reaction,
            book_id,
            place,
            reading,
            question,
            answer: String::new(),
            status: Status::Answering,
            error_code: None,
            answered_by: None,
            created_at,
        },
    )
}

/// Puts a message without a question into the queue. This computer or another one writes it.
pub fn queue(app: &App, id: String, prompt: Prompt) -> Result<()> {
    let stored = Stored {
        question: Question {
            id,
            topic_id: None,
            quote_id: None,
            highlight_id: None,
            reaction: false,
            book_id: String::new(),
            place: None,
            reading: Reading::default(),
            question: String::new(),
            answer: String::new(),
            status: Status::Queued,
            error_code: None,
            answered_by: None,
            created_at: now_ms(),
        },
        claim: None,
        prompt: Some(prompt),
        asked_by: Some(app.device_id()?),
    };
    app.put(KIND, &stored.question.id, &stored)?;
    app.ai().running.wake.notify_one();
    Ok(())
}

pub fn retry(app: &App, id: &str) -> Result<Question> {
    if daily::is_daily(id) {
        return Err(Error::new("badRequest", "the app itself writes this message again"));
    }
    let store = app.store()?;
    let _change = app.ai().running.change();
    let stored = store
        .get::<Stored>(KIND, id)?
        .filter(|stored| has_topic(&store, stored))
        .ok_or_else(|| Error::not_found("the question"))?;
    if app.ai().running.work().get(id).is_some_and(|work| !work.queued) {
        return Ok(stored.view(app));
    }
    answer(
        app,
        Question {
            answer: String::new(),
            status: Status::Answering,
            error_code: None,
            answered_by: None,
            ..stored.question
        },
    )
}

/// Saves the question and starts the work on it. The caller holds `Running::change`.
fn answer(app: &App, question: Question) -> Result<Question> {
    let store = app.store()?;
    let id = question.id.clone();
    let stored = Stored {
        question: question.clone(),
        claim: claim(app)?,
        prompt: None,
        asked_by: Some(app.device_id()?),
    };
    let run = app.ai().running.start(&id, false);
    if let Err(error) = app.put(KIND, &id, &stored) {
        app.ai().running.end(&id, run);
        return Err(error);
    }
    start_task(app, &id, run, answer_now(app.clone(), store, stored, run));
    Ok(question)
}

/// Starts the task of a run. The run also ends when the library closes at the same time.
fn start_task(app: &App, id: &str, run: u64, work: impl Future<Output = ()> + Send + 'static) {
    let (library, name) = (app.clone(), id.to_string());
    let task = tokio::spawn(async move {
        tokio::select! {
            () = work => {}
            () = library.closed() => {
                library.ai().running.end(&name, run);
            }
        }
    });
    app.ai().running.set_task(id, run, task.abort_handle());
}

/// Answers a question of this device with the route that is available now.
async fn answer_now(app: App, store: Arc<Store>, stored: Stored, run: u64) {
    let question = &stored.question;
    let work = async {
        let reading = match &question.reading {
            // An older app saved this question. The saved place is the best that is known.
            Reading { read_to: None, .. } => &Reading::new(&app, &question.book_id, None)?,
            reading => reading,
        };
        let place = question.place.as_ref();
        let prompt = if let Some(topic) = &question.topic_id {
            prompt::discussion(&app, topic, question)?
        } else if question.book_id.is_empty() {
            prompt::talk(&app, &question.id, &question.question).await?
        } else {
            let note = prompt::note(&app, question)?;
            prompt::build(&app, &question.book_id, place, reading, &note, &question.question).await?
        };
        or_wait(respond(&app, &question.id, run, &prompt).await, prompt)
    };
    let result = work.await;
    finish(&app, &store, &question.id, run, result);
}

/// Answers a question from the queue, unless another computer took it at the same time.
async fn answer_queued(app: App, store: Arc<Store>, id: String, prompt: Prompt, run: u64) {
    let wait = app.stand_ins().queue_wait.unwrap_or(QUEUE_WAIT);
    tokio::time::sleep(wait).await;
    let Ok(device) = app.device_id() else { return };
    let mine = |stored: &Stored| {
        stored.is_mine(&device) && stored.question.status == Status::Queued && has_topic(&store, stored)
    };
    let claimed = {
        let _change = app.ai().running.change();
        let Some(mut stored) = store.get::<Stored>(KIND, &id).ok().flatten().filter(mine) else {
            app.ai().running.end(&id, run);
            app.ai().running.wake.notify_one();
            return;
        };
        stored.question.status = Status::Answering;
        claim(&app).and_then(|claim| {
            stored.claim = claim;
            app.put(KIND, &id, &stored)
        })
    };
    let result = async {
        claimed?;
        let result = if app.config().computer {
            let name = stream(&app, &id, run, &Route::LOCAL, prompt.clone()).await;
            name.map(|name| format!("{} · {name}", app.config().device_name))
        } else {
            respond(&app, &id, run, &prompt).await
        };
        or_wait(result, prompt)
    }
    .await;
    finish(&app, &store, &id, run, result);
}

/// Without anybody who can answer, the question waits with its prompt.
fn or_wait(result: Result<String>, prompt: Prompt) -> Result<std::result::Result<String, Prompt>> {
    match result {
        Err(error) if matches!(error.code, "noSource" | "noComputer") => Ok(Err(prompt)),
        result => result.map(Ok),
    }
}

/// Answers with the route that is available now. A phone uses its own API if the computer goes away before the first
/// text. After it, the question fails, because two answers must not mix.
async fn respond(app: &App, id: &str, run: u64, prompt: &Prompt) -> Result<String> {
    // A phone that leaves the screen also stays awake while it looks for a computer.
    let _hold = app.devices().rest.hold();
    let route = route(app, false).await?;
    let result = stream(app, id, run, &route, prompt.clone()).await;
    let is_gone = |error: &Error| matches!(error.code, "noSource" | "noComputer" | "deviceOffline");
    let has_no_text = || {
        let running = app.ai().running.work();
        running
            .get(id)
            .is_some_and(|work| work.run == run && work.text.is_empty())
    };
    if route.via == Via::Computer
        && result.as_ref().is_err_and(is_gone)
        && has_no_text()
        && source::selected(app)?.is_some()
    {
        return stream(app, id, run, &Route::LOCAL, prompt.clone()).await;
    }
    result
}

/// Gets one answer and passes its text on. Returns the name for `answeredBy`.
async fn stream(app: &App, id: &str, run: u64, route: &Route, prompt: Prompt) -> Result<String> {
    app.log().info(&format!("question goes to {}", route.via.name()));
    // A phone that leaves the screen stays awake until the answer ends.
    let _hold = app.devices().rest.hold();
    let (send, mut pieces) = mpsc::channel(64);
    let answer = async {
        match route.via {
            Via::Local => source::answer_locally(app, prompt, send).await,
            Via::Computer => {
                let service = sync::ask_computer(app, prompt, send).await?;
                Ok(match &route.name {
                    Some(computer) => format!("{computer} · {service}"),
                    None => service,
                })
            }
            Via::None => Err(Error::new("noSource", "nobody can answer now")),
        }
    };
    tokio::pin!(answer);
    let mut result = None;
    let mut next_event = Instant::now();
    let mut changed = false;
    loop {
        tokio::select! {
            piece = pieces.recv() => match piece {
                Some(piece) => {
                    if let Some(work) = app.ai().running.work().get_mut(id).filter(|work| work.run == run) {
                        work.text.push_str(&piece);
                        changed = true;
                    }
                }
                // All text is here. The result comes at the same time or shortly after.
                None => return match result {
                    Some(result) => result,
                    None => answer.await,
                },
            },
            done = &mut answer, if result.is_none() => result = Some(done),
            () = tokio::time::sleep_until(next_event), if changed => {
                changed = false;
                next_event = Instant::now() + EVENT_GAP;
                let text = app.ai().running.work().get(id).map(|work| work.text.clone());
                emit(app, id, &text.unwrap_or_default(), Status::Answering, None);
            }
        }
    }
}

/// Writes the end of a question. `Ok(Err(prompt))` puts it into the queue.
fn finish(app: &App, store: &Arc<Store>, id: &str, run: u64, result: Result<std::result::Result<String, Prompt>>) {
    let _change = app.ai().running.change();
    // Another caller stopped the question.
    let Some(text) = app.ai().running.end(id, run) else {
        return;
    };
    match &result {
        Ok(Ok(_)) => app.log().info("question done"),
        Ok(Err(_)) => app.log().info("question waits for a computer"),
        Err(error) => app.log().failure("question", error),
    }
    let saved = app.device_id().and_then(|device| {
        // The question can be deleted or retried on another device while this one worked.
        let mine = |stored: &Stored| stored.is_mine(&device);
        let Some(mut stored) = store.get::<Stored>(KIND, id)?.filter(mine) else {
            return Ok(());
        };
        let question = &mut stored.question;
        question.answer = text;
        stored.claim = None;
        stored.prompt = None;
        match result {
            Ok(Ok(name)) => {
                question.status = Status::Done;
                question.answered_by = Some(name);
            }
            Ok(Err(prompt)) => {
                question.status = Status::Queued;
                question.answer.clear();
                stored.prompt = Some(prompt);
            }
            Err(error) => {
                question.status = Status::Failed;
                question.error_code = Some(error.code.into());
            }
        }
        save_end(app, &stored)
    });
    if let Err(error) = saved {
        app.log().failure("end of a question", &error);
        emit(app, id, "", Status::Failed, Some(error.code));
    }
    app.ai().running.wake.notify_one();
}

fn save_end(app: &App, stored: &Stored) -> Result<()> {
    let question = &stored.question;
    app.put(KIND, &question.id, stored)?;
    let code = question.error_code.as_deref();
    emit(app, &question.id, &question.answer, question.status, code);
    Ok(())
}

fn emit(app: &App, id: &str, text: &str, status: Status, code: Option<&str>) {
    let mut data = json!({ "id": id, "text": text, "status": status });
    if let Some(code) = code {
        data["errorCode"] = code.into();
    }
    app.emit("ai.answer", data);
}

pub fn stop(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    let _change = app.ai().running.change();
    let text = app.ai().running.stop(id);
    let Some(mut stored) = store.get::<Stored>(KIND, id)? else {
        return Ok(());
    };
    if matches!(stored.question.status, Status::Answering | Status::Queued) {
        stored.question.status = Status::Stopped;
        stored.question.answer = text.unwrap_or_default();
        stored.claim = None;
        stored.prompt = None;
        save_end(app, &stored)?;
    }
    app.ai().running.wake.notify_one();
    Ok(())
}

/// A reply can arrive before its topic. Keep it out of history, prompts and the queue until the topic arrives.
fn available(store: &Store) -> Result<Vec<Stored>> {
    let records = store.list::<Stored>(KIND)?;
    let topics: HashSet<_> = records
        .iter()
        .filter(|(_, stored)| stored.question.topic_id.is_none())
        .map(|(id, _)| id.clone())
        .collect();
    Ok(records
        .into_iter()
        .map(|(_, stored)| stored)
        .filter(|stored| stored.question.topic_id.as_ref().is_none_or(|id| topics.contains(id)))
        .collect())
}

/// The newest question comes first.
pub fn list(app: &App, book_id: Option<&str>) -> Result<Vec<Question>> {
    let mut questions: Vec<Question> = available(app.store()?.as_ref())?
        .into_iter()
        .filter(|stored| book_id.is_none_or(|id| stored.question.book_id == id && stored.question.topic_id.is_none()))
        .map(|stored| stored.view(app))
        .collect();
    questions.sort_by(|a, b| (b.created_at, &b.id).cmp(&(a.created_at, &a.id)));
    Ok(questions)
}

pub fn delete(app: &App, id: &str, with_replies: bool) -> Result<()> {
    let _change = app.ai().running.change();
    for reply in list(app, None)?.iter().filter(|q| q.topic_id.as_deref() == Some(id)) {
        if !with_replies {
            return Err(Error::new("hasReplies", "confirm deletion of the conversation"));
        }
        app.ai().running.stop(&reply.id);
        app.delete(KIND, &reply.id)?;
    }
    app.ai().running.stop(id);
    app.delete(KIND, id)?;
    app.ai().running.wake.notify_one();
    Ok(())
}

/// Only a deletion record permits removal. An unknown topic may arrive on a later page.
fn remove_deleted_replies(store: &Store, mut remove: impl FnMut(&str) -> Result<()>) -> Result<()> {
    let records = store.list::<Stored>(KIND)?;
    let ids: HashSet<_> = records.iter().map(|(id, _)| id).collect();
    for (id, stored) in &records {
        if let Some(topic) = &stored.question.topic_id
            && !ids.contains(topic)
            && store.is_known(KIND, topic)?
            && store.get::<serde_json::Value>(KIND, topic)?.is_none()
        {
            remove(id)?;
        }
    }
    Ok(())
}

/// A reply and its topic deletion can arrive in either order. The caller holds `Running::change`.
pub fn after_merge(app: &App, changed: &[Record]) -> Result<()> {
    if changed
        .iter()
        .any(|r| r.kind == KIND && (r.deleted || r.data["topicId"].is_string()))
    {
        let store = app.store()?;
        remove_deleted_replies(&store, |id| {
            app.ai().running.stop(id);
            app.delete(KIND, id)
        })?;
    }
    Ok(())
}

/// A queued prompt can include the original text. Do not send it without a live topic.
fn has_topic(store: &Store, stored: &Stored) -> bool {
    stored
        .question
        .topic_id
        .as_ref()
        .is_none_or(|id| matches!(store.get::<Stored>(KIND, id), Ok(Some(root)) if root.question.topic_id.is_none()))
}

/// Runs while the library is open. It answers the queue, and it stops work that is not necessary any more.
pub async fn watch(app: App) {
    let Ok(store) = app.store() else { return };
    let mut events = app.subscribe();
    loop {
        stop_lost(&app, &store);
        // A storage problem must not stop the queue for ever. The next check tries again.
        if let Err(error) = answer_next(&app, &store) {
            app.log().failure("queue of questions", &error);
        }
        let changed = async {
            loop {
                match events.recv().await {
                    Ok(event) if event.name == "records.changed" => {
                        let kinds = event.data["kinds"].as_array();
                        if kinds.is_some_and(|kinds| kinds.iter().any(|kind| kind == KIND)) {
                            return;
                        }
                    }
                    Ok(_) => {}
                    // This task was slow and missed events.
                    Err(_) => return,
                }
            }
        };
        tokio::select! {
            () = changed => {}
            () = app.ai().running.wake.notified() => {}
            // Without a source, this device takes no claims. A phone must rest, so it looks only after an event.
            () = tokio::time::sleep(QUEUE_CHECK), if app.config().computer && super::has_source(&app) => {}
        }
    }
}

/// Ends the questions that this device worked on when the app stopped. Runs before the library can get new questions.
pub fn recover(store: &Store, device: &str) -> Result<()> {
    // Older versions can delete a topic without seeing its replies.
    remove_deleted_replies(store, |id| store.delete(KIND, id))?;
    for (id, mut stored) in store.list::<Stored>(KIND)? {
        if !stored.is_mine(device) {
            continue;
        }
        stored.claim = None;
        if stored.prompt.is_some() {
            stored.question.status = Status::Queued;
        } else if stored.question.status == Status::Answering {
            stored.question.status = Status::Failed;
            stored.question.error_code = Some("interrupted".into());
        }
        store.put(KIND, &id, &stored)?;
    }
    Ok(())
}

/// Stops work on questions that another device stopped, deleted or took.
fn stop_lost(app: &App, store: &Store) {
    let Ok(device) = app.device_id() else { return };
    let _change = app.ai().running.change();
    let ids: Vec<String> = app.ai().running.work().keys().cloned().collect();
    for id in ids {
        let Ok(stored) = store.get::<Stored>(KIND, &id) else {
            continue;
        };
        if !stored.is_some_and(|stored| stored.is_mine(&device)) {
            app.ai().running.stop(&id);
        }
    }
}

/// Takes the oldest question of the queue. A device answers one queued question at a time.
fn answer_next(app: &App, store: &Arc<Store>) -> Result<()> {
    if !super::has_source(app) || app.ai().running.work().values().any(|work| work.queued) {
        return Ok(());
    }
    let device = app.device_id()?;
    let _change = app.ai().running.change();
    let waiting = |stored: &Stored| {
        (app.config().computer || stored.asked_by.as_ref() == Some(&device))
            && matches!(stored.question.status, Status::Queued | Status::Answering)
            && stored.prompt.is_some()
            && stored.is_free()
    };
    let queue = available(store)?.into_iter();
    let Some(mut stored) = queue.filter(waiting).min_by_key(|stored| stored.question.created_at) else {
        return Ok(());
    };
    let Some(prompt) = stored.prompt.clone() else {
        return Ok(());
    };
    let id = stored.question.id.clone();
    stored.question.status = Status::Queued;
    stored.claim = claim(app)?;
    app.put(KIND, &id, &stored)?;
    let run = app.ai().running.start(&id, true);
    start_task(
        app,
        &id,
        run,
        answer_queued(app.clone(), store.clone(), id.clone(), prompt, run),
    );
    Ok(())
}
