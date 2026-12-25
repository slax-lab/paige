//! Adds EPUB files to the library.

use std::io::Write;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{BookRecord, book, file_path};
use crate::app::reply;
use crate::store::now_ms;
use crate::{App, Error, Result};

/// Checks the file, stores it, and saves the `book` record. The same file is always the same book.
pub async fn import(app: &App, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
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
        let path = file_path(app, &file)?;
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
                file: file.clone(),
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
