use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::app::unknown;
use crate::{App, Error, Result};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}

/// A complete request to a model. A phone sends it to a computer or to the trial service.
#[allow(dead_code)] // The first caller removes this line.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Prompt {
    pub system: String,
    pub user: String,
}

/// Answers with the AI source of this computer. Sends each new piece of text to `text`.
/// Returns the name of the service, for example "Claude". The caller drops the future to stop.
#[allow(dead_code)] // The first caller removes this line.
pub async fn answer_locally(_app: &App, _prompt: Prompt, _text: mpsc::Sender<String>) -> Result<String> {
    Err(Error::new("noSource", "this device has no AI source"))
}
