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

    pub fn not_found(what: &str) -> Self {
        Self::new("notFound", format!("{what} does not exist"))
    }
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
