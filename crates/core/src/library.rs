//! The bookshelf: books, groups and covers. See docs/spec.md sections 4 and 12.

mod import;
mod small_cover;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::app::{args, reply, unknown};
use crate::store::now_ms;
use crate::{App, Error, Record, Result, plugins};

pub use import::{import, import_default};
pub use small_cover::{SMALL_COVER, small_cover};

/// A cover that the user selected online. The other covers are paths in the EPUB file.
pub const ONLINE_COVER: &str = "paige-cover/";

/// The records that belong to one book. `data.bookId` names the book.
const PARTS: [&str; 11] = [
    "highlight",
    "bookmark",
    "qa",
    "attempt",
    "review",
    "chapter",
    "translationPart",
    crate::reading::KIND,
    plugins::JOB,
    plugins::WORK,
    plugins::PART,
];

/// The records with the ID of the book.
const SINGLES: [&str; 5] = ["progress", "cover", "translation", "translationSeen", "translationWork"];

/// A copy of the `book` record, from the time when the user deleted the book and kept its records. It names the book
/// for the notes and the questions. It counts only while there is no `book` record with the same ID.
pub const DELETED: &str = "deletedBook";

/// The largest number of books that stay at the front of the shelf.
const MAX_PINS: usize = 5;

/// How many of the newest books a phone or a tablet gets by itself.
const NEW_BOOKS: usize = 10;

/// A cover of a book whose file is not on this device. It has the name of the file.
const COVER: &str = "cover";

/// The local value with the time of the last opening of each book on this device. It is not a part of the `progress`
/// record: a look at a book must not replace the newer place of another device.
const OPENED: &str = "openedBooks";

/// The data of a `book` record. The ID is the first 32 characters of `file`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRecord {
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// A path for `App::resource`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    /// The SHA-256 of the EPUB file, in hexadecimal.
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack_id: Option<String>,
    #[serde(default)]
    pub added_at: u64,
    /// The time when the user pinned the book.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<u64>,
}

/// The fields of a `progress` record that the shelf shows.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProgressRecord {
    #[serde(default)]
    progress: f64,
    #[serde(default)]
    opened_at: Option<u64>,
}

/// A book in the form of `Book` in src/commands.ts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    id: String,
    #[serde(flatten)]
    pub record: BookRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_at: Option<u64>,
    progress: f64,
    ready: bool,
    /// The file is not here yet, and this device gets it by itself.
    coming: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct GroupRecord {
    name: String,
    #[serde(default)]
    order: i64,
}

#[derive(Serialize, Deserialize)]
struct CoverRecord {
    #[serde(rename = "type")]
    kind: String,
    /// Base64.
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    id: String,
    title: Option<String>,
    author: Option<String>,
    description: Option<String>,
    /// `Some(None)` takes the book out of its group.
    #[serde(default, deserialize_with = "present")]
    group_id: Option<Option<String>>,
    pinned: Option<bool>,
}

fn present<'de, D: Deserializer<'de>>(value: D) -> std::result::Result<Option<Option<String>>, D::Error> {
    Option::deserialize(value).map(Some)
}

#[derive(Deserialize)]
struct Delete {
    ids: Vec<String>,
    /// Also deletes the records of the user, for example the notes. Works for a deleted book too.
    #[serde(default)]
    everything: bool,
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
struct SaveGroup {
    id: Option<String>,
    name: String,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    let app = app.clone();
    let action = action.to_string();
    // All commands read the database or the disk.
    tokio::task::spawn_blocking(move || match action.as_str() {
        "list" => reply(list(&app)?),
        "update" => update(&app, args(value)?),
        "delete" => reply(delete(&app, &args(value)?)?),
        "deleted" => reply(deleted(&app)?),
        "groups" => reply(groups(&app)?),
        "saveGroup" => save_group(&app, args(value)?),
        "deleteGroup" => reply(delete_group(&app, &args::<Id>(value)?.id)?),
        _ => Err(unknown(&action)),
    })
    .await
    .map_err(|_| Error::new("storage", "the library stopped"))?
}

/// The path of the EPUB file with this SHA-256.
pub fn file_path(app: &App, file: &str) -> Result<PathBuf> {
    // The value can come from another device, and it becomes a part of a path.
    if file.len() != 64 || !file.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::new("badRecord", "the file of the book has a wrong name"));
    }
    Ok(app.library_directory()?.join("books").join(format!("{file}.epub")))
}

fn list(app: &App) -> Result<Vec<Book>> {
    let store = app.store()?;
    let mut progress: HashMap<String, ProgressRecord> = store.list("progress")?.into_iter().collect();
    let groups: HashSet<String> = store
        .list::<GroupRecord>("group")?
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    let mut opened: HashMap<String, u64> = store.local(OPENED)?.unwrap_or_default();
    let books = store.list::<BookRecord>("book")?;
    let pins = pins(&books);
    let kept = kept(app, &books)?;
    Ok(books
        .into_iter()
        .map(|(id, record)| {
            let progress = progress.remove(&id);
            let opened = opened.remove(&id);
            let mut book = to_book(app, id, record, progress, &groups, &pins, &kept);
            book.opened_at = book.opened_at.max(opened);
            book
        })
        .collect())
}

/// The deleted books whose records are still here.
fn deleted(app: &App) -> Result<Vec<Value>> {
    let store = app.store()?;
    let books: HashSet<String> = store.list::<Value>("book")?.into_iter().map(|(id, _)| id).collect();
    Ok(store
        .list::<BookRecord>(DELETED)?
        .into_iter()
        .filter(|(id, _)| !books.contains(id))
        .map(|(id, book)| json!({ "id": id, "title": book.title, "author": book.author }))
        .collect())
}

/// The pinned books, the newest pin first. Devices that were offline can together pin more books than the limit.
/// All devices then select the same ones.
fn pins(books: &[(String, BookRecord)]) -> Vec<String> {
    let mut pins: Vec<(u64, &String)> = books
        .iter()
        .filter_map(|(id, book)| Some((book.pinned_at?, id)))
        .collect();
    pins.sort_by(|a, b| b.cmp(a));
    pins.into_iter().take(MAX_PINS).map(|(_, id)| id.clone()).collect()
}

/// The IDs of the books that this device keeps as files. The first one is the first to download.
///
/// A computer keeps all books, because no server has them. A phone keeps the books that the user opened on it,
/// the pinned ones and the newest ones.
pub fn kept(app: &App, books: &[(String, BookRecord)]) -> Result<Vec<String>> {
    let opened: HashMap<String, u64> = app.store()?.local(OPENED)?.unwrap_or_default();
    let mut opened: Vec<(u64, String)> = opened.into_iter().map(|(id, time)| (time, id)).collect();
    opened.sort_by(|a, b| b.cmp(a));
    let mut newest: Vec<(u64, &String)> = books.iter().map(|(id, book)| (book.added_at, id)).collect();
    newest.sort_by(|a, b| b.cmp(a));
    let count = if app.config().computer { books.len() } else { NEW_BOOKS };

    let known: HashSet<&String> = books.iter().map(|(id, _)| id).collect();
    let mut seen = HashSet::new();
    Ok(opened
        .into_iter()
        .map(|(_, id)| id)
        .chain(pins(books))
        .chain(newest.into_iter().take(count).map(|(_, id)| id.clone()))
        .filter(|id| known.contains(id) && seen.insert(id.clone()))
        .collect())
}

/// Moves a book to the front of the shelf of this device. The device also keeps the file of the book from now on.
pub fn mark_opened(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    let mut opened: HashMap<String, u64> = store.local(OPENED)?.unwrap_or_default();
    let books: HashSet<String> = store
        .list::<BookRecord>("book")?
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    opened.retain(|id, _| books.contains(id));
    opened.insert(id.into(), now_ms());
    store.set_local(OPENED, &opened)
}

/// `opened_at` is the time of the last reading, on any device.
pub fn book(app: &App, id: &str) -> Result<Book> {
    let store = app.store()?;
    let record: BookRecord = store.get("book", id)?.ok_or_else(|| Error::not_found("the book"))?;
    let progress = store.get("progress", id).unwrap_or_default();
    let groups = store
        .list::<GroupRecord>("group")?
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    let books = store.list("book")?;
    let (pins, kept) = (pins(&books), kept(app, &books)?);
    Ok(to_book(app, id.into(), record, progress, &groups, &pins, &kept))
}

/// The path of the EPUB file of a book. The file is missing while it is still on another device.
pub fn file(app: &App, id: &str) -> Result<PathBuf> {
    let record: BookRecord = app
        .store()?
        .get("book", id)?
        .ok_or_else(|| Error::not_found("the book"))?;
    file_path(app, &record.file)
}

fn to_book(
    app: &App,
    id: String,
    mut record: BookRecord,
    progress: Option<ProgressRecord>,
    groups: &HashSet<String>,
    pins: &[String],
    kept: &[String],
) -> Book {
    let path = file_path(app, &record.file).ok();
    let ready = path.as_ref().is_some_and(|path| path.is_file());
    let has_cover = || path.is_some_and(|path| path.with_extension(COVER).is_file());
    // Another device can delete the group and not know about this book.
    record.group_id = record.group_id.filter(|group| groups.contains(group));
    record.pinned_at = record.pinned_at.filter(|_| pins.contains(&id));
    record.cover = record
        .cover
        .filter(|cover| ready || cover.starts_with(ONLINE_COVER) || has_cover());
    let coming = !ready && kept.contains(&id);
    let (progress, opened_at) = progress.map_or((0.0, None), |found| (found.progress, found.opened_at));
    Book {
        id,
        record,
        opened_at,
        progress: progress.clamp(0.0, 1.0),
        ready,
        coming,
    }
}

/// Changes a book record that exists.
fn edit(app: &App, id: &str, change: impl FnOnce(&mut BookRecord)) -> Result<Value> {
    let mut record: BookRecord = app
        .store()?
        .get("book", id)?
        .ok_or_else(|| Error::not_found("the book"))?;
    let before = record.clone();
    change(&mut record);
    if record != before {
        app.put("book", id, &record)?;
    }
    reply(book(app, id)?)
}

fn update(app: &App, update: Update) -> Result<Value> {
    let title = update.title.map(|title| title.trim().to_string());
    if title.as_ref().is_some_and(String::is_empty) {
        return Err(Error::new("emptyName", "a book needs a title"));
    }
    if let Some(Some(group)) = &update.group_id
        && app.store()?.get::<GroupRecord>("group", group)?.is_none()
    {
        return Err(Error::not_found("the group"));
    }
    // Two changes at the same time must not go above the limit together.
    let _books = app.lock_books();
    if let Some(pinned) = update.pinned {
        prepare_pin(app, &update.id, pinned)?;
    }
    edit(app, &update.id, |book| {
        if let Some(title) = title {
            book.title = title;
        }
        if let Some(author) = update.author {
            book.author = author.trim().into();
        }
        if let Some(text) = update.description {
            book.description = Some(text.trim().to_string()).filter(|text| !text.is_empty());
        }
        if let Some(group) = update.group_id {
            book.group_id = group;
        }
        if let Some(pinned) = update.pinned {
            // A pinned book keeps the time of its first pin.
            book.pinned_at = pinned.then(|| book.pinned_at.unwrap_or_else(now_ms));
        }
    })
}

/// Checks the limit, and removes the pins above it. Without that, a hidden pin comes back when the user removes another one.
fn prepare_pin(app: &App, id: &str, pinned: bool) -> Result<()> {
    let books = app.store()?.list::<BookRecord>("book")?;
    if !books.iter().any(|(other, _)| other == id) {
        return Err(Error::not_found("the book"));
    }
    let pins = pins(&books);
    if pinned && pins.len() >= MAX_PINS && !pins.iter().any(|pin| pin == id) {
        return Err(Error::new("tooManyPins", "the largest number of books is pinned"));
    }
    for (other, mut book) in books {
        if book.pinned_at.is_some() && !pins.contains(&other) {
            book.pinned_at = None;
            app.put("book", &other, &book)?;
        }
    }
    Ok(())
}

/// What an online service knows about a book.
pub struct Info {
    pub title: String,
    pub author: String,
    pub description: Option<String>,
    /// The media type and the content of an image.
    pub cover: Option<(&'static str, Vec<u8>)>,
}

/// Replaces the title and the author, and the description and the cover if the service has them.
pub fn apply(app: &App, id: &str, info: Info) -> Result<Value> {
    if app.store()?.get::<BookRecord>("book", id)?.is_none() {
        return Err(Error::not_found("the book"));
    }
    let mut cover = None;
    if let Some((kind, bytes)) = info.cover {
        let record = CoverRecord {
            kind: kind.into(),
            data: BASE64_STANDARD.encode(bytes),
        };
        app.put("cover", id, &record)?;
        // A new path for each cover, so the interface does not show the old image from its cache.
        cover = Some(format!("{ONLINE_COVER}{}", new_id()?));
    }
    edit(app, id, |book| {
        if !info.title.trim().is_empty() {
            book.title = info.title.trim().into();
        }
        if !info.author.trim().is_empty() {
            book.author = info.author.trim().into();
        }
        if info.description.is_some() {
            book.description = info.description;
        }
        if cover.is_some() {
            book.cover = cover;
        }
    })
}

/// Reads a cover that the user selected online.
pub fn online_cover(app: &App, book_id: &str) -> Result<(String, Vec<u8>)> {
    let cover: CoverRecord = app
        .store()?
        .get("cover", book_id)?
        .ok_or_else(|| Error::not_found("the cover"))?;
    // The record can come from another device. Only images go to the interface.
    let bytes = BASE64_STANDARD
        .decode(cover.data)
        .map_err(|_| Error::new("badRecord", "the cover is damaged"))?;
    let kind = image_type(&bytes).ok_or_else(|| Error::new("badRecord", "the cover is not an image"))?;
    Ok((kind.into(), bytes))
}

/// The books whose cover this device needs from another one: the files that it does not keep.
pub fn missing_covers(app: &App) -> Result<Vec<String>> {
    let books = app.store()?.list::<BookRecord>("book")?;
    let kept = kept(app, &books)?;
    let needs = |id: &String, book: &BookRecord| {
        let is_inside = book
            .cover
            .as_ref()
            .is_some_and(|cover| !cover.starts_with(ONLINE_COVER));
        let is_away =
            file_path(app, &book.file).is_ok_and(|path| !path.is_file() && !path.with_extension(COVER).is_file());
        is_inside && is_away && !kept.contains(id) && book.file.get(..32) == Some(id)
    };
    Ok(books
        .into_iter()
        .filter(|(id, book)| needs(id, book))
        .map(|(_, book)| book.file)
        .collect())
}

/// Reads the cover in the file of a book, for a device that does not have the file.
pub async fn read_cover(app: &App, file: &str) -> Result<Vec<u8>> {
    let none = || Error::not_found("the cover");
    let id = file.get(..32).ok_or_else(none)?;
    let record: BookRecord = app.store()?.get("book", id)?.ok_or_else(none)?;
    let path = record
        .cover
        .filter(|cover| !cover.starts_with(ONLINE_COVER))
        .ok_or_else(none)?;
    Ok(crate::book::resource(app, id, &path).await?.1)
}

/// Keeps a cover from another device.
pub fn keep_cover(app: &App, file: &str, bytes: &[u8]) -> Result<()> {
    // The bytes go to the interface as an image.
    image_type(bytes).ok_or_else(|| Error::new("notImage", "the cover is not an image"))?;
    let path = file_path(app, file)?.with_extension(COVER);
    let _books = app.lock_books();
    // The user can delete the book in between.
    if app.store()?.get::<BookRecord>("book", &file[..32])?.is_none() {
        return Ok(());
    }
    std::fs::create_dir_all(path.with_file_name(""))?;
    let part = path.with_extension("cover-part");
    std::fs::write(&part, bytes)?;
    Ok(std::fs::rename(part, path)?)
}

/// The cover from another device, if `path` is the cover of a book without a file.
pub fn kept_cover(app: &App, book_id: &str, path: &str) -> Result<Option<(String, Vec<u8>)>> {
    let Some(book) = app.store()?.get::<BookRecord>("book", book_id)? else {
        return Ok(None);
    };
    let file = file_path(app, &book.file)?;
    if file.is_file() || book.cover.as_deref() != Some(path) {
        return Ok(None);
    }
    let Ok(bytes) = std::fs::read(file.with_extension(COVER)) else {
        return Ok(None);
    };
    Ok(image_type(&bytes).map(|kind| (kind.into(), bytes)))
}

/// The media type of an image. SVG is not in the list, because it can contain scripts.
pub fn image_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

/// Deletes the books and their files. The records of the user stay, unless `everything` is set.
/// The other devices receive the deleted records.
fn delete(app: &App, Delete { ids, everything }: &Delete) -> Result<()> {
    let _books = app.lock_books();
    let store = app.store()?;
    let exists = |kind: &str, id: &str| matches!(store.get::<Value>(kind, id), Ok(Some(_)));
    let books: Vec<&String> = ids
        .iter()
        .filter(|id| exists("book", id) || (*everything && exists(DELETED, id)))
        .collect();
    if books.is_empty() {
        return Ok(());
    }
    // The book is the last record. If the app stops before that, the user can delete the book again.
    if *everything {
        for kind in PARTS {
            // Only for the questions, because a book can have thousands of other records.
            let _change = (kind == crate::ai::QUESTION).then(|| app.ai().change_questions());
            for (id, data) in store.list::<Value>(kind)? {
                if books.iter().any(|book| data["bookId"] == ***book) {
                    store.delete(kind, &id)?;
                }
            }
        }
    }
    let mut files = Vec::new();
    for id in books {
        let book: Option<Value> = store.get("book", id)?;
        if *everything {
            for kind in SINGLES {
                if exists(kind, id) {
                    store.delete(kind, id)?;
                }
            }
            // Always, because another device can have this record from a delete that did not arrive here yet.
            store.delete(DELETED, id)?;
        } else if let Some(book) = &book {
            store.put(DELETED, id, book)?;
            // The finished translation stays, but a new import does not send the book to a model again.
            if exists("translation", id) {
                store.delete("translation", id)?;
            }
            plugins::pause(&store, id)?;
        }
        if let Some(book) = book {
            files.extend(book["file"].as_str().map(String::from));
            store.delete("book", id)?;
        }
    }
    let mut kinds = vec![DELETED, "book", "translation", plugins::JOB];
    if *everything {
        kinds.extend(PARTS.into_iter().chain(SINGLES));
    }
    app.changed(&kinds, false);
    files.iter().try_for_each(|file| remove_file(app, file))
}

fn remove_file(app: &App, file: &str) -> Result<()> {
    let path = file_path(app, file)?;
    let _ = std::fs::remove_file(path.with_extension(COVER));
    small_cover::remove(app, &file[..32])?;
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Removes the files of books that another device deleted. The deleted record has only the ID,
/// and the ID is the start of the file name.
pub fn after_merge(app: &App, changed: &[Record]) -> Result<()> {
    let mut deleted: Vec<&str> = changed
        .iter()
        .filter(|record| record.kind == "book" && record.deleted && small_cover::is_book_id(&record.id))
        .map(|record| record.id.as_str())
        .collect();
    if deleted.is_empty() {
        return Ok(());
    }
    let _books = app.lock_books();
    // The user can import the book again after the merge.
    let store = app.store()?;
    deleted.retain(|id| !matches!(store.get::<Value>("book", id), Ok(Some(_))));
    for id in &deleted {
        small_cover::remove(app, id)?;
    }
    let Ok(files) = std::fs::read_dir(app.library_directory()?.join("books")) else {
        return Ok(());
    };
    for file in files.flatten() {
        let name = file.file_name();
        if name
            .to_str()
            .and_then(|name| name.get(..32))
            .is_some_and(|id| deleted.contains(&id))
        {
            std::fs::remove_file(file.path())?;
        }
    }
    Ok(())
}

fn groups(app: &App) -> Result<Vec<Value>> {
    let mut groups = app.store()?.list::<GroupRecord>("group")?;
    groups.sort_by(|a, b| (a.1.order, &a.0).cmp(&(b.1.order, &b.0)));
    Ok(groups.into_iter().map(|(id, group)| group_json(&id, &group)).collect())
}

fn group_json(id: &str, group: &GroupRecord) -> Value {
    json!({ "id": id, "name": group.name, "order": group.order })
}

fn save_group(app: &App, group: SaveGroup) -> Result<Value> {
    let name = group.name.trim();
    if name.is_empty() {
        return Err(Error::new("emptyName", "a group needs a name"));
    }
    let store = app.store()?;
    let all = store.list::<GroupRecord>("group")?;
    if all
        .iter()
        .any(|(id, other)| other.name == name && Some(id) != group.id.as_ref())
    {
        return Err(Error::new("nameExists", "a group with this name exists"));
    }
    let (id, order) = match group.id {
        Some(id) => {
            let old = all.iter().find(|(other, _)| *other == id);
            let order = old.ok_or_else(|| Error::not_found("the group"))?.1.order;
            (id, order)
        }
        None => {
            let last = all.iter().map(|(_, group)| group.order).max().unwrap_or(0);
            (new_id()?, last.saturating_add(1))
        }
    };
    let record = GroupRecord {
        name: name.into(),
        order,
    };
    app.put("group", &id, &record)?;
    Ok(group_json(&id, &record))
}

fn delete_group(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    for (book_id, mut book) in store.list::<BookRecord>("book")? {
        if book.group_id.as_deref() == Some(id) {
            book.group_id = None;
            store.put("book", &book_id, &book)?;
        }
    }
    store.delete("group", id)?;
    app.changed(&["book", "group"], false);
    Ok(())
}

pub fn new_id() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::new("storage", "the system has no random numbers"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests;
