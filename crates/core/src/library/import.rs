//! debt: a stand-in until the reader module brings the real import. It does not check the EPUB file.

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{BookRecord, book, file_path};
use crate::store::now_ms;
use crate::{App, Error, Result};

/// Adds an EPUB file to the library. Returns the new book, or the existing one for the same file.
pub async fn import(app: &App, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
    let (app, file_name) = (app.clone(), file_name.to_string());
    tokio::task::spawn_blocking(move || {
        if !bytes.starts_with(b"PK") {
            return Err(Error::new("notEpub", "the file is not an EPUB file"));
        }
        let field = |name: &str| {
            let text = String::from_utf8_lossy(&bytes);
            let start = text.find(&format!("<dc:{name}>"))? + name.len() + 5;
            Some(text[start..].split("</").next()?.to_string())
        };
        let file: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let id = file[..32].to_string();
        let path = file_path(&app, &file)?;
        std::fs::create_dir_all(path.with_file_name(""))?;
        std::fs::write(path, &bytes)?;
        if app.store()?.get::<BookRecord>("book", &id)?.is_none() {
            let record = BookRecord {
                title: field("title").unwrap_or_else(|| file_name.trim_end_matches(".epub").into()),
                author: field("creator").unwrap_or_default(),
                language: field("language").unwrap_or_default(),
                file,
                added_at: now_ms(),
                ..BookRecord::default()
            };
            app.put("book", &id, &record)?;
        }
        book(&app, &id)
    })
    .await
    .map_err(|_| Error::new("storage", "the import stopped"))?
}
