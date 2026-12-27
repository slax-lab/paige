//! Plugins: tasks for the AI that the user turns on for single books. A plugin is a data file and has no code.
//! plugins/README.md describes the file for the authors.
//!
//! The work is like the translation of a book, and it uses the same rules for claims, pauses and the order of the parts.
//! Four kinds of records keep the writers apart:
//! - `plugin`: an installed file. The ID is the ID of the plugin.
//! - `bookPlugin`: what the user wants. The ID is `<book>/<plugin>`. The translation has only the switch here.
//! - `bookPluginWork`: which computer works on it, and its last error. The same ID.
//! - `bookPluginPart`: the results for one part of the book. The ID also has a hash of the unit and the number of the part.
//!
//! The text of a book goes to a model only after the user starts a task. `task` in the records names this task, so another
//! version of the plugin does not send anything before a new start.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;
use tokio::sync::broadcast::Receiver;

use crate::ai::answer_in_background;
use crate::app::{Event, args, reply, unknown};
use crate::book::{self, Paragraph, Passages, Progress};
use crate::store::now_ms;
use crate::translation::{self, Point, Status, Work, part_id};
use crate::{App, Error, Place, Result, Store, ai, library};

mod manifest;
#[cfg(test)]
mod tests;
mod text;

use manifest::Plugin;

const PLUGIN: &str = "plugin";
pub const JOB: &str = "bookPlugin";
pub const WORK: &str = "bookPluginWork";
pub const PART: &str = "bookPluginPart";

/// The switch for the translation. It is no plugin file.
const TRANSLATION: &str = "paige.translation";
const OFFICIAL: &[&str] = &[include_str!("../../../plugins/people.json")];
const MAX_PLUGINS: usize = 100;
/// The most frequent titles show the model how to name the same thing.
const MAX_KNOWN: usize = 100;

#[derive(Default)]
pub struct State {
    /// Tells `watch` that the AI source changed.
    pub wake: Notify,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    book_id: String,
    plugin_id: String,
    /// The user sees the plugin in this book.
    on: bool,
    /// `false` before the first start and after the user stopped the work.
    #[serde(default)]
    active: bool,
    /// The time of the last start.
    #[serde(default)]
    at: u64,
    /// The page of the user at the last start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    here: Option<Point>,
    /// The task of the last start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task: Option<String>,
}

impl Job {
    fn new(book_id: &str, plugin_id: &str) -> Self {
        Self {
            book_id: book_id.into(),
            plugin_id: plugin_id.into(),
            on: false,
            active: false,
            at: 0,
            here: None,
            task: None,
        }
    }

    fn id(&self) -> String {
        format!("{}/{}", self.book_id, self.plugin_id)
    }

    fn is_wanted(&self) -> bool {
        self.on && self.active
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BookWork {
    book_id: String,
    #[serde(flatten)]
    work: Work,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Item {
    place: Place,
    title: String,
    text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    book_id: String,
    task: String,
    items: Vec<Item>,
}

/// The same shape as `BookPlugin` in src/commands.ts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    #[serde(flatten)]
    plugin: Plugin,
    on: bool,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    computer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    done: usize,
    total: usize,
    has_items: bool,
    /// The results are from another task.
    changed: bool,
}

/// The same shape as `BookPlugins` in src/commands.ts.
#[derive(Debug, Serialize)]
struct BookView {
    translation: bool,
    plugins: Vec<View>,
}

/// The same shape as `PluginItem` in src/commands.ts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ItemView {
    plugin_id: String,
    #[serde(flatten)]
    item: Item,
}

#[derive(Deserialize)]
struct Text {
    text: String,
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BookId {
    book_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    book_id: String,
    plugin_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    book_id: String,
    plugin_id: String,
    on: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    book_id: String,
    plugin_id: String,
    here: Option<Point>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "list" => reply(list(&*app.store()?)?),
        "check" => reply(manifest::read(&args::<Text>(value)?.text)?.1),
        "install" => {
            let (value, plugin) = manifest::read(&args::<Text>(value)?.text)?;
            let store = app.store()?;
            if store.get::<Value>(PLUGIN, &plugin.id)?.is_none() && list(&store)?.len() >= MAX_PLUGINS {
                return Err(Error::new(
                    "tooManyPlugins",
                    "the largest number of plugins is installed",
                ));
            }
            let _books = app.lock_books();
            app.put(PLUGIN, &plugin.id, &value)?;
            // Another task needs a new start, also when the old version comes back later.
            for (id, job) in store.list::<Job>(JOB)? {
                if job.plugin_id == plugin.id && job.active && job.task != Some(plugin.task()) {
                    app.put(JOB, &id, &Job { active: false, ..job })?;
                }
            }
            reply(plugin)
        }
        "remove" => reply(remove(app, &args::<Id>(value)?.id)?),
        "book" => reply(view(app, &args::<BookId>(value)?.book_id).await?),
        "items" => reply(items(&*app.store()?, &args::<BookId>(value)?.book_id)?),
        "turn" => reply(turn(app, args(value)?)?),
        "start" => reply(start(app, args(value)?).await?),
        "stop" => {
            let Target { book_id, plugin_id } = args(value)?;
            if let Some(job) = job(&*app.store()?, &book_id, &plugin_id)?.filter(|job| job.active) {
                app.put(JOB, &job.id(), &Job { active: false, ..job })?;
            }
            reply(())
        }
        "clear" => {
            let Target { book_id, plugin_id } = args(value)?;
            let _books = app.lock_books();
            let store = app.store()?;
            if let Some(job) = job(&store, &book_id, &plugin_id)? {
                // Without the task, no computer writes another part.
                let new = Job {
                    on: job.on,
                    ..Job::new(&book_id, &plugin_id)
                };
                store.put(JOB, &job.id(), &new)?;
                delete_results(&store, &job.id())?;
                app.changed(&[JOB, WORK, PART], false);
            }
            reply(())
        }
        _ => Err(unknown(action)),
    }
}

// ---- The installed plugins ----

fn official() -> impl Iterator<Item = Plugin> {
    OFFICIAL.iter().filter_map(|text| {
        let value = serde_json::from_str(text).ok()?;
        manifest::parse(&value, true).ok()
    })
}

/// The plugins of the app, and then the others in the order of their IDs. Skips a record that this version cannot read.
fn list(store: &Store) -> Result<Vec<Plugin>> {
    let installed = store.list::<Value>(PLUGIN)?.into_iter().filter_map(|(id, value)| {
        let plugin = manifest::parse(&value, false).ok()?;
        (plugin.id == id).then_some(plugin)
    });
    Ok(official().chain(installed).collect())
}

fn find(store: &Store, id: &str) -> Result<Option<Plugin>> {
    Ok(list(store)?.into_iter().find(|plugin| plugin.id == id))
}

/// Removes a plugin and its results in all books, on all devices.
fn remove(app: &App, id: &str) -> Result<()> {
    if official().any(|plugin| plugin.id == id) {
        return Err(Error::new("officialPlugin", "a plugin of the app cannot be removed"));
    }
    let _books = app.lock_books();
    let store = app.store()?;
    if store.is_known(PLUGIN, id)? {
        store.delete(PLUGIN, id)?;
    }
    for (_, job) in store.list::<Job>(JOB)? {
        if job.plugin_id == id {
            store.delete(JOB, &job.id())?;
            delete_results(&store, &job.id())?;
        }
    }
    app.changed(&[PLUGIN, JOB, WORK, PART], false);
    Ok(())
}

fn delete_results(store: &Store, id: &str) -> Result<()> {
    if store.is_known(WORK, id)? {
        store.delete(WORK, id)?;
    }
    for part in store.ids_under(PART, id)? {
        store.delete(PART, &part)?;
    }
    Ok(())
}

/// Stops the work for a book that the user deletes. The results stay with the other records, and a new import does not
/// send the book to a model again.
pub fn pause(store: &Store, book_id: &str) -> Result<()> {
    for (id, job) in store.list_under::<Job>(JOB, book_id)? {
        if job.active {
            store.put(JOB, &id, &Job { active: false, ..job })?;
        }
    }
    Ok(())
}

// ---- The plugins of a book ----

fn job(store: &Store, book_id: &str, plugin_id: &str) -> Result<Option<Job>> {
    store.get(JOB, &format!("{book_id}/{plugin_id}"))
}

/// The user sees the translation in this book.
pub fn has_translation(store: &Store, book_id: &str) -> Result<bool> {
    match job(store, book_id, TRANSLATION)? {
        Some(job) => Ok(job.on),
        // Before the plugins, each book had the translation.
        None => translation::is_used(store, book_id),
    }
}

fn turn(app: &App, Turn { book_id, plugin_id, on }: Turn) -> Result<()> {
    let _books = app.lock_books();
    library::book(app, &book_id)?;
    let store = app.store()?;
    if plugin_id == TRANSLATION {
        if !on {
            translation::stop(app, &book_id)?;
        }
    } else if find(&store, &plugin_id)?.is_none() {
        return Err(Error::not_found("the plugin"));
    }
    let old = job(&store, &book_id, &plugin_id)?.unwrap_or_else(|| Job::new(&book_id, &plugin_id));
    // A plugin that comes back shows its results, but it does not send anything.
    app.put(
        JOB,
        &old.id(),
        &Job {
            on,
            active: false,
            ..old
        },
    )
}

async fn start(app: &App, start: Start) -> Result<()> {
    let Start {
        book_id,
        plugin_id,
        here,
    } = start;
    let passages = book::passages(app, &book_id).await?;
    if passages.chapters.iter().all(|chapter| chapter.parts.is_empty()) {
        return Err(Error::new("noText", "the book has no text for a plugin"));
    }
    let _books = app.lock_books();
    library::book(app, &book_id)?;
    let store = app.store()?;
    let plugin = find(&store, &plugin_id)?
        .filter(|plugin| plugin.fits(&passages.language))
        .ok_or_else(|| Error::not_found("the plugin"))?;
    let task = plugin.task();
    let old = job(&store, &book_id, &plugin_id)?;
    let new = Job {
        on: true,
        active: true,
        at: now_ms(),
        here,
        task: Some(task.clone()),
        ..Job::new(&book_id, &plugin_id)
    };
    if old.is_some_and(|old| old.task.is_some_and(|old| old != task)) {
        delete_results(&store, &new.id())?;
        app.changed(&[WORK, PART], false);
    }
    app.put(JOB, &new.id(), &new)
}

/// The finished parts of a task by ID.
fn parts(store: &Store, id: &str, task: Option<&str>) -> Result<Vec<(String, Part)>> {
    let mut parts = store.list_under::<Part>(PART, id)?;
    // A late write of another device can belong to an older task.
    parts.retain(|(_, part)| Some(part.task.as_str()) == task);
    Ok(parts)
}

async fn view(app: &App, book_id: &str) -> Result<BookView> {
    let passages = book::passages(app, book_id).await?;
    let store = app.store()?;
    let mut plugins = Vec::new();
    for plugin in list(&store)? {
        if plugin.fits(&passages.language) {
            plugins.push(view_one(&store, book_id, plugin, &passages)?);
        }
    }
    Ok(BookView {
        translation: has_translation(&store, book_id)?,
        plugins,
    })
}

fn view_one(store: &Store, book_id: &str, plugin: Plugin, passages: &Passages) -> Result<View> {
    let job = job(store, book_id, &plugin.id)?.unwrap_or_else(|| Job::new(book_id, &plugin.id));
    let id = job.id();
    let ready: HashMap<String, Part> = parts(store, &id, job.task.as_deref())?.into_iter().collect();
    let has_items = ready.values().any(|part| !part.items.is_empty());
    let changed = job.task.as_ref().is_some_and(|task| *task != plugin.task());
    let (mut done, mut total) = (0, 0);
    for chapter in &passages.chapters {
        for part in 0..chapter.parts.len() {
            total += 1;
            done += usize::from(ready.contains_key(&part_id(&id, &chapter.unit, part)));
        }
    }
    let work = store.get::<BookWork>(WORK, &id)?.map(|item| item.work);
    let work = work.filter(|work| work.at >= job.at || work.is_active());
    let status = match &work {
        _ if changed || job.task.is_none() => Status::Off,
        _ if done == total => Status::Done,
        _ if !job.is_wanted() => Status::Off,
        Some(work) if work.error_code.is_some() => Status::Failed,
        Some(work) if work.is_active() => Status::Working,
        _ => Status::Waiting,
    };
    let work = work.filter(|_| matches!(status, Status::Working | Status::Failed));
    Ok(View {
        plugin,
        on: job.on,
        status,
        computer: work.as_ref().map(|work| work.name.clone()),
        error_code: work.and_then(|work| work.error_code),
        done,
        total,
        has_items,
        changed,
    })
}

/// The results of all plugins that are on in this book.
fn items(store: &Store, book_id: &str) -> Result<Vec<ItemView>> {
    let mut found = Vec::new();
    let known: HashSet<String> = list(store)?.into_iter().map(|plugin| plugin.id).collect();
    for (id, job) in store.list_under::<Job>(JOB, book_id)? {
        if !job.on || !known.contains(&job.plugin_id) {
            continue;
        }
        for (_, part) in parts(store, &id, job.task.as_deref())? {
            found.extend(part.items.into_iter().map(|item| ItemView {
                plugin_id: job.plugin_id.clone(),
                item,
            }));
        }
    }
    Ok(found)
}

// ---- The work of a computer ----

/// Runs while the app is open. It makes one part at a time.
pub async fn watch(app: App) {
    let Ok(store) = app.store() else { return };
    if !app.config().computer {
        return;
    }
    let mut events = app.subscribe();
    let mut pause = translation::FIRST_PAUSE;
    loop {
        let wait = match step(&app, &store).await {
            Ok(true) => {
                pause = translation::FIRST_PAUSE;
                continue;
            }
            Ok(false) => (&[PLUGIN, JOB, WORK, "progress", "book"][..], translation::CHECK),
            Err(error) => {
                app.log().failure("plugin", &error);
                let wait = pause;
                pause = (pause * 2).min(translation::LONGEST_PAUSE);
                // The user can start again at once, or select another source.
                (&[JOB][..], wait)
            }
        };
        tokio::select! {
            () = translation::record(&mut events, wait.0) => {}
            () = app.plugins().wake.notified() => {}
            () = tokio::time::sleep(wait.1) => {}
        }
    }
}

/// Makes the next part. Returns `false` if there is nothing to do now.
async fn step(app: &App, store: &Arc<Store>) -> Result<bool> {
    if !ai::has_source(app) {
        return Ok(false);
    }
    let device = app.device_id()?;
    let mut jobs = Vec::new();
    for (_, job) in store.list::<Job>(JOB)? {
        if job.is_wanted() {
            let read: Progress = store.get("progress", &job.book_id)?.unwrap_or_default();
            jobs.push((Reverse(read.opened_at.max(job.at)), job.id(), job));
        }
    }
    // The book that the user reads now comes first.
    jobs.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    for (_, id, job) in jobs {
        let Some(plugin) = find(store, &job.plugin_id)?.filter(|plugin| job.task == Some(plugin.task())) else {
            continue;
        };
        // The file can still be on another device.
        let Ok(passages) = book::passages(app, &job.book_id).await else {
            continue;
        };
        let ready = parts(store, &id, job.task.as_deref())?;
        let done: HashSet<&str> = ready.iter().map(|(id, _)| id.as_str()).collect();
        let here = translation::here(store, &job.book_id, job.at, job.here.as_ref())?;
        let next = translation::targets(&passages.chapters, here.as_ref())
            .into_iter()
            .map(|(chapter, part)| {
                let chapter = &passages.chapters[chapter];
                (part_id(&id, &chapter.unit, part), &chapter.unit, &chapter.parts[part])
            })
            .find(|(id, ..)| !done.contains(id.as_str()));
        let Some((part, unit, paragraphs)) = next else {
            continue;
        };
        let old = store.get::<BookWork>(WORK, &id)?.map(|item| item.work);
        let mine = old.as_ref().is_some_and(|work| work.device == device);
        if !mine && old.as_ref().is_some_and(Work::is_active) {
            continue;
        }
        let mut work = BookWork {
            book_id: job.book_id.clone(),
            work: Work {
                device: device.clone(),
                name: app.config().device_name.clone(),
                at: now_ms(),
                error_code: None,
                names: None,
            },
        };
        app.put(WORK, &id, &work)?;
        if !mine {
            tokio::time::sleep(app.stand_ins().queue_wait.unwrap_or(translation::CLAIM_WAIT)).await;
            let claimed: Option<BookWork> = store.get(WORK, &id)?;
            if claimed.is_none_or(|item| item.work.device != device) {
                continue;
            }
        }
        let known = titles(&ready);
        let mut events = app.subscribe();
        let result = tokio::select! {
            result = ask(app, &job.book_id, &plugin, &known, unit, paragraphs) => result,
            // Dropping the work also stops the program or the request.
            () = stopped(store, &job, &mut events) => return Ok(true),
        };
        // The delete of a book or a plugin holds the same lock, so no part stays without it.
        let _books = app.lock_books();
        if !is_wanted(store, &job) {
            return Ok(true);
        }
        match result {
            Ok(items) => {
                let new = Part {
                    book_id: job.book_id.clone(),
                    task: plugin.task(),
                    items,
                };
                app.put(PART, &part, &new)?;
                return Ok(true);
            }
            Err(error) => {
                work.work.error_code = Some(error.code.into());
                work.work.at = now_ms();
                app.put(WORK, &id, &work)?;
                return Err(error);
            }
        }
    }
    Ok(false)
}

/// The user still wants this task, and the plugin and the book still exist.
fn is_wanted(store: &Store, old: &Job) -> bool {
    let task = |plugin: Option<Plugin>| plugin.map(|plugin| plugin.task());
    let job = job(store, &old.book_id, &old.plugin_id).ok().flatten();
    job.is_some_and(|job| job.is_wanted() && job.task == old.task)
        && find(store, &old.plugin_id).is_ok_and(|plugin| task(plugin) == old.task)
        && matches!(store.get::<Value>("book", &old.book_id), Ok(Some(_)))
}

async fn stopped(store: &Store, job: &Job, events: &mut Receiver<Event>) {
    while is_wanted(store, job) {
        translation::record(events, &[JOB, PLUGIN, "book"]).await;
    }
}

fn titles(parts: &[(String, Part)]) -> Vec<String> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for item in parts.iter().flat_map(|(_, part)| &part.items) {
        if !item.title.is_empty() {
            *counts.entry(&item.title).or_default() += 1;
        }
    }
    let mut titles: Vec<(&str, usize)> = counts.into_iter().collect();
    titles.sort_by(|a, b| (b.1, a.0).cmp(&(a.1, b.0)));
    titles
        .into_iter()
        .take(MAX_KNOWN)
        .map(|(title, _)| title.into())
        .collect()
}

/// Asks the model about one part. A part without a useful answer has no results, because the same request would fail again.
async fn ask(
    app: &App,
    book_id: &str,
    plugin: &Plugin,
    known: &[String],
    unit: &str,
    paragraphs: &[Paragraph],
) -> Result<Vec<Item>> {
    let title = library::book(app, book_id)?.record.title;
    let plain: Vec<u16> = book::text(app, book_id, unit).await?.encode_utf16().collect();
    for _ in 0..2 {
        let prompt = text::prompt(&plugin.prompt, &title, known, paragraphs);
        let answer = match answer_in_background(app, prompt).await {
            Ok(answer) => answer,
            Err(error) if translation::is_about_text(&error) => break,
            Err(error) => return Err(error),
        };
        if let Some(found) = text::read(&answer, paragraphs, &plain, plugin.is_below_only()) {
            return Ok(found.into_iter().map(|found| to_item(unit, &plain, found)).collect());
        }
    }
    Ok(Vec::new())
}

fn to_item(unit: &str, plain: &[u16], found: text::Found) -> Item {
    let quote = String::from_utf16_lossy(&plain[found.start as usize..found.end as usize]);
    Item {
        place: Place {
            unit: unit.into(),
            start: found.start,
            end: found.end,
            quote: quote.chars().take(40).collect(),
        },
        title: found.title,
        text: found.text,
    }
}
