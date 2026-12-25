use serde_json::Value;

use crate::app::unknown;
use crate::{App, Error, Result};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}

pub async fn import(_app: &App, _file_name: &str, _bytes: Vec<u8>) -> Result<Value> {
    Err(Error::new("notReady", "import does not exist yet"))
}
