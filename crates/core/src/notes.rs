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

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "list" => list(app, args(value)?),
        "saveHighlight" => save_highlight(app, args(value)?),
        "saveBookmark" => save_bookmark(app, args(value)?),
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
    reply(highlight)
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
