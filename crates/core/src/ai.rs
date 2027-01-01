use std::sync::MutexGuard;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::app::{args, reply, unknown};
use crate::{App, Place, Result, sync};

mod agy;
mod claude;
mod codex;
mod daily;
#[cfg(test)]
mod daily_tests;
mod http;
mod kept;
mod lookup;
#[cfg(test)]
mod lookup_tests;
mod models;
mod newer;
mod program;
mod prompt;
#[cfg(test)]
mod question_tests;
mod questions;
pub mod shared;
mod source;
#[cfg(test)]
mod source_tests;
mod voice;
#[cfg(test)]
mod voice_tests;

pub use kept::Work;
pub use questions::{KIND as QUESTION, after_merge, recover, watch};
pub use source::{AiSource, Offer, answer_in_background, can_search, offer, search_locally, select_offered};

/// What the AI module keeps in memory for one app.
#[derive(Default)]
pub struct State {
    login_path: program::LoginPath,
    running: questions::Running,
    kept: kept::Answers,
    voice: voice::stream::Recorder,
    models: models::Cache,
    /// Changes of the sources and their keys run one after the other.
    sources: tokio::sync::Mutex<()>,
}

impl State {
    /// Looks at the queue of questions now.
    pub fn look_at_queue(&self) {
        self.running.wake.notify_one();
    }

    /// Stops all work. The next start of the app ends the questions.
    pub fn stop_all(&self) {
        self.running.stop_all();
        self.kept.stop_all();
        self.voice.cancel(None);
    }

    /// Other modules hold this while they change or delete `qa` records. See `Running::change`.
    pub fn change_questions(&self) -> MutexGuard<'_, ()> {
        self.running.change()
    }
}

/// `true` if this device has an AI source. The sync module tells it to the other devices.
pub fn has_source(app: &App) -> bool {
    source::selected(app).is_ok_and(|source| source.is_some())
}

/// A complete request to a model. A phone sends it to a computer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Prompt {
    pub system: String,
    pub user: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Select {
    source: Option<source::AiSource>,
    key: Option<String>,
    #[serde(default)]
    share: bool,
    #[serde(default)]
    phone_first: bool,
}

#[derive(Deserialize)]
struct ApiModels {
    source: source::AiSource,
    key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Route {
    /// For the work on a whole book. Only a computer does it.
    whole_book: bool,
}

#[derive(Deserialize)]
struct Remote {
    source: AiSource,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    /// Empty for a conversation that is not about one book.
    #[serde(default)]
    book_id: String,
    place: Option<Place>,
    here: Option<prompt::Point>,
    topic_id: Option<String>,
    quote_id: Option<String>,
    highlight_id: Option<String>,
    #[serde(default)]
    reaction: bool,
    question: String,
}

#[derive(Deserialize)]
struct StartDaily {
    date: String,
    language: String,
}

#[derive(Deserialize)]
struct SetDaily {
    on: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteQuestion {
    id: String,
    #[serde(default)]
    with_replies: bool,
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    book_id: Option<String>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "voice" => reply(voice::settings(app).await?),
        "setVoice" => reply(voice::change(app, args(value)?).await?),
        "voiceToken" => reply(voice::token(app, args(value)?).await?),
        "startVoice" => reply(voice::stream::start(app, args(value)?).await?),
        "voiceChunk" => reply(app.ai().voice.chunk(args(value)?).await?),
        "cancelVoice" => {
            app.ai().voice.cancel(Some(&args::<Id>(value)?.id));
            reply(())
        }
        "sources" => reply(source::sources(app).await?),
        "select" => {
            let Select {
                source,
                key,
                share,
                phone_first,
            } = args(value)?;
            reply(source::choose(app, source, key, share, phone_first).await?)
        }
        "computerFirst" => reply(source::computer_first(app).await?),
        "models" => reply(models::models(app).await),
        "apiModels" => {
            let ApiModels { source, key } = args(value)?;
            reply(source::api_models(app, &source, key).await?)
        }
        "remote" => reply(sync::remote_offer(app).await),
        "selectRemote" => reply(sync::select_remote(app, args::<Remote>(value)?.source).await?),
        "deleteKey" => reply(source::delete_key(app, &args::<Id>(value)?.id).await?),
        "test" => {
            let prompt = Prompt {
                system: "Answer with the word OK and nothing else.".into(),
                user: "Hello".into(),
            };
            let (text, mut pieces) = mpsc::channel(16);
            let (name, ()) = tokio::join!(source::answer_locally(app, prompt, text), async {
                while pieces.recv().await.is_some() {}
            });
            reply(serde_json::json!({ "name": name? }))
        }
        "route" => reply(questions::route(app, args::<Route>(value)?.whole_book).await?),
        "ask" => reply(questions::ask(app, args(value)?)?),
        "stop" => reply(questions::stop(app, &args::<Id>(value)?.id)?),
        "retry" => reply(questions::retry(app, &args::<Id>(value)?.id)?),
        "questions" => reply(questions::list(app, args::<List>(value)?.book_id.as_deref())?),
        "deleteQuestion" => {
            let DeleteQuestion { id, with_replies } = args(value)?;
            reply(questions::delete(app, &id, with_replies)?)
        }
        "daily" => reply(daily::state(app)?),
        "startDaily" => {
            let StartDaily { date, language } = args(value)?;
            reply(daily::start(app, &date, &language).await?)
        }
        "setDaily" => reply(daily::set(app, args::<SetDaily>(value)?.on)?),
        "seeDaily" => reply(daily::see(app, args::<Id>(value)?.id)?),
        _ => Err(unknown(action)),
    }
}
