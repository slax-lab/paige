//! Files that the system gives to the app: file association, drop and share.
//! The files wait here until the interface asks for them, so an early file is not lost.

use std::io::Read;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use paige_core::Error;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

/// The core refuses larger books. One more byte is enough for its size check.
const LIMIT: u64 = 200 * 1024 * 1024 + 1;

#[derive(Default)]
pub struct Opened {
    files: Mutex<Files>,
    /// On Android the activity copies shared files into this directory. Each file has its own subdirectory.
    inbox: OnceLock<PathBuf>,
}

#[derive(Default)]
struct Files {
    /// The index is the ID. The second value is `true` after the interface has read the file.
    paths: Vec<(PathBuf, bool)>,
    /// The number of files that the interface knows.
    announced: usize,
}

#[derive(Serialize)]
pub struct OpenedFile {
    id: usize,
    name: String,
}

impl Opened {
    pub fn set_inbox(&self, inbox: PathBuf) {
        let _ = self.inbox.set(inbox);
    }

    fn files(&self) -> MutexGuard<'_, Files> {
        self.files.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn add(&self, paths: Vec<PathBuf>) {
        let paths = paths.into_iter().filter(|path| path.is_file());
        self.files().paths.extend(paths.map(|path| (path, false)));
    }

    fn collect_inbox(&self) {
        let Some(Ok(directories)) = self.inbox.get().map(std::fs::read_dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = directories
            .flatten()
            .filter_map(|directory| std::fs::read_dir(directory.path()).ok())
            .flat_map(|files| files.flatten().map(|file| file.path()))
            .collect();
        paths.sort();
        let mut files = self.files();
        paths.retain(|path| !files.paths.iter().any(|(known, _)| known == path));
        files.paths.extend(paths.into_iter().map(|path| (path, false)));
    }

    fn announce(&self) -> Vec<OpenedFile> {
        let mut files = self.files();
        let first = files.announced;
        files.announced = files.paths.len();
        let new = files.paths.iter().enumerate().skip(first);
        new.filter_map(|(id, (path, _))| {
            let name = path.file_name()?.to_string_lossy().into_owned();
            Some(OpenedFile { id, name })
        })
        .collect()
    }

    /// Reads a file once.
    pub async fn read(&self, id: &str) -> Result<Vec<u8>, Error> {
        let path = id
            .parse::<usize>()
            .ok()
            .and_then(|id| {
                let mut files = self.files();
                let (path, read) = files.paths.get_mut(id)?;
                (!std::mem::replace(read, true)).then(|| path.clone())
            })
            .ok_or_else(|| Error::not_found("the opened file"))?;
        let copy = self.inbox.get().is_some_and(|inbox| path.starts_with(inbox));
        // iOS copies a shared file into `Documents/Inbox` of the app.
        let system_copy = cfg!(target_os = "ios") && path.parent().is_some_and(|parent| parent.ends_with("Inbox"));
        tauri::async_runtime::spawn_blocking(move || {
            let mut content = Vec::new();
            std::fs::File::open(&path)?.take(LIMIT).read_to_end(&mut content)?;
            if copy && let Some(directory) = path.parent() {
                std::fs::remove_dir_all(directory)?;
            } else if system_copy {
                std::fs::remove_file(&path)?;
            }
            Ok(content)
        })
        .await
        .unwrap_or_else(|_| Err(Error::new("storage", "the opened file cannot be read")))
    }
}

/// Keeps the files and tells the interface.
#[cfg_attr(target_os = "android", allow(dead_code))] // Android uses the inbox.
pub fn open(handle: &AppHandle, paths: Vec<PathBuf>) {
    handle.state::<Opened>().add(paths);
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.eval("window.dispatchEvent(new Event('paige:opened'))");
    }
}

/// Returns the new files. The interface reads each one from `paige://localhost/opened/<ID>`.
#[tauri::command]
pub fn opened_files(opened: State<Opened>) -> Vec<OpenedFile> {
    opened.collect_inbox();
    opened.announce()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_interface_gets_each_file_once() {
        let directory = tempfile::tempdir().unwrap();
        let inbox = directory.path().join("opened");
        let shared = inbox.join("1").join("共享 100%.epub");
        std::fs::create_dir_all(shared.parent().unwrap()).unwrap();
        std::fs::write(&shared, "shared").unwrap();
        let book = directory.path().join("book.epub");
        std::fs::write(&book, "book").unwrap();

        let opened = Opened::default();
        opened.add(vec![
            book.clone(),
            directory.path().into(),
            directory.path().join("missing"),
        ]);
        opened.set_inbox(inbox);
        opened.collect_inbox();
        let names: Vec<String> = opened.announce().into_iter().map(|file| file.name).collect();
        assert_eq!(names, ["book.epub", "共享 100%.epub"]);

        let read = |id| tauri::async_runtime::block_on(opened.read(id));
        assert_eq!(read("0").unwrap(), b"book");
        assert_eq!(read("1").unwrap(), b"shared");
        assert!(read("1").is_err());
        assert!(read("9").is_err());
        assert!(book.exists() && !shared.exists());

        opened.collect_inbox();
        assert!(opened.announce().is_empty());
        // The user can open the same file again.
        opened.add(vec![book]);
        assert_eq!(opened.announce()[0].id, 2);
    }
}
