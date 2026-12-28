//! Adds EPUB files to the library.

use std::io::Write;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{BookRecord, DELETED, ONLINE_COVER, book, file_path, mark_opened};
use crate::app::reply;
use crate::store::now_ms;
use crate::{App, Error, Result, learn};

/// Checks the file, stores it, and saves the `book` record. The same file is always the same book.
pub async fn import(app: &App, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
    add(app, file_name, bytes, false).await
}

/// Adds the book of a content pack. Does nothing if the user knows the book, also if the user deleted it.
pub async fn import_default(app: &App, file_name: &str, bytes: Vec<u8>) -> Result<()> {
    match add(app, file_name, bytes, true).await {
        Err(error) if error.code == "notFound" => Ok(()),
        result => result.map(drop),
    }
}

async fn add(app: &App, file_name: &str, bytes: Vec<u8>, default: bool) -> Result<Value> {
    let packs = learn::packs(app).await?;
    let work = app.clone();
    let title = title_from(file_name);
    tokio::task::spawn_blocking(move || {
        let app = &work;
        let metadata = crate::book::inspect(&bytes)?;
        let file: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let id = &file[..32];
        let _books = app.lock_books();
        let store = app.store()?;
        if default && store.is_known("book", id)? {
            return reply(book(app, id)?);
        }
        let path = file_path(app, &file)?;
        if !path.exists() {
            save(&path, &bytes)?;
        }
        if store.get::<BookRecord>("book", id)?.is_none() {
            // A deleted book comes back with the title, the group and the cover that the user gave it.
            let known: Option<BookRecord> = store.get(DELETED, id).unwrap_or_default();
            let own_cover = metadata.cover.clone();
            let mut details = known.unwrap_or_else(|| BookRecord {
                title: if metadata.title.is_empty() {
                    title
                } else {
                    metadata.title
                },
                author: metadata.author,
                language: metadata.language,
                description: metadata.description,
                cover: metadata.cover,
                ..BookRecord::default()
            });
            let is_online = details
                .cover
                .as_ref()
                .is_some_and(|cover| cover.starts_with(ONLINE_COVER));
            if is_online && !matches!(store.get::<Value>("cover", id), Ok(Some(_))) {
                details.cover = own_cover;
            }
            let record = BookRecord {
                added_at: now_ms(),
                // A delete ends the pin. An old pin could also go above the limit.
                pinned_at: None,
                file: file.clone(),
                pack_id: packs
                    .iter()
                    .find(|bundle| bundle.book_id == id)
                    .map(|bundle| bundle.pack.id.clone()),
                ..details
            };
            if !default {
                app.put("book", id, &record)?;
            } else if store.put_default("book", id, &record)? {
                app.changed(&["book"], false);
            }
        } else if !default {
            // The user looks for this book now, so it moves to the front like a new one.
            mark_opened(app, id)?;
            app.changed(&["book"], false);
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
