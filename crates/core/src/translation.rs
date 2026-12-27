//! The Chinese translation of a book. A computer with an AI source makes it part by part, and all devices get it by sync.
//!
//! Four kinds of records keep the writers apart, so a late write of the computer never brings back a job that the user
//! stopped on the phone:
//! - `translation`: what the user wants. The ID is the ID of the book.
//! - `translationSeen`: the user knows that the book is ready. The same ID. A late write of it never starts the work again.
//! - `translationWork`: which computer works on it, its last error and the names of the book. The same ID.
//! - `translationPart`: the finished text. The ID has the book, a hash of the unit and the number of the part. The
//!   paragraphs on the page of the user come first, in a record of their own, until the whole part is ready.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::{Digest, Sha1};
use tokio::sync::Notify;
use tokio::sync::broadcast::Receiver;
use tokio::time::Instant;

use crate::ai::answer_in_background;
use crate::app::{Event, args, reply, unknown};
use crate::book::{self, Chapter, Paragraph, Progress};
use crate::store::now_ms;
use crate::{AccountState, App, Error, Place, Result, Store, ai, library, plugins};

#[cfg(test)]
pub mod tests;
mod text;

use text::Names;

const JOB: &str = "translation";
const SEEN: &str = "translationSeen";
const WORK: &str = "translationWork";
const PART: &str = "translationPart";

/// A computer that wrote nothing for this time stopped. It is longer than the longest answer.
const LEASE_MS: u64 = 10 * 60 * 1000;
/// Other computers get the claim by sync in this time.
pub const CLAIM_WAIT: Duration = Duration::from_secs(5);
pub const CHECK: Duration = Duration::from_secs(60);
/// The pause after an error. It doubles up to the longest pause.
pub const FIRST_PAUSE: Duration = Duration::from_secs(60);
pub const LONGEST_PAUSE: Duration = Duration::from_secs(30 * 60);
/// The characters before a part that show the model the context.
const BEFORE: usize = 1000;
/// About the words on one or two pages. The user waits for them, so they go to the model before the rest of the part.
const PAGE_WORDS: usize = 250;
/// The end of the ID of these paragraphs.
const PAGE: &str = "/page";

#[derive(Default)]
pub struct State {
    /// Tells `watch` that the AI source changed.
    pub wake: Notify,
    /// The last answer of `finished` for each book. Only a new start or another count of parts can change it.
    checked: Mutex<HashMap<String, (u64, usize, bool)>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub unit: String,
    pub start: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Job {
    /// `false` after the user stopped the work.
    active: bool,
    /// The time of the last start.
    at: u64,
    /// The page of the user at the last start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    here: Option<Point>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Seen {
    /// The `at` of the job. After a new start, the user hears again.
    at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    pub device: String,
    /// The name of the computer.
    pub name: String,
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Not set before the model made the list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub names: Option<Names>,
}

impl Work {
    pub fn is_active(&self) -> bool {
        self.error_code.is_none() && self.at.saturating_add(LEASE_MS) > now_ms()
    }
}

/// The same shape as `TranslatedParagraph` in src/commands.ts.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Item {
    place: Place,
    text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    book_id: String,
    items: Vec<Item>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Off,
    /// No computer works on it now.
    Waiting,
    Working,
    Failed,
    /// The whole book is ready.
    Done,
}

/// The same shape as `TranslationState` in src/commands.ts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    available: bool,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    computer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    done: usize,
    total: usize,
    has_text: bool,
}

/// The same shape as `FinishedTranslation` in src/commands.ts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Finished {
    book_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BookId {
    book_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnitArgs {
    book_id: String,
    unit: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    book_id: String,
    here: Option<Point>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "state" => reply(view(app, &args::<BookId>(value)?.book_id).await?),
        "unit" => {
            let UnitArgs { book_id, unit } = args(value)?;
            let store = app.store()?;
            if !plugins::has_translation(&store, &book_id)? {
                return reply(Vec::<Item>::new());
            }
            let parts = store.list_under::<Part>(PART, &unit_key(&book_id, &unit))?;
            reply(parts.into_iter().flat_map(|(_, part)| part.items).collect::<Vec<_>>())
        }
        "start" => {
            let Start { book_id, here } = args(value)?;
            if book::chapters(app, &book_id).await?.is_empty() {
                return Err(Error::new("noText", "the book has no text for a translation"));
            }
            let _books = app.lock_books();
            library::book(app, &book_id)?;
            let job = Job {
                active: true,
                at: now_ms(),
                here,
            };
            reply(app.put(JOB, &book_id, &job)?)
        }
        "finished" => reply(finished(app).await?),
        "seen" => {
            let BookId { book_id } = args(value)?;
            let store = app.store()?;
            if let Some(job) = store.get::<Job>(JOB, &book_id)?
                && !is_seen(&store, &book_id, &job)?
            {
                app.put(SEEN, &book_id, &Seen { at: job.at })?;
            }
            reply(())
        }
        "stop" => reply(stop(app, &args::<BookId>(value)?.book_id)?),
        "delete" => {
            let BookId { book_id } = args(value)?;
            let _books = app.lock_books();
            let store = app.store()?;
            // Without the job, no computer writes another part.
            for kind in [JOB, WORK, SEEN] {
                if store.is_known(kind, &book_id)? {
                    store.delete(kind, &book_id)?;
                }
            }
            for id in store.ids_under(PART, &book_id)? {
                store.delete(PART, &id)?;
            }
            app.changed(&[JOB, WORK, SEEN, PART], false);
            reply(())
        }
        _ => Err(unknown(action)),
    }
}

/// Stops the work and keeps the finished paragraphs.
pub fn stop(app: &App, book_id: &str) -> Result<()> {
    if let Some(job) = app.store()?.get::<Job>(JOB, book_id)?.filter(|job| job.active) {
        app.put(JOB, book_id, &Job { active: false, ..job })?;
    }
    Ok(())
}

/// `true` if the user started a translation of this book, or if there is text of one.
pub fn is_used(store: &Store, book_id: &str) -> Result<bool> {
    Ok(store.get::<Value>(JOB, book_id)?.is_some() || !store.ids_under(PART, book_id)?.is_empty())
}

fn unit_key(book_id: &str, unit: &str) -> String {
    // A path can be longer than an ID.
    let hash = Sha1::digest(unit.as_bytes());
    let hash: String = hash.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    format!("{book_id}/{hash}")
}

pub fn part_id(book_id: &str, unit: &str, part: usize) -> String {
    format!("{}/{part:05}", unit_key(book_id, unit))
}

/// The paragraphs of a part that are ready before the rest of it.
fn page_id(part: &str) -> String {
    format!("{part}{PAGE}")
}

fn is_seen(store: &Store, book_id: &str, job: &Job) -> Result<bool> {
    let seen: Option<Seen> = store.get(SEEN, book_id)?;
    Ok(seen.is_some_and(|seen| seen.at == job.at))
}

/// The books that are ready, and the user does not know it yet.
async fn finished(app: &App) -> Result<Vec<Finished>> {
    let mut list = Vec::new();
    let store = app.store()?;
    let checked = || app.translation().checked.lock().unwrap_or_else(PoisonError::into_inner);
    for (book_id, job) in store.list::<Job>(JOB)? {
        if !job.active || is_seen(&store, &book_id, &job)? {
            continue;
        }
        let ids = store.ids_under(PART, &book_id)?;
        let count = ids.iter().filter(|id| !id.ends_with(PAGE)).count();
        let known = checked().get(&book_id).copied();
        let is_done = match known {
            Some((at, parts, is_done)) if (at, parts) == (job.at, count) => is_done,
            _ => {
                // The file can still be on another device.
                let Ok(view) = view(app, &book_id).await else { continue };
                let is_done = view.status == Status::Done;
                checked().insert(book_id.clone(), (job.at, count, is_done));
                is_done
            }
        };
        if is_done {
            // Another device can delete the book before it knows about the translation.
            let Ok(book) = library::book(app, &book_id) else {
                continue;
            };
            let title = book.record.title;
            list.push(Finished { book_id, title });
        }
    }
    Ok(list)
}

async fn view(app: &App, book_id: &str) -> Result<View> {
    let chapters = book::chapters(app, book_id).await?;
    let store = app.store()?;
    let done: HashSet<String> = store.ids_under(PART, book_id)?.into_iter().collect();
    let job: Option<Job> = store.get(JOB, book_id)?;
    let work: Option<Work> = store.get(WORK, book_id)?;
    let active = job.as_ref().is_some_and(|job| job.active);
    let missing = match &job {
        Some(job) => next(&store, book_id, job, &chapters, &done)?.is_some(),
        None => false,
    };
    let work = work.filter(|work| missing && job.as_ref().is_some_and(|job| work.at >= job.at || work.is_active()));
    let status = match (active, &work) {
        (false, _) => Status::Off,
        _ if !missing => Status::Done,
        (_, Some(work)) if work.error_code.is_some() => Status::Failed,
        (_, Some(work)) if work.is_active() => Status::Working,
        _ => Status::Waiting,
    };
    let known = matches!(status, Status::Working | Status::Failed);
    let work = work.filter(|_| known);
    let all = chapters.iter().flat_map(|chapter| {
        let ids = 0..chapter.parts.len();
        ids.map(|part| part_id(book_id, &chapter.unit, part))
    });
    let (mut ready, mut total) = (0, 0);
    for id in all {
        total += 1;
        ready += usize::from(done.contains(&id));
    }
    Ok(View {
        available: total > 0,
        status,
        computer: work.as_ref().map(|work| work.name.clone()),
        error_code: work.and_then(|work| work.error_code),
        done: ready,
        total,
        has_text: !done.is_empty(),
    })
}

// ---- What comes next ----

/// Where the user reads. The page `start` of the last start, at the time `at`, counts until the user reads on.
pub fn here(store: &Store, book_id: &str, at: u64, start: Option<&Point>) -> Result<Option<Point>> {
    let saved: Progress = store.get("progress", book_id)?.unwrap_or_default();
    let read = saved.place.map(|place| Point {
        unit: place.unit,
        start: place.start,
    });
    Ok(match start {
        Some(start) if saved.opened_at < at => Some(start.clone()),
        start => read.or_else(|| start.cloned()),
    })
}

/// The parts of the book as `(chapter, part)`, in the order in which the user needs them: from the page to the end of
/// the chapter, the start of the chapter, the chapters after it and the chapters before it.
pub fn targets(chapters: &[Chapter], here: Option<&Point>) -> Vec<(usize, usize)> {
    let all = |(index, chapter): (usize, &Chapter)| (0..chapter.parts.len()).map(move |part| (index, part));
    let mut list: Vec<(usize, usize)> = chapters.iter().enumerate().flat_map(all).collect();
    if let Some(here) = here
        && let Some(first) = chapters.iter().position(|chapter| chapter.unit == here.unit)
    {
        let start = list.partition_point(|&(index, _)| index < first);
        let count = chapters[first].parts.len();
        let read = chapters[first].parts.partition_point(|part| {
            let end = part.last().map_or(0, |last| last.end);
            end <= here.start
        });
        // After the last paragraph of a chapter, the user needs the next chapter.
        if read < count {
            list[start..start + count].rotate_left(read);
            list.rotate_left(start);
        } else {
            list.rotate_left(start + count);
        }
    }
    list
}

struct Next {
    chapter: usize,
    part: usize,
    /// Set if the user reads this part: the offset of the page.
    page: Option<u32>,
}

fn next(store: &Store, book_id: &str, job: &Job, chapters: &[Chapter], done: &HashSet<String>) -> Result<Option<Next>> {
    if !job.active {
        return Ok(None);
    }
    let here = here(store, book_id, job.at, job.here.as_ref())?;
    let found = targets(chapters, here.as_ref())
        .into_iter()
        .enumerate()
        .find(|(_, (chapter, part))| !done.contains(&part_id(book_id, &chapters[*chapter].unit, *part)));
    Ok(found.map(|(position, (chapter, part))| {
        let last = chapters[chapter].parts[part].last().map_or(0, |last| last.end);
        // After the last paragraph of the only chapter with text, the work starts at its first one.
        let start = here.filter(|here| here.unit == chapters[chapter].unit && here.start < last);
        Next {
            chapter,
            part,
            page: (position == 0).then(|| start.map_or(0, |here| here.start)),
        }
    }))
}

/// The first paragraphs from an offset on, up to `PAGE_WORDS`.
fn page<'a>(paragraphs: &[&'a Paragraph], start: u32) -> Vec<&'a Paragraph> {
    let mut size = 0;
    let after = paragraphs.iter().filter(|paragraph| paragraph.end > start);
    after
        .take_while(|paragraph| {
            let first = size == 0;
            size += book::words(&paragraph.text);
            first || size <= PAGE_WORDS
        })
        .copied()
        .collect()
}

// ---- The work of a computer ----

/// Runs while an account is open. It makes one part at a time, so questions of the user do not wait.
pub async fn watch(app: App) {
    let Ok(store) = app.store() else { return };
    if !app.config().computer {
        return;
    }
    let mut events = app.subscribe();
    let mut pause = FIRST_PAUSE;
    loop {
        match step(&app, &store).await {
            Ok(true) => pause = FIRST_PAUSE,
            Ok(false) => changed(&app, &mut events, &[JOB, WORK, "progress", "book"], CHECK).await,
            Err(error) => {
                app.log().failure("translation", &error);
                // The user can start again at once, or select another source.
                changed(&app, &mut events, &[JOB], pause).await;
                pause = (pause * 2).min(LONGEST_PAUSE);
            }
        }
    }
}

/// Waits for a change of these records, for another AI source or for the end of the time.
async fn changed(app: &App, events: &mut Receiver<Event>, kinds: &[&str], limit: Duration) {
    let end = Instant::now() + limit;
    tokio::select! {
        () = record(events, kinds) => {}
        () = app.translation().wake.notified() => {}
        () = tokio::time::sleep_until(end) => {}
    }
}

pub async fn record(events: &mut Receiver<Event>, kinds: &[&str]) {
    loop {
        match events.recv().await {
            Ok(event) if event.name == "records.changed" => {
                let changed = event.data["kinds"].as_array();
                if changed.is_some_and(|changed| changed.iter().any(|kind| kinds.iter().any(|wanted| kind == wanted))) {
                    return;
                }
            }
            Ok(_) => {}
            // This task was slow and missed events.
            Err(_) => return,
        }
    }
}

pub fn device(app: &App) -> Result<String> {
    match app.account() {
        AccountState::SignedIn { device_id, .. } => Ok(device_id),
        AccountState::SignedOut => Err(Error::new("signedOut", "no account is open")),
    }
}

/// Makes the next part. Returns `false` if there is nothing to do now.
async fn step(app: &App, store: &Arc<Store>) -> Result<bool> {
    if !ai::has_source(app) {
        return Ok(false);
    }
    let device = device(app)?;
    let mut jobs = Vec::new();
    for (book_id, job) in store.list::<Job>(JOB)? {
        if job.active {
            let read: Progress = store.get("progress", &book_id)?.unwrap_or_default();
            jobs.push((Reverse(read.opened_at.max(job.at)), book_id, job));
        }
    }
    // The book that the user reads now comes first.
    jobs.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    for (_, book_id, job) in jobs {
        // The file can still be on another device.
        let Ok(chapters) = book::chapters(app, &book_id).await else {
            continue;
        };
        let done: HashSet<String> = store.ids_under(PART, &book_id)?.into_iter().collect();
        let Some(Next {
            chapter,
            part,
            page: here,
        }) = next(store, &book_id, &job, &chapters, &done)?
        else {
            continue;
        };
        let old: Option<Work> = store.get(WORK, &book_id)?;
        let mine = old.as_ref().is_some_and(|work| work.device == device);
        if !mine && old.as_ref().is_some_and(Work::is_active) {
            continue;
        }
        let mut work = Work {
            device: device.clone(),
            name: app.config().device_name.clone(),
            at: now_ms(),
            error_code: None,
            names: old.and_then(|work| work.names),
        };
        app.put(WORK, &book_id, &work)?;
        if !mine {
            tokio::time::sleep(app.stand_ins().queue_wait.unwrap_or(CLAIM_WAIT)).await;
            let claimed: Option<Work> = store.get(WORK, &book_id)?;
            if claimed.is_none_or(|work| work.device != device) {
                continue;
            }
        }
        let id = part_id(&book_id, &chapters[chapter].unit, part);
        let early: Option<Part> = store.get(PART, &page_id(&id))?;
        let is_first = early.is_none();
        let mut items = early.map_or_else(Vec::new, |part| part.items);
        let known: HashSet<u32> = items.iter().map(|item| item.place.start).collect();
        let paragraphs = chapters[chapter].parts[part].iter();
        let mut left: Vec<&Paragraph> = paragraphs.filter(|next| !known.contains(&next.start)).collect();
        let mut is_whole = true;
        // Only once for each part. A paragraph without a good translation would come back forever.
        if let Some(start) = here.filter(|_| is_first) {
            let page = page(&left, start);
            is_whole = page.len() == left.len();
            left = page;
        }
        let mut events = app.subscribe();
        let result = tokio::select! {
            result = translate(app, &book_id, &chapters[..], chapter, &left, here.is_some(), &mut work) => result,
            // Dropping the work also stops the program or the request.
            () = stopped(store, &book_id, &mut events) => return Ok(true),
        };
        // The delete of a book holds the same lock, so no part stays without its book.
        let _books = app.lock_books();
        if !is_wanted(store, &book_id) {
            return Ok(true);
        }
        match result {
            Ok(new) => items.extend(new),
            Err(error) => {
                work.error_code = Some(error.code.into());
                work.at = now_ms();
                app.put(WORK, &book_id, &work)?;
                return Err(error);
            }
        }
        items.sort_by_key(|item| item.place.start);
        if is_whole {
            app.put(PART, &id, &Part { book_id, items })?;
            if !is_first {
                app.delete(PART, &page_id(&id))?;
            }
        } else {
            app.put(PART, &page_id(&id), &Part { book_id, items })?;
        }
        return Ok(true);
    }
    Ok(false)
}

fn is_wanted(store: &Store, book_id: &str) -> bool {
    let job = store.get::<Job>(JOB, book_id).ok().flatten();
    job.is_some_and(|job| job.active) && matches!(store.get::<Value>("book", book_id), Ok(Some(_)))
}

/// Waits until the user stops the work or deletes the book, on any device.
async fn stopped(store: &Store, book_id: &str, events: &mut Receiver<Event>) {
    while is_wanted(store, book_id) {
        record(events, &[JOB, "book"]).await;
    }
}

/// Translates some paragraphs of a chapter. The list of names needs a long answer, so a user who waits for these
/// paragraphs gets them before it.
async fn translate(
    app: &App,
    book_id: &str,
    chapters: &[Chapter],
    chapter: usize,
    paragraphs: &[&Paragraph],
    is_urgent: bool,
    work: &mut Work,
) -> Result<Vec<Item>> {
    let title = library::book(app, book_id)?.record.title;
    let names = match &work.names {
        Some(names) => names.clone(),
        None if is_urgent => Names::new(),
        None => {
            let names = names(app, &title, chapters).await?;
            work.names = Some(names.clone());
            work.at = now_ms();
            app.put(WORK, book_id, work)?;
            names
        }
    };
    let first = paragraphs.first().map_or(0, |first| first.start);
    let before = chapters[chapter].parts.iter().flatten();
    let before = before
        .take_while(|paragraph| paragraph.start < first)
        .last()
        .map_or("", |last| &last.text);
    let cut = before.char_indices().rev().nth(BEFORE).map_or(0, |(index, _)| index);
    let request = Request {
        app,
        title: &title,
        names: &names,
        before: &before[cut..],
    };
    let sources: Vec<&str> = paragraphs.iter().map(|paragraph| paragraph.text.as_str()).collect();
    let texts = request.checked(&sources).await?;
    let unit = &chapters[chapter].unit;
    let plain: Vec<u16> = book::text(app, book_id, unit).await?.encode_utf16().collect();
    Ok(paragraphs
        .iter()
        .zip(texts)
        .filter_map(|(paragraph, text)| {
            let quote = plain.get(paragraph.start as usize..paragraph.end as usize)?;
            let quote = String::from_utf16_lossy(quote).chars().take(40).collect();
            let place = Place {
                unit: unit.clone(),
                start: paragraph.start,
                end: paragraph.end,
                quote,
            };
            Some(Item { place, text: text? })
        })
        .collect())
}

/// Asks once for the names of the whole book, so all parts translate them in the same way.
async fn names(app: &App, title: &str, chapters: &[Chapter]) -> Result<Names> {
    let paragraphs = chapters.iter().flat_map(|chapter| chapter.parts.iter().flatten());
    let candidates = text::candidates(paragraphs.map(|paragraph| paragraph.text.as_str()));
    if candidates.is_empty() {
        return Ok(Names::new());
    }
    match answer_in_background(app, text::names_prompt(title, &candidates)).await {
        Ok(answer) => Ok(text::read_names(&answer, &candidates)),
        Err(error) if is_about_text(&error) => Ok(Names::new()),
        Err(error) => Err(error),
    }
}

/// The source works, but it did not answer this text. The same request would fail again.
pub fn is_about_text(error: &Error) -> bool {
    matches!(error.code, "refused" | "emptyAnswer" | "answerTooLong" | "tooLong")
}

struct Request<'a> {
    app: &'a App,
    title: &'a str,
    names: &'a Names,
    before: &'a str,
}

impl Request<'_> {
    /// Translates the paragraphs and asks once more for those with a problem. `None`: there is no good translation.
    async fn checked(&self, sources: &[&str]) -> Result<Vec<Option<String>>> {
        let mut texts = self.all(sources, &[]).await?;
        let problems: Vec<(usize, text::Problem)> = texts
            .iter()
            .enumerate()
            .filter_map(|(index, text)| Some((index, text::check(sources[index], text)?)))
            .collect();
        let mut bad = HashSet::new();
        if !problems.is_empty() {
            let again: Vec<&str> = problems.iter().map(|(index, _)| sources[*index]).collect();
            let reasons: Vec<String> = problems.iter().map(|(_, problem)| problem.reason.into()).collect();
            let repaired = self.all(&again, &reasons).await?;
            for ((index, old), new) in problems.into_iter().zip(repaired) {
                match text::check(sources[index], &new) {
                    None => texts[index] = new,
                    // The checks are strict. A translation with a small problem is better than none.
                    Some(_) if !old.fatal => {}
                    Some(problem) if !problem.fatal => texts[index] = new,
                    Some(_) => {
                        bad.insert(index);
                    }
                }
            }
        }
        let texts = texts.into_iter().enumerate();
        Ok(texts
            .map(|(index, text)| (!bad.contains(&index)).then_some(text))
            .collect())
    }

    /// Returns one text for each paragraph. When the model mixes them up, each half goes alone.
    async fn all(&self, sources: &[&str], reasons: &[String]) -> Result<Vec<String>> {
        let mut texts = vec![String::new(); sources.len()];
        let mut ranges = Vec::new();
        // The halves of an empty list would never end.
        if !sources.is_empty() {
            ranges.push(0..sources.len());
        }
        while let Some(range) = ranges.pop() {
            let part = &sources[range.clone()];
            let reasons = reasons.get(range.clone()).unwrap_or_default();
            let prompt = text::prompt(self.title, self.names, self.before, part, reasons);
            let answer = match answer_in_background(self.app, prompt).await {
                Ok(answer) => answer,
                Err(error) if is_about_text(&error) => String::new(),
                Err(error) => return Err(error),
            };
            if let Some(found) = text::split(&answer, part.len()) {
                for (index, text) in range.zip(found) {
                    texts[index] = text::clean(sources[index], &text);
                }
            } else if part.len() == 1 {
                texts[range.start] = text::clean(part[0], &text::single(&answer));
            } else {
                let middle = range.start + part.len() / 2;
                ranges.extend([middle..range.end, range.start..middle]);
            }
        }
        Ok(texts)
    }
}
