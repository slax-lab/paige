use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::app::{args, reply, unknown};
use crate::{App, Result};

mod claude;
mod codex;
mod http;
mod program;
mod source;
#[cfg(test)]
mod source_tests;

pub use source::{answer_locally, selected};

/// What the AI module keeps in memory for one app.
#[derive(Default)]
pub struct State {
    login_path: program::LoginPath,
}

/// A complete request to a model. A phone sends it to a computer or to the trial service.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Prompt {
    pub system: String,
    pub user: String,
}

#[derive(Deserialize)]
struct Select {
    source: Option<source::AiSource>,
    key: Option<String>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "sources" => reply(source::sources(app).await?),
        "select" => {
            let Select { source, key } = args(value)?;
            reply(source::select(app, source, key).await?)
        }
        "test" => {
            let prompt = Prompt {
                system: "Answer with the word OK and nothing else.".into(),
                user: "Hello".into(),
            };
            let (text, mut pieces) = mpsc::channel(16);
            let (name, ()) = tokio::join!(answer_locally(app, prompt, text), async {
                while pieces.recv().await.is_some() {}
            });
            reply(serde_json::json!({ "name": name? }))
        }
        _ => Err(unknown(action)),
    }
}
