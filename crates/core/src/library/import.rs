//! Adds EPUB files to the library.

use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::app::reply;
use crate::book::{self, Progress};
use crate::store::now_ms;
use crate::{App, Error, Result};

/// The data of a `book` record. The ID is the start of `sha256`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BookRecord {
    pub title: String,
    pub author: String,
    pub language: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pack_id: Option<String>,
    pub added_at: u64,
}

/// A book as the interface sees it. See `Book` in src/commands.ts.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: String,
    pub title: String,
    pub author: String,
    pub language: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pack_id: Option<String>,
    pub added_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_at: Option<u64>,
    pub progress: f64,
    pub ready: bool,
}

/// Joins a `book` record and its `progress` record.
pub fn describe(app: &App, id: &str, record: BookRecord, progress: Option<Progress>) -> Result<Book> {
    Ok(Book {
        ready: path(app, &record.sha256)?.exists(),
        id: id.into(),
        title: record.title,
        author: record.author,
        language: record.language,
        description: record.description,
        cover: record.cover,
        group_id: record.group_id,
        pack_id: record.pack_id,
        added_at: record.added_at,
        opened_at: progress.as_ref().map(|progress| progress.opened_at),
        progress: progress.map_or(0.0, |progress| progress.progress),
    })
}

pub fn book(app: &App, id: &str) -> Result<Book> {
    let store = app.store()?;
    let record: BookRecord = store.get("book", id)?.ok_or_else(|| Error::not_found("the book"))?;
    describe(app, id, record, store.get("progress", id)?)
}

/// Returns the path of the EPUB file of a book. The file is missing while it is still on another device.
pub fn file(app: &App, id: &str) -> Result<PathBuf> {
    let record: BookRecord = app
        .store()?
        .get("book", id)?
        .ok_or_else(|| Error::not_found("the book"))?;
    path(app, &record.sha256)
}

fn path(app: &App, sha256: &str) -> Result<PathBuf> {
    // The value can come from another device. It must not become a path to somewhere else.
    if sha256.len() != 64 || !sha256.chars().all(|next| next.is_ascii_hexdigit()) {
        return Err(Error::new("badRecord", "the book has a wrong SHA-256"));
    }
    Ok(app.account_directory()?.join("books").join(format!("{sha256}.epub")))
}

/// Checks the file, stores it, and saves the `book` record. The same file is always the same book.
pub async fn import(app: &App, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
    let work = app.clone();
    let title = title_from(file_name);
    tokio::task::spawn_blocking(move || {
        let app = &work;
        let metadata = book::inspect(&bytes)?;
        let sha256: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let id = &sha256[..32];
        let path = path(app, &sha256)?;
        if !path.exists() {
            save(&path, &bytes)?;
        }
        if app.store()?.get::<BookRecord>("book", id)?.is_none() {
            let record = BookRecord {
                title: if metadata.title.is_empty() {
                    title
                } else {
                    metadata.title
                },
                author: metadata.author,
                language: metadata.language,
                description: metadata.description,
                cover: metadata.cover,
                added_at: now_ms(),
                sha256: sha256.clone(),
                ..BookRecord::default()
            };
            app.put("book", id, &record)?;
        }
        reply(book(app, id)?)
    })
    .await
    .map_err(|_| Error::new("badBook", "the import stopped"))?
}

/// Writes to a temporary file first, so a stop in the middle does not leave a damaged book.
fn save(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    if let Some(directory) = path.parent() {
        std::fs::create_dir_all(directory)?;
    }
    let temporary = path.with_extension(format!("{:?}.part", std::thread::current().id()));
    let mut file = std::fs::File::create(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

fn title_from(file_name: &str) -> String {
    let name = file_name.rsplit(['/', '\\']).next().unwrap_or_default();
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem).trim();
    stem.chars().take(200).collect()
}
