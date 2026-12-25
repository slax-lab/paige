mod import;

use serde_json::Value;

use crate::app::unknown;
use crate::{App, Result};

pub use import::{Book, BookRecord, book, file, import};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}
