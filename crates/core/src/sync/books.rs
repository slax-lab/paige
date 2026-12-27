//! The files of the books. A download continues after a break, and a file counts only after its SHA-256 is correct.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use iroh::endpoint::{Connection, SendStream};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use super::protocol::{REPLY_LIMIT, Reply, Request, ask, gone, quiet, unexpected, write};
use crate::library::{self, BookRecord, file_path};
use crate::{App, Error, Result};

const MAX_BOOK: u64 = 1024 * 1024 * 1024;
/// Not `part`, because the library uses it for its own temporary files.
pub const PART: &str = "download";

/// The same shape as `BookProgress` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookProgress {
    /// The books that this device gets, but does not have yet.
    pub missing: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download: Option<Download>,
}

/// The current download, or the last one if it stopped before its end.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub book_id: String,
    /// The name of the other device.
    pub from: String,
    pub done: u64,
    pub size: u64,
    /// Bytes in a second.
    pub speed: u64,
    pub active: bool,
}

/// The files that this device needs, the most important one first. Removes parts of downloads that nobody needs any more.
pub fn missing(app: &App) -> Result<Vec<String>> {
    let mut files = Vec::new();
    let books = app.store()?.list::<BookRecord>("book")?;
    let kept = library::kept(app, &books)?;
    let mut books: HashMap<String, BookRecord> = books.into_iter().collect();
    for id in kept {
        let Some(book) = books.remove(&id) else { continue };
        // The ID is the start of the SHA-256. Without this check, the end of the download removes the file again.
        let is_own_file = book.file.get(..32) == Some(&id);
        if is_own_file && file_path(app, &book.file).is_ok_and(|path| !path.is_file()) {
            files.push(book.file);
        }
    }
    if let Ok(entries) = std::fs::read_dir(app.library_directory()?.join("books")) {
        for path in entries.flatten().map(|entry| entry.path()) {
            let is_part = path.extension().is_some_and(|extension| extension == PART);
            let name = path.file_stem().and_then(|name| name.to_str());
            if is_part && !name.is_some_and(|name| files.iter().any(|file| file == name)) {
                std::fs::remove_file(path)?;
            }
        }
    }
    Ok(files)
}

/// Gets one file from another device. Calls `report` with the received bytes and the size, first at the start.
pub async fn download(app: &App, connection: &Connection, file: &str, mut report: impl FnMut(u64, u64)) -> Result<()> {
    let path = file_path(app, file)?;
    let part = path.with_extension(PART);
    tokio::fs::create_dir_all(path.with_file_name("")).await?;
    let mut output = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&part)
        .await?;
    let mut done = output.metadata().await?.len();
    let request = Request::Book {
        file: file.into(),
        offset: done,
    };
    let (reply, mut input) = ask(connection, &request, REPLY_LIMIT).await?;
    let Reply::Book { size } = reply else {
        return Err(unexpected());
    };
    if size > MAX_BOOK || size < done {
        drop(output);
        tokio::fs::remove_file(&part).await?;
        return Err(bad());
    }
    report(done, size);
    let copy = async {
        while done < size {
            let limit = (size - done).min(256 * 1024) as usize;
            let chunk = quiet(REPLY_LIMIT, input.read_chunk(limit)).await?.map_err(gone)?;
            let chunk = chunk.ok_or_else(|| gone(()))?;
            output.write_all(&chunk).await?;
            done += chunk.len() as u64;
            report(done, size);
        }
        Ok(())
    };
    let copied: Result<()> = copy.await;
    // A write of this file continues in the background. The next try reads the length, so it must not start before.
    output.flush().await?;
    copied?;
    output.sync_all().await?;
    drop(output);

    let (app, file) = (app.clone(), file.to_string());
    tokio::task::spawn_blocking(move || {
        if hash(&part)? != file {
            std::fs::remove_file(&part)?;
            return Err(bad());
        }
        let _books = app.lock_books();
        std::fs::rename(&part, &path)?;
        // The user can delete the book during the download.
        let id = &file[..32];
        if app.store()?.get::<BookRecord>("book", id)?.is_none() {
            std::fs::remove_file(&path)?;
        }
        app.changed(&["book"], true);
        Ok(())
    })
    .await
    .map_err(|_| Error::new("storage", "the check of the book stopped"))?
}

/// The largest cover that goes to another device. Base64 makes it larger, and it must fit into one message.
const MAX_COVER: usize = 4 * 1024 * 1024;

/// Gets the cover of a book whose file stays on the other devices.
pub async fn get_cover(app: &App, connection: &Connection, file: &str) -> Result<()> {
    let request = Request::Cover { file: file.into() };
    let (Reply::Cover { data }, _) = ask(connection, &request, REPLY_LIMIT).await? else {
        return Err(unexpected());
    };
    let bytes = BASE64_STANDARD.decode(data).map_err(|_| unexpected())?;
    let (app, file) = (app.clone(), file.to_string());
    tokio::task::spawn_blocking(move || library::keep_cover(&app, &file, &bytes))
        .await
        .map_err(|_| Error::new("storage", "the work on the cover stopped"))?
}

pub async fn send_cover(app: &App, stream: &mut SendStream, file: &str) -> Result<()> {
    let bytes = library::read_cover(app, file).await?;
    if bytes.len() > MAX_COVER {
        return Err(Error::new("tooLarge", "the cover is too large"));
    }
    let data = BASE64_STANDARD.encode(bytes);
    write(stream, &Reply::Cover { data }).await
}

fn bad() -> Error {
    Error::new("badBook", "the file of the book is not correct")
}

fn hash(path: &Path) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    let mut input = std::fs::File::open(path)?;
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Sends one file to another device.
pub async fn send(app: &App, stream: &mut SendStream, file: &str, offset: u64) -> Result<()> {
    let missing = |_| Error::new("noBook", "this device does not have the book");
    let mut input = tokio::fs::File::open(file_path(app, file)?).await.map_err(missing)?;
    let size = input.metadata().await?.len();
    // Records and answers go first.
    stream.set_priority(-1).map_err(gone)?;
    write(stream, &Reply::Book { size }).await?;
    input.seek(std::io::SeekFrom::Start(offset.min(size))).await?;
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = input.read(&mut buffer).await?;
        if count == 0 {
            return Ok(());
        }
        stream.write_all(&buffer[..count]).await.map_err(gone)?;
    }
}
