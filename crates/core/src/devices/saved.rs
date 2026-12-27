//! The file that says which library this device opens. It has no secrets.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::{Error, Result};

const FILE: &str = "account.json";
/// Each library has a directory here. The names `account` come from the time when a library belonged to an account.
pub const DIRECTORY: &str = "accounts";
pub const DATABASE: &str = "paige.db";

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct File {
    account: Option<Saved>,
    /// Libraries of deleted accounts that are still on the disk. Only an older app adds them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    remove: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    #[serde(rename = "accountId")]
    pub library_id: String,
    /// The name of this device in the clocks of its records.
    pub device_id: String,
}

impl Saved {
    /// Returns the library of this device. Without a readable file, it takes the library that changed last, because an
    /// older app closed the library at the sign-out. The first start makes a new one.
    pub fn read(data: &Path) -> Result<Self> {
        let bytes = fs::read(data.join(FILE)).unwrap_or_default();
        let mut file: File = serde_json::from_slice(&bytes).unwrap_or_default();
        file.remove.retain(|id| {
            let directory = data.join(DIRECTORY).join(id);
            is_id(id) && fs::remove_dir_all(&directory).is_err() && directory.exists()
        });
        let saved = match file.account.take().filter(|saved| is_id(&saved.library_id)) {
            Some(saved) => saved,
            None => Self {
                library_id: match newest(data, &file.remove) {
                    Some(id) => id,
                    None => new_id()?,
                },
                device_id: new_id()?,
            },
        };
        file.account = Some(saved.clone());
        // An older app also saved the email address here. The new file does not have it.
        let new = serde_json::to_vec(&file)?;
        if new != bytes {
            let path = data.join("account.json.new");
            fs::write(&path, new)?;
            fs::rename(path, data.join(FILE))?;
        }
        Ok(saved)
    }
}

fn newest(data: &Path, deleted: &[String]) -> Option<String> {
    let libraries = fs::read_dir(data.join(DIRECTORY)).ok()?.filter_map(|entry| {
        let entry = entry.ok()?;
        let id = entry
            .file_name()
            .into_string()
            .ok()
            .filter(|id| is_id(id) && !deleted.contains(id))?;
        let changed = fs::metadata(entry.path().join(DATABASE)).ok()?.modified().ok()?;
        Some((changed, id))
    });
    libraries.max().map(|(_, id)| id)
}

fn new_id() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::new("storage", "the system has no random numbers"))?;
    Ok(super::hex(&bytes))
}

/// An ID becomes a directory name.
fn is_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
