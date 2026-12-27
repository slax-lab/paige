//! The models that the programs of this computer offer.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;

use super::source::{Choice, EFFORTS};
use super::{claude, codex, program};
use crate::{App, Result};

/// The longest time for one program to tell its models.
const LIMIT: Duration = Duration::from_secs(20);
/// After an update or a new sign-in, a program can have other models.
const KEEP: Duration = Duration::from_secs(10 * 60);

#[derive(Default)]
pub struct Cache(Mutex<Option<Saved>>);

struct Saved {
    at: Instant,
    /// `false` if a program did not tell its models. The next call asks again.
    complete: bool,
    models: Models,
}

/// The value of the command `ai.models`. A program that is not installed has no models.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Models {
    pub claude: Vec<Model>,
    pub codex: Vec<Model>,
}

/// The same shape as `AiModel` in src/commands.ts.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    /// Not set if the program did not tell its models. The program then decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    name: String,
    pub is_default: bool,
    /// In the order of `EFFORTS`.
    efforts: Vec<String>,
    /// The level without a choice. Not set for a model without levels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

impl Model {
    /// Returns `None` for an entry without a name for the program.
    pub fn new(id: &Value, name: &Value, is_default: bool, levels: &Value, effort: Option<&str>) -> Option<Self> {
        let id = id.as_str().filter(|id| !id.is_empty())?;
        let levels = levels.as_array().map_or(&[][..], Vec::as_slice);
        let efforts: Vec<String> = EFFORTS
            .into_iter()
            .filter(|known| levels.iter().any(|level| level == known))
            .map(Into::into)
            .collect();
        Some(Self {
            id: Some(id.into()),
            name: name.as_str().unwrap_or(id).into(),
            is_default,
            effort: efforts
                .iter()
                .find(|level| Some(level.as_str()) == effort)
                .or(efforts.first())
                .cloned(),
            efforts,
        })
    }
}

pub async fn models(app: &App) -> Models {
    if !app.config().computer {
        return Models::default();
    }
    // The lock also makes a second call wait for the first one.
    let mut cache = app.ai().models.0.lock().await;
    if let Some(saved) = cache
        .as_ref()
        .filter(|saved| saved.complete && saved.at.elapsed() < KEEP)
    {
        return saved.models.clone();
    }
    let (claude, codex) = tokio::join!(program::find(app, "claude"), program::find(app, "codex"));
    let (claude, codex) = tokio::join!(
        list(app, "Claude", claude, async |program| claude::models(&program).await),
        list(app, "ChatGPT", codex, async |program| codex::models(&program).await),
    );
    let complete = claude.is_some() && codex.is_some();
    let without_list = |name: &str| {
        vec![Model {
            id: None,
            name: name.into(),
            is_default: true,
            efforts: Vec::new(),
            effort: None,
        }]
    };
    let models = Models {
        claude: claude.unwrap_or_else(|| without_list("Claude")),
        codex: codex.unwrap_or_else(|| without_list("ChatGPT")),
    };
    *cache = Some(Saved {
        at: Instant::now(),
        complete,
        models: models.clone(),
    });
    models
}

/// Adds the default model and level that the menus show, so that the program uses the same ones. Without a list, the
/// menus show no default, and the program decides.
pub fn complete(app: &App, program: impl Fn(&Models) -> &Vec<Model>, choice: &Choice) -> Choice {
    let mut choice = choice.clone();
    let Ok(cache) = app.ai().models.0.try_lock() else {
        return choice;
    };
    let list = cache.as_ref().map_or(&[][..], |saved| program(&saved.models));
    let model = list.iter().find(|model| match &choice.model {
        Some(id) => model.id.as_ref() == Some(id),
        None => model.is_default,
    });
    if let Some(model) = model {
        choice.model = choice.model.or(model.id.clone());
        choice.effort = choice.effort.or(model.effort.clone());
    }
    choice
}

/// Returns `None` if the program is there but did not tell its models.
async fn list(
    app: &App,
    name: &str,
    program: Option<PathBuf>,
    ask: impl AsyncFnOnce(PathBuf) -> Result<Vec<Model>>,
) -> Option<Vec<Model>> {
    let Some(program) = program else {
        return Some(Vec::new());
    };
    match tokio::time::timeout(LIMIT, ask(program)).await {
        Ok(Ok(models)) if !models.is_empty() => return Some(models),
        Ok(Err(error)) => app.log().failure(&format!("models of {name}"), &error),
        _ => app.log().info(&format!("{name} did not tell its models")),
    }
    None
}
