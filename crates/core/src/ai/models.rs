//! The models that the programs of this computer offer.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;

use super::source::{Choice, EFFORTS};
use super::{agy, claude, codex, newer, program};
use crate::{App, Result};

/// The longest time for one program to tell its models.
const LIMIT: Duration = Duration::from_secs(20);
/// After an update or a new sign-in, a program can have other models.
const KEEP: Duration = Duration::from_secs(10 * 60);

#[derive(Default)]
pub struct Cache {
    saved: Mutex<Saved>,
    public: newer::Cache,
}

#[derive(Default)]
struct Saved {
    /// Set when the program told its models or is not installed. `None` asks again on the next call.
    claude_at: Option<Instant>,
    codex_at: Option<Instant>,
    agy_at: Option<Instant>,
    models: Models,
}

/// The value of the command `ai.models`. A program that is not installed has no models.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Models {
    pub claude: Vec<Model>,
    pub codex: Vec<Model>,
    /// A computer with an older app does not have it.
    #[serde(default)]
    pub agy: Vec<Model>,
}

/// The same shape as `AiModel` in src/commands.ts.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    /// Not set if the program did not tell its models. The program then decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    /// The full name behind a short `id`. A user of an older program can have chosen this name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    full_name: Option<String>,
    pub name: String,
    pub is_default: bool,
    /// In the order of `EFFORTS`.
    pub efforts: Vec<String>,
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
            full_name: None,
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

    pub fn with_full_name(mut self, name: &Value) -> Self {
        self.full_name = name.as_str().map(Into::into);
        self
    }

    fn is(&self, name: &String) -> bool {
        self.id.as_ref() == Some(name) || self.full_name.as_ref() == Some(name)
    }
}

pub async fn models(app: &App) -> Models {
    if !app.config().computer {
        return Models::default();
    }
    // The lock also makes a second call wait for the first one.
    let mut cache = app.ai().models.saved.lock().await;
    let is_fresh = |at: Option<Instant>| at.is_some_and(|at| at.elapsed() < KEEP);
    let claude_fresh = is_fresh(cache.claude_at);
    let codex_fresh = is_fresh(cache.codex_at);
    let agy_fresh = is_fresh(cache.agy_at);
    if claude_fresh && codex_fresh && agy_fresh {
        return cache.models.clone();
    }
    let (claude, codex, agy) = tokio::join!(
        async {
            if claude_fresh {
                return None;
            }
            let path = program::find(app, "claude").await;
            Some(
                list(app, "Claude", path, async |program| {
                    // Without a list of the program, the request must not go out.
                    let own = claude::models(&program).await?;
                    Ok(newer::add(own, &newer::names(app, &app.ai().models.public).await))
                })
                .await,
            )
        },
        async {
            if codex_fresh {
                return None;
            }
            let path = program::find(app, "codex").await;
            Some(list(app, "ChatGPT", path, async |program| codex::models(&program).await).await)
        },
        async {
            if agy_fresh {
                return None;
            }
            let path = program::find(app, "agy").await;
            Some(list(app, "Antigravity", path, async |program| agy::models(&program).await).await)
        },
    );
    let without_list = |name: &str| {
        vec![Model {
            id: None,
            full_name: None,
            name: name.into(),
            is_default: true,
            efforts: Vec::new(),
            effort: None,
        }]
    };
    let now = Instant::now();
    if let Some(claude) = claude {
        cache.claude_at = claude.is_some().then_some(now);
        cache.models.claude = claude.unwrap_or_else(|| without_list("Claude"));
    }
    if let Some(codex) = codex {
        cache.codex_at = codex.is_some().then_some(now);
        cache.models.codex = codex.unwrap_or_else(|| without_list("ChatGPT"));
    }
    if let Some(agy) = agy {
        cache.agy_at = agy.is_some().then_some(now);
        cache.models.agy = agy.unwrap_or_else(|| without_list("Antigravity"));
    }
    cache.models.clone()
}

/// Adds the default model and level that the menus show, so that the program uses the same ones. Without a list, the
/// menus show no default, and the program decides.
pub fn complete(app: &App, program: impl Fn(&Models) -> &Vec<Model>, choice: &Choice) -> Choice {
    let mut choice = choice.clone();
    let Ok(cache) = app.ai().models.saved.try_lock() else {
        return choice;
    };
    let list = program(&cache.models);
    let model = list.iter().find(|model| match &choice.model {
        Some(name) => model.is(name),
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
