use serde_json::Value;

use crate::app::unknown;
use crate::{App, Error, Result};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}

pub async fn resource(_app: &App, _book_id: &str, _path: &str) -> Result<(String, Vec<u8>)> {
    Err(Error::new("notReady", "resources do not exist yet"))
}
