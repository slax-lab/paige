use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::ai::Prompt;
use crate::app::{reply, unknown};
use crate::{App, Error, Result, Store};

/// The same shape as `AccountState` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AccountState {
    #[default]
    SignedOut,
    SignedIn {
        account_id: String,
        email: String,
        device_id: String,
        approved: bool,
        trial_left: u32,
        first_run: bool,
        offline: bool,
    },
}

pub async fn call(app: &App, action: &str, _args: Value) -> Result<Value> {
    match action {
        "state" => reply(app.account()),
        _ => Err(unknown(action)),
    }
}

/// Asks with the trial quota of the account. The same contract as `ai::answer_locally`.
#[allow(dead_code)] // The AI module removes this line.
pub async fn ask_trial(_app: &App, _prompt: Prompt, _text: mpsc::Sender<String>) -> Result<String> {
    Err(Error::new("noTrial", "the trial does not exist yet"))
}

/// Opens the data of an account without the account server. Only `paige-dev signed-in` and tests use this.
pub fn open_for_test(app: &App) -> Result<()> {
    let directory = app.config().data.join("accounts").join("test");
    std::fs::create_dir_all(&directory)?;
    app.set_store(Some(Arc::new(Store::open(&directory.join("paige.db"), "test")?)));
    app.set_account(AccountState::SignedIn {
        account_id: "test".into(),
        email: "test@example.com".into(),
        device_id: "test".into(),
        approved: true,
        trial_left: 0,
        first_run: false,
        offline: false,
    });
    Ok(())
}
