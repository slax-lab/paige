use std::collections::BTreeSet;
use std::sync::Mutex;

use serde::Serialize;

pub type Result<T> = std::result::Result<T, Error>;

/// The interface selects a message by `code`. `message` is for logs and must not contain user content or secrets.
#[derive(Debug, thiserror::Error, Serialize)]
#[error("{code}: {message}")]
pub struct Error {
    pub code: &'static str,
    pub message: String,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// An error that the account server or another device sent. The text of the other side does not go into a log.
    pub fn remote(code: &str) -> Self {
        Self::new(keep(code), "the other side reported this error")
    }

    pub fn not_found(what: &str) -> Self {
        Self::new("notFound", format!("{what} does not exist"))
    }
}

/// Turns a received code into a fixed text. A wrong or endless list of codes must not fill the memory.
fn keep(code: &str) -> &'static str {
    static CODES: Mutex<BTreeSet<&'static str>> = Mutex::new(BTreeSet::new());
    let mut codes = CODES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(known) = codes.get(code) {
        return known;
    }
    if code.len() > 40 || !code.bytes().all(|byte| byte.is_ascii_alphanumeric()) || codes.len() >= 200 {
        return "unknown";
    }
    let known: &'static str = Box::leak(code.into());
    codes.insert(known);
    known
}

macro_rules! convert {
    ($($source:ty => $code:literal),* $(,)?) => {
        $(impl From<$source> for Error {
            fn from(error: $source) -> Self {
                Self::new($code, error.to_string())
            }
        })*
    };
}

convert! {
    rusqlite::Error => "storage",
    std::io::Error => "storage",
    serde_json::Error => "badRequest",
}

impl From<reqwest::Error> for Error {
    fn from(error: reqwest::Error) -> Self {
        // The address can contain a search text or a password.
        Self::new("network", error.without_url().to_string())
    }
}
