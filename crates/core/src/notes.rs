//! Highlights and bookmarks. Both point to a place in a book.

use std::hash::{BuildHasher, RandomState};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::app::{args, reply, unknown};
use crate::book::MAX_QUOTE;
use crate::store::now_ms;
use crate::{App, Error, Place, Result, library};

const MAX_NOTE: usize = 20_000;
const MAX_TITLE: usize = 200;
/// The local value with the texts of notes that are not saved yet. They stay in the database of the account,
/// so the next user of the device cannot see them, and they do not sync.
const DRAFTS: &str = "noteDrafts";

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Color {
    Yellow,
    Green,
    Blue,
    Pink,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Highlight {
    /// The record has the ID outside its data.
    #[serde(default)]
    id: String,
    book_id: String,
    place: Place,
    color: Color,
    #[serde(default)]
    note: String,
    created_at: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bookmark {
    #[serde(default)]
    id: String,
    book_id: String,
    place: Place,
    title: String,
    created_at: u64,
}

/// The text of a note that the user writes now, or that the app could not save.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    /// The highlight, if the note is not new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    book_id: String,
    place: Place,
    color: Color,
    note: String,
    /// The highlight when the user started to write. The interface compares it with the current one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saved: Option<Saved>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Saved {
    color: Color,
    note: String,
}

impl Draft {
    fn is_at(&self, book_id: &str, place: &Place) -> bool {
        self.book_id == book_id
            && (&self.place.unit, self.place.start, self.place.end) == (&place.unit, place.start, place.end)
    }
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "list" => list(app, args(value)?),
        "saveHighlight" => save_highlight(app, args(value)?),
        "saveBookmark" => save_bookmark(app, args(value)?),
        "saveDraft" => save_draft(app, args(value)?),
        "drafts" => drafts(app, args(value)?),
        "delete" => {
            #[derive(Deserialize)]
            struct Delete {
                kind: String,
                id: String,
            }
            let Delete { kind, id } = args(value)?;
            if !matches!(kind.as_str(), "highlight" | "bookmark") {
                return Err(Error::new("badRequest", "this kind is not a note"));
            }
            app.delete(&kind, &id)?;
            Ok(Value::Null)
        }
        "restore" => restore(app, args(value)?),
        _ => Err(unknown(action)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    book_id: Option<String>,
}

fn list(app: &App, List { book_id }: List) -> Result<Value> {
    let store = app.store()?;
    let wanted = |id: &str| book_id.as_deref().is_none_or(|book| book == id);
    let mut highlights: Vec<Highlight> = store
        .list("highlight")?
        .into_iter()
        .map(|(id, item)| Highlight { id, ..item })
        .filter(|item| wanted(&item.book_id))
        .collect();
    let mut bookmarks: Vec<Bookmark> = store
        .list("bookmark")?
        .into_iter()
        .map(|(id, item)| Bookmark { id, ..item })
        .filter(|item| wanted(&item.book_id))
        .collect();
    highlights.sort_by_key(|item| item.created_at);
    bookmarks.sort_by_key(|item| item.created_at);
    reply(json!({ "highlights": highlights, "bookmarks": bookmarks }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveHighlight {
    id: Option<String>,
    book_id: String,
    place: Place,
    color: Color,
    note: String,
}

fn save_highlight(app: &App, new: SaveHighlight) -> Result<Value> {
    if new.place.end <= new.place.start {
        return Err(Error::new("badRequest", "a highlight needs a text"));
    }
    library::book(app, &new.book_id)?;
    let old: Option<Highlight> = match &new.id {
        // Another device can delete a highlight while this one edits it. The edit must not bring it back.
        Some(id) => Some(
            app.store()?
                .get("highlight", id)?
                .ok_or_else(|| Error::not_found("the highlight"))?,
        ),
        None => None,
    };
    let highlight = Highlight {
        id: new.id.unwrap_or_else(new_id),
        book_id: new.book_id,
        place: short(new.place),
        color: new.color,
        note: new.note.trim().chars().take(MAX_NOTE).collect(),
        created_at: old.map_or_else(now_ms, |old| old.created_at),
    };
    app.put("highlight", &highlight.id, &highlight)?;
    let store = app.store()?;
    let mut drafts: Vec<Draft> = store.local(DRAFTS)?.unwrap_or_default();
    let count = drafts.len();
    // A new colour for the same text does not save the note.
    drafts.retain(|draft| !draft.is_at(&highlight.book_id, &highlight.place) || draft.note.trim() != highlight.note);
    if drafts.len() < count {
        store.set_local(DRAFTS, &drafts)?;
    }
    reply(highlight)
}

/// Keeps the text of a note while the user writes it. An empty text removes it.
fn save_draft(app: &App, new: Draft) -> Result<Value> {
    let store = app.store()?;
    let new = Draft {
        place: short(new.place),
        note: new.note.chars().take(MAX_NOTE).collect(),
        ..new
    };
    let mut drafts: Vec<Draft> = store.local(DRAFTS)?.unwrap_or_default();
    let has_records = |id: &str| {
        let exists = |kind| matches!(store.get::<Value>(kind, id), Ok(Some(_)));
        exists("book") || exists(library::DELETED)
    };
    drafts.retain(|draft| !draft.is_at(&new.book_id, &new.place) && has_records(&draft.book_id));
    if !new.note.trim().is_empty() {
        library::book(app, &new.book_id)?;
        drafts.push(new);
    }
    store.set_local(DRAFTS, &drafts)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BookId {
    book_id: String,
}

fn drafts(app: &App, BookId { book_id }: BookId) -> Result<Value> {
    let drafts: Vec<Draft> = app.store()?.local(DRAFTS)?.unwrap_or_default();
    reply(
        drafts
            .into_iter()
            .filter(|draft| draft.book_id == book_id)
            .collect::<Vec<_>>(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveBookmark {
    book_id: String,
    place: Place,
    title: String,
}

fn save_bookmark(app: &App, new: SaveBookmark) -> Result<Value> {
    library::book(app, &new.book_id)?;
    let bookmark = Bookmark {
        id: new_id(),
        book_id: new.book_id,
        place: short(new.place),
        title: new.title.trim().chars().take(MAX_TITLE).collect(),
        created_at: now_ms(),
    };
    app.put("bookmark", &bookmark.id, &bookmark)?;
    reply(bookmark)
}

#[derive(Deserialize)]
struct Restore {
    kind: String,
    item: Value,
}

/// Brings a deleted note back with the same ID, so the other devices show the same note again.
fn restore(app: &App, Restore { kind, item }: Restore) -> Result<Value> {
    match kind.as_str() {
        "highlight" => {
            let old: Highlight = args(item)?;
            let new = Highlight {
                place: short(old.place),
                note: old.note.chars().take(MAX_NOTE).collect(),
                ..old
            };
            put_back(app, &kind, &new.id, &new.book_id, &new)
        }
        "bookmark" => {
            let old: Bookmark = args(item)?;
            let new = Bookmark {
                place: short(old.place),
                title: old.title.chars().take(MAX_TITLE).collect(),
                ..old
            };
            put_back(app, &kind, &new.id, &new.book_id, &new)
        }
        _ => Err(Error::new("badRequest", "this kind is not a note")),
    }
}

fn put_back(app: &App, kind: &str, id: &str, book_id: &str, item: &impl Serialize) -> Result<Value> {
    library::book(app, book_id)?;
    let store = app.store()?;
    if !store.is_known(kind, id)? {
        return Err(Error::not_found("the deleted note"));
    }
    // Another device can bring it back first, and also change it.
    if store.get::<Value>(kind, id)?.is_none() {
        app.put(kind, id, item)?;
    }
    Ok(Value::Null)
}

fn short(place: Place) -> Place {
    Place {
        quote: place.quote.chars().take(MAX_QUOTE).collect(),
        ..place
    }
}

/// The standard library seeds each `RandomState` from the random numbers of the system.
fn new_id() -> String {
    let part = |salt: u8| RandomState::new().hash_one((salt, now_ms()));
    format!("{:016x}{:016x}", part(0), part(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Config;
    use crate::library::BookRecord;

    fn app() -> (tempfile::TempDir, App) {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            data: dir.path().into(),
            server: "http://127.0.0.1:9".into(),
            device_name: "test".into(),
            computer: true,
            ..Default::default()
        })
        .unwrap();
        crate::open_for_test(&app).unwrap();
        for id in ["b1", "b2"] {
            let record = BookRecord {
                file: "a".repeat(64),
                ..BookRecord::default()
            };
            app.put("book", id, &record).unwrap();
        }
        (dir, app)
    }

    fn place(start: u32, end: u32) -> Value {
        json!({ "unit": "a", "start": start, "end": end, "quote": "月光" })
    }

    async fn save(app: &App, book: &str, id: Option<&str>, note: &str) -> Result<Value> {
        let args = json!({ "id": id, "bookId": book, "place": place(1, 3), "color": "yellow", "note": note });
        app.call("notes.saveHighlight", args).await
    }

    #[tokio::test]
    async fn keeps_the_text_of_a_note_until_it_is_saved() {
        let (_dir, app) = app();
        let draft = |book: &str, start: u32, note: &str| {
            let args = json!({ "bookId": book, "place": place(start, 3), "color": "pink", "note": note });
            let app = app.clone();
            async move { app.call("notes.saveDraft", args).await.unwrap() }
        };
        let texts = |book: &str| {
            let (app, args) = (app.clone(), json!({ "bookId": book }));
            async move {
                let list = app.call("notes.drafts", args).await.unwrap();
                let texts = list
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|draft| draft["note"].as_str().unwrap().to_string());
                texts.collect::<Vec<_>>()
            }
        };
        let synced = app.store().unwrap().changes(0, 100).unwrap();
        draft("b1", 1, "一").await;
        draft("b1", 1, "一二 ").await;
        draft("b1", 2, "三").await;
        draft("b2", 1, "四").await;
        assert_eq!(texts("b1").await, ["一二 ", "三"]);
        assert_eq!(app.store().unwrap().changes(0, 100).unwrap(), synced);

        let old = json!({ "note": "旧", "color": "green" });
        let mut other = json!({ "bookId": "b1", "place": place(5, 7), "color": "pink", "note": "新", "saved": old });
        app.call("notes.saveDraft", other.clone()).await.unwrap();
        let list = app.call("notes.drafts", json!({ "bookId": "b1" })).await.unwrap();
        assert_eq!(list[2]["saved"], old);
        other["note"] = json!("");
        app.call("notes.saveDraft", other).await.unwrap();

        // A highlight without the note does not save the text.
        save(&app, "b1", None, "").await.unwrap();
        assert_eq!(texts("b1").await, ["一二 ", "三"]);
        save(&app, "b1", None, "一二").await.unwrap();
        assert_eq!(texts("b1").await, ["三"]);
        draft("b1", 2, " ").await;
        assert!(texts("b1").await.is_empty());

        // The text of a deleted book stays, until the user also deletes the records.
        draft("b1", 2, "五").await;
        app.call("library.delete", json!({ "ids": ["b2"] })).await.unwrap();
        draft("b1", 2, "五六").await;
        assert_eq!(texts("b2").await, ["四"]);
        app.call("library.delete", json!({ "ids": ["b2"], "everything": true }))
            .await
            .unwrap();
        draft("b1", 2, "六").await;
        assert!(texts("b2").await.is_empty());
    }

    #[tokio::test]
    async fn saves_changes_and_deletes_notes() {
        let (_dir, app) = app();
        let first = save(&app, "b1", None, "").await.unwrap();
        save(&app, "b2", None, "").await.unwrap();
        let id = first["id"].as_str().unwrap();
        let changed = save(&app, "b1", Some(id), " 好 ").await.unwrap();
        assert_eq!(
            (&changed["note"], &changed["createdAt"]),
            (&json!("好"), &first["createdAt"])
        );
        let bookmark = json!({ "bookId": "b1", "place": place(1, 1), "title": "第一章" });
        app.call("notes.saveBookmark", bookmark).await.unwrap();

        let list = app.call("notes.list", json!({ "bookId": "b1" })).await.unwrap();
        assert_eq!(list["highlights"], json!([changed]));
        assert_eq!(list["bookmarks"][0]["title"], "第一章");
        let all = app.call("notes.list", json!({})).await.unwrap();
        assert_eq!(all["highlights"].as_array().unwrap().len(), 2);

        app.call("notes.delete", json!({ "kind": "highlight", "id": id }))
            .await
            .unwrap();
        assert_eq!(save(&app, "b1", Some(id), "x").await.unwrap_err().code, "notFound");
        let list = app.call("notes.list", json!({ "bookId": "b1" })).await.unwrap();
        assert_eq!(list["highlights"], json!([]));
    }

    #[tokio::test]
    async fn brings_a_deleted_note_back() {
        let (_dir, app) = app();
        let highlight = save(&app, "b1", None, "好").await.unwrap();
        let bookmark = json!({ "bookId": "b1", "place": place(1, 1), "title": "第一章" });
        let bookmark = app.call("notes.saveBookmark", bookmark).await.unwrap();
        let list = async || app.call("notes.list", json!({ "bookId": "b1" })).await.unwrap();
        let before = list().await;
        for (kind, item) in [("highlight", &highlight), ("bookmark", &bookmark)] {
            app.call("notes.delete", json!({ "kind": kind, "id": item["id"] }))
                .await
                .unwrap();
            assert_ne!(list().await, before);
            let restore = json!({ "kind": kind, "item": item });
            app.call("notes.restore", restore.clone()).await.unwrap();
            assert_eq!(list().await, before);

            // A note that is there does not go back to an old state.
            let count = app.store().unwrap().changes(0, 100).unwrap();
            app.call("notes.restore", restore).await.unwrap();
            assert_eq!(app.store().unwrap().changes(0, 100).unwrap(), count);
        }

        // Only a deleted note can come back, and only while its book is there.
        let mut unknown = highlight.clone();
        unknown["id"] = json!("other");
        let restore = |kind: &str, item: &Value| app.call("notes.restore", json!({ "kind": kind, "item": item }));
        assert_eq!(restore("highlight", &unknown).await.unwrap_err().code, "notFound");
        assert_eq!(restore("book", &highlight).await.unwrap_err().code, "badRequest");
        app.call("library.delete", json!({ "ids": ["b1"] })).await.unwrap();
        assert_eq!(restore("highlight", &highlight).await.unwrap_err().code, "notFound");
    }

    #[tokio::test]
    async fn rejects_wrong_notes() {
        let (_dir, app) = app();
        assert_eq!(save(&app, "gone", None, "").await.unwrap_err().code, "notFound");
        let delete = json!({ "kind": "book", "id": "b1" });
        assert_eq!(app.call("notes.delete", delete).await.unwrap_err().code, "badRequest");
        let empty = json!({ "bookId": "b1", "place": place(3, 3), "color": "blue", "note": "" });
        assert_eq!(
            app.call("notes.saveHighlight", empty).await.unwrap_err().code,
            "badRequest"
        );
    }
}
