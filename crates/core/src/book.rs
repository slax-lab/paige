use serde_json::Value;

use crate::app::unknown;
use crate::{App, Error, Result};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}

pub async fn resource(_app: &App, _book_id: &str, _path: &str) -> Result<(String, Vec<u8>)> {
    Err(Error::new("notReady", "resources do not exist yet"))
}

/// What the library needs to know about a new file.
#[allow(dead_code)] // The first caller removes this line.
#[derive(Clone, Debug, Default)]
pub struct Metadata {
    pub title: String,
    pub author: String,
    pub language: String,
    pub description: Option<String>,
    /// A path for `resource`.
    pub cover: Option<String>,
}

/// Checks an EPUB file and reads its metadata.
#[allow(dead_code)] // The first caller removes this line.
pub fn inspect(_bytes: &[u8]) -> Result<Metadata> {
    Err(Error::new("notReady", "inspect does not exist yet"))
}

/// Returns the plain text of a unit. Places count in this text. See docs/spec.md section 3.
#[allow(dead_code)] // The first caller removes this line.
pub async fn text(_app: &App, _book_id: &str, _unit: &str) -> Result<String> {
    Err(Error::new("notReady", "text does not exist yet"))
}
