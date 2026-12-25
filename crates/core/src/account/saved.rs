//! The file that remembers the account of this device. It has no secrets.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::{App, Error, Result};

const FILE: &str = "account.json";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
    /// Replaces the account server of the configuration.
    pub server: Option<String>,
    pub account: Option<SavedAccount>,
    /// Accounts whose directories must go. A file can still be open, so the next start tries again.
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAccount {
    pub account_id: String,
    pub email: String,
    pub device_id: String,
    pub approved: bool,
    pub trial_left: u32,
    /// The user asked for the deletion, and the answer of the server is unknown.
    #[serde(default)]
    pub deleting: bool,
}

impl Saved {
    /// A damaged file only signs the device out. The books stay in the directory of the account.
    pub fn read(data: &Path) -> Self {
        fs::read(data.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn write(&self, data: &Path) -> Result<()> {
        let new = data.join("account.json.new");
        fs::write(&new, serde_json::to_vec(self)?)?;
        fs::rename(new, data.join(FILE))?;
        Ok(())
    }
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Changes the file, outside the async threads.
pub async fn save(app: &App, change: impl FnOnce(&mut Saved) + Send + 'static) -> Result<()> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let mut saved = lock(&app.accounts().saved);
        change(&mut saved);
        saved.write(&app.config().data)
    })
    .await
    .map_err(|_| Error::new("storage", "the work on the account file stopped"))?
}

/// An ID becomes a directory name, and it comes from a server.
pub fn is_account_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Deletes the directories of deleted accounts. Keeps the ones that are not empty yet for the next start.
pub fn remove_directories(data: &Path, ids: Vec<String>) -> Vec<String> {
    ids.into_iter()
        .filter(|id| is_account_id(id))
        .filter(|id| {
            let directory = data.join("accounts").join(id);
            fs::remove_dir_all(&directory).is_err() && directory.exists()
        })
        .collect()
}
