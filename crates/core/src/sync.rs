use serde_json::Value;
use tokio::sync::mpsc;

use crate::ai::Prompt;
use crate::app::unknown;
use crate::{App, Error, Result};

pub async fn call(_app: &App, action: &str, _args: Value) -> Result<Value> {
    Err(unknown(action))
}

/// The name of an approved computer that is online and has an AI source.
#[allow(dead_code)] // The first caller removes this line.
pub async fn computer_online(_app: &App) -> Option<String> {
    None
}

/// Asks an approved computer. It runs `ai::answer_locally` there. The same contract as `ai::answer_locally`.
#[allow(dead_code)] // The first caller removes this line.
pub async fn ask_computer(_app: &App, _prompt: Prompt, _text: mpsc::Sender<String>) -> Result<String> {
    Err(Error::new("noComputer", "no computer is online"))
}
