//! The AI source of this device, and one answer from it. A phone can have an API, but no program.

use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use super::{Prompt, agy, claude, codex, http, models, program, shared};
use crate::{App, Error, Result};

/// The longest time for one answer.
const LIMIT: Duration = Duration::from_secs(5 * 60);
/// The longest time for the list of the models of a service.
const LIST_LIMIT: Duration = Duration::from_secs(20);
/// The longest answer in bytes.
const MAX_ANSWER: usize = 200_000;
/// The choice stays on this device, because the programs and the keys are here.
pub(super) const SELECTED: &str = "ai.source";
/// The last choice of each program and each service, so that a change to another source and back keeps the model and the
/// address.
const RECENT: &str = "ai.recent";
/// On a phone: `true` if the user chose its own API in the menu, also for the time when a computer is online.
pub(super) const PHONE_FIRST: &str = "ai.phoneFirst";
/// The key names of the services in `RECENT` that came from another device, and that the user did not choose here.
pub(super) const RECEIVED: &str = "ai.received";
/// The levels that the user can choose, from the shortest thinking to the longest. The programs also have levels that
/// start other agents. They make no sense for one answer.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_API: &str = "Claude API";
/// The names of the keys in the key store.
const ANTHROPIC_KEY: &str = "ai.anthropic";
const OPENAI_KEY: &str = "ai.openai.";

/// The model of a program and how long it thinks. Without a value, the program decides.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl Choice {
    /// The values become arguments of a program, so a model name cannot look like an option.
    fn check(&self) -> Result<()> {
        let good = |model: &String| {
            model.len() <= 200
                && model.starts_with(|first: char| first.is_ascii_alphanumeric())
                && model
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-._:/@[]".contains(c))
        };
        if !self.model.as_ref().is_none_or(good) {
            return Err(Error::new("badModel", "the model name is not usable"));
        }
        if !self.effort.as_deref().is_none_or(|effort| EFFORTS.contains(&effort)) {
            return Err(Error::new("badEffort", "the level is not known"));
        }
        Ok(())
    }
}

/// The same shape as `AiSource` in src/commands.ts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AiSource {
    Claude(Choice),
    Codex(Choice),
    Agy(Choice),
    Anthropic { model: String },
    Openai { base_url: String, model: String },
}

impl AiSource {
    /// The name that the user sees. It tells where the question goes.
    pub fn name(&self) -> String {
        match self {
            Self::Claude(_) => "Claude".into(),
            Self::Codex(_) => "ChatGPT".into(),
            Self::Agy(_) => "Antigravity".into(),
            Self::Anthropic { .. } => CLAUDE_API.into(),
            Self::Openai { base_url, .. } => host(base_url).unwrap_or_else(|| "API".into()),
        }
    }

    /// The name in the log. It has no address and no model name, because the user types them.
    fn kind(&self) -> &'static str {
        match self {
            Self::Claude(_) => "claude",
            Self::Codex(_) => "codex",
            Self::Agy(_) => "agy",
            Self::Anthropic { .. } => "anthropic",
            Self::Openai { .. } => "openai",
        }
    }

    /// The name of the key in the key store. A key belongs to one server, so a new address cannot get an old key.
    pub fn key_name(&self) -> Option<String> {
        match self {
            Self::Claude(_) | Self::Codex(_) | Self::Agy(_) => None,
            Self::Anthropic { .. } => Some(ANTHROPIC_KEY.into()),
            Self::Openai { base_url, .. } => {
                let origin = Url::parse(base_url).ok()?.origin().ascii_serialization();
                Some(format!("{OPENAI_KEY}{origin}"))
            }
        }
    }

    fn is_program(&self) -> bool {
        matches!(self, Self::Claude(_) | Self::Codex(_) | Self::Agy(_))
    }

    /// `true` for two choices of one program or of one server. Only the last one stays.
    pub fn is_same(&self, other: &Self) -> bool {
        self.kind() == other.kind() && self.key_name() == other.key_name()
    }

    /// A server in the local network often needs no key.
    pub fn needs_key(&self) -> bool {
        match self {
            Self::Claude(_) | Self::Codex(_) | Self::Agy(_) => false,
            Self::Anthropic { .. } => true,
            Self::Openai { base_url, .. } => !Url::parse(base_url).is_ok_and(|url| is_local(&url)),
        }
    }

    /// Another device cannot reach a server that listens only on this one.
    pub fn can_share(&self) -> bool {
        match self {
            Self::Claude(_) | Self::Codex(_) | Self::Agy(_) => false,
            Self::Anthropic { .. } => true,
            Self::Openai { base_url, .. } => !Url::parse(base_url).is_ok_and(|url| is_this_device(&url)),
        }
    }

    pub fn check(&self) -> Result<()> {
        let model = match self {
            Self::Claude(choice) | Self::Codex(choice) | Self::Agy(choice) => return choice.check(),
            Self::Anthropic { model } => model,
            Self::Openai { base_url, model } => {
                check_address(base_url)?;
                model
            }
        };
        if model.trim().is_empty() || model.len() > 200 {
            return Err(Error::new("badModel", "the model name is empty or too long"));
        }
        Ok(())
    }
}

fn host(address: &str) -> Option<String> {
    Url::parse(address).ok()?.host_str().map(Into::into)
}

fn is_this_device(url: &Url) -> bool {
    match url.host_str().unwrap_or_default().trim_matches(['[', ']']) {
        "localhost" => true,
        name => name.parse().is_ok_and(|ip: std::net::IpAddr| ip.is_loopback()),
    }
}

fn is_local(url: &Url) -> bool {
    match url.host_str().unwrap_or_default().trim_matches(['[', ']']) {
        "localhost" => true,
        name if name.ends_with(".local") => true,
        name => match name.parse() {
            Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
            Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
            Err(_) => false,
        },
    }
}

/// Only an address on this computer or in the local network can use plain HTTP.
fn check_address(address: &str) -> Result<()> {
    let bad = || Error::new("badAddress", "the address of the API is not usable");
    let url = Url::parse(address).map_err(|_| bad())?;
    let good = url.scheme() == "https" || (url.scheme() == "http" && is_local(&url));
    (good && url.username().is_empty() && url.password().is_none())
        .then_some(())
        .ok_or_else(bad)
}

/// The source of this device. On a phone, it answers only when no computer does, or with `phone_first`.
pub fn selected(app: &App) -> Result<Option<AiSource>> {
    let store = app.store()?;
    let selected: Option<AiSource> = store.local(SELECTED)?.flatten();
    if selected.is_some() || app.config().computer {
        return Ok(selected);
    }
    // An older app had to forget the choice so that the computer answered. The saved services stayed.
    // A service from another device does not count: only the user decides where the questions of this device go.
    let recent: Vec<AiSource> = store.local(RECENT)?.unwrap_or_default();
    let received: Vec<String> = store.local(RECEIVED)?.unwrap_or_default();
    let is_received = |source: &AiSource| source.key_name().is_some_and(|name| received.contains(&name));
    Ok(recent.into_iter().rfind(|source| !is_received(source)))
}

/// `true` if this phone answers with its own API, also while a computer is online.
pub fn phone_first(app: &App) -> Result<bool> {
    let chosen = !app.config().computer && app.store()?.local(PHONE_FIRST)?.unwrap_or(false);
    Ok(chosen && selected(app)?.is_some())
}

fn check_phone(app: &App) -> Result<()> {
    if app.config().computer {
        return Err(Error::new("badRequest", "a computer always uses its own source first"));
    }
    Ok(())
}

/// The computer answers this phone first again. The source stays for the time without a computer.
pub async fn computer_first(app: &App) -> Result<()> {
    check_phone(app)?;
    let _one = app.ai().sources.lock().await;
    app.store()?.set_local(PHONE_FIRST, &false)?;
    app.ai().running.wake.notify_one();
    app.emit("ai.selected", ());
    Ok(())
}

/// The last choices, with the source that is selected now.
pub fn recent(app: &App) -> Result<Vec<AiSource>> {
    let mut recent: Vec<AiSource> = app.store()?.local(RECENT)?.unwrap_or_default();
    // An older app saved only the selected source.
    if let Some(selected) = selected(app)?
        && !recent.iter().any(|source| source.is_same(&selected))
    {
        recent.push(selected);
    }
    Ok(recent)
}

/// Saves the last choices and the selected source.
pub fn write(app: &App, recent: &[AiSource], selected: &Option<AiSource>) -> Result<()> {
    app.store()?.set_local(RECENT, &recent)?;
    app.store()?.set_local(SELECTED, selected)?;
    announce(app);
    Ok(())
}

/// Starts the work that waits for a source, and tells the interface.
pub fn announce(app: &App) {
    app.ai().running.wake.notify_one();
    app.translation().wake.notify_one();
    app.plugins().wake.notify_one();
    app.emit("ai.selected", ());
}

/// With `share` or a new key, the other devices of the user get the service, its model and its key.
pub async fn select(app: &App, source: Option<AiSource>, key: Option<String>, share: bool) -> Result<()> {
    choose(app, source, key, share, false).await
}

/// The same as `select`. With `first`, this phone then answers before a computer. Without it, the order stays.
pub async fn choose(app: &App, source: Option<AiSource>, key: Option<String>, share: bool, first: bool) -> Result<()> {
    if first {
        check_phone(app)?;
    }
    let _one = app.ai().sources.lock().await;
    let key = key.as_deref().map(str::trim).filter(|key| !key.is_empty());
    if let Some(source) = &source {
        if source.is_program() && !app.config().computer {
            return Err(Error::new("notComputer", "only a computer can run a program"));
        }
        source.check()?;
        if let (Some(name), Some(key)) = (source.key_name(), key) {
            shared::replace_key(app, &name, key).await?;
        }
    }
    let mut recent = recent(app)?;
    if let Some(source) = &source {
        recent.retain(|old| !old.is_same(source));
        recent.push(source.clone());
        let mut received: Vec<String> = app.store()?.local(RECEIVED)?.unwrap_or_default();
        received.retain(|name| source.key_name().as_ref() != Some(name));
        app.store()?.set_local(RECEIVED, &received)?;
        if share || key.is_some() {
            shared::publish(app, source).await?;
        }
        if first {
            app.store()?.set_local(PHONE_FIRST, &true)?;
        }
    } else if !app.config().computer {
        // A saved service would answer again. Its key stays in the list of the keys.
        recent.clear();
        app.store()?.set_local(PHONE_FIRST, &false)?;
    }
    write(app, &recent, &source)
}

/// What another device of the user can choose on this computer. It has no keys.
/// The same shape as `AiOffer` in src/commands.ts.
#[derive(Debug, Serialize, Deserialize)]
pub struct Offer {
    claude: bool,
    codex: bool,
    /// A computer with an older app does not have it.
    #[serde(default)]
    agy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected: Option<AiSource>,
    recent: Vec<AiSource>,
    models: models::Models,
}

pub async fn offer(app: &App) -> Result<Offer> {
    if !app.config().computer {
        return Err(Error::new("notComputer", "only a computer answers other devices"));
    }
    let (claude, codex, agy, models) = tokio::join!(
        program::find(app, "claude"),
        program::find(app, "codex"),
        program::find(app, "agy"),
        models::models(app),
    );
    Ok(Offer {
        claude: claude.is_some(),
        codex: codex.is_some(),
        agy: agy.is_some(),
        selected: selected(app)?,
        recent: recent(app)?,
        models,
    })
}

/// A choice from another device. It cannot send the text of a book to an address that the user did not save here.
pub async fn select_offered(app: &App, source: AiSource) -> Result<()> {
    if !app.config().computer {
        return Err(Error::new("notComputer", "no other device chooses for a phone"));
    }
    if !source.is_program() && !recent(app)?.contains(&source) {
        return Err(Error::new("notOffered", "this computer does not have the source"));
    }
    select(app, Some(source), None, false).await
}

/// The name of a saved key. The interface never gets the key itself.
#[derive(Serialize)]
struct Key {
    id: String,
    name: String,
}

async fn keys(app: &App) -> Result<Vec<Key>> {
    let names = app.secrets()?.names().await?.into_iter();
    Ok(names
        .filter_map(|id| {
            let name = match id.strip_prefix(OPENAI_KEY) {
                Some(origin) => host(origin)?,
                None if id == ANTHROPIC_KEY => CLAUDE_API.into(),
                None => return None,
            };
            Some(Key { id, name })
        })
        .collect())
}

/// Deletes a key on this device. If the devices share it, the others delete it too.
pub async fn delete_key(app: &App, id: &str) -> Result<()> {
    let _one = app.ai().sources.lock().await;
    // The key store also has other secrets of the library.
    if !keys(app).await?.iter().any(|key| key.id == id) {
        return Err(Error::not_found("the key"));
    }
    shared::delete_key(app, id).await?;
    // Without its key, a public service cannot answer. Without a source, questions go to another computer or wait.
    let is_lost = |source: &AiSource| source.needs_key() && source.key_name().as_deref() == Some(id);
    let was_selected = selected(app)?.as_ref().is_some_and(is_lost);
    let mut recent = recent(app)?;
    recent.retain(|source| !is_lost(source));
    app.store()?.set_local(RECENT, &recent)?;
    if was_selected {
        // Another saved service can follow, but the user did not choose that one.
        app.store()?.set_local(PHONE_FIRST, &false)?;
        app.store()?.set_local(SELECTED, &None::<AiSource>)?;
        app.emit("ai.selected", ());
    }
    shared::forget(app, id)
}

/// The names of the models that a service offers to this key. `key` is one that the user did not save yet.
pub async fn api_models(app: &App, source: &AiSource, key: Option<String>) -> Result<Vec<String>> {
    if let AiSource::Openai { base_url, .. } = source {
        check_address(base_url)?;
    }
    let name = source
        .key_name()
        .ok_or_else(|| Error::new("badRequest", "a program has no key"))?;
    let key = match key.map(|key| key.trim().to_string()).filter(|key| !key.is_empty()) {
        Some(key) => Some(key),
        None => app.secrets()?.get(&name).await?,
    };
    let list = async {
        match source {
            AiSource::Openai { base_url, .. } => http::openai_models(base_url, key.as_deref()).await,
            _ => {
                let key = key.ok_or_else(|| Error::new("noKey", "the API key is missing"))?;
                http::anthropic_models(app, &key).await
            }
        }
    };
    tokio::time::timeout(LIST_LIMIT, list)
        .await
        .map_err(|_| Error::new("timeout", "the list of models took too long"))?
}

/// The value of the command `ai.sources`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sources {
    computer: bool,
    claude: bool,
    codex: bool,
    agy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    selected: Option<AiSource>,
    phone_first: bool,
    recent: Vec<AiSource>,
    keys: Vec<Key>,
}

pub async fn sources(app: &App) -> Result<Sources> {
    let computer = app.config().computer;
    Ok(Sources {
        computer,
        claude: computer && program::find(app, "claude").await.is_some(),
        codex: computer && program::find(app, "codex").await.is_some(),
        agy: computer && program::find(app, "agy").await.is_some(),
        selected: selected(app)?,
        phone_first: phone_first(app)?,
        recent: recent(app)?,
        keys: keys(app).await?,
    })
}

/// Sends the text of one answer, and stops an answer that does not end.
pub struct Output {
    text: mpsc::Sender<String>,
    sent: usize,
}

impl Output {
    pub async fn push(&mut self, piece: &str) -> Result<()> {
        if piece.is_empty() {
            return Ok(());
        }
        self.sent += piece.len();
        if self.sent > MAX_ANSWER {
            return Err(Error::new("answerTooLong", "the answer is too long"));
        }
        self.text
            .send(piece.into())
            .await
            .map_err(|_| Error::new("stopped", "nobody waits for the answer"))
    }

    pub fn is_empty(&self) -> bool {
        self.sent == 0
    }
}

/// Answers with the AI source of this device. Sends each new piece of text to `text`.
/// Returns the name of the service, for example "Claude". The caller drops the future to stop.
pub async fn answer_locally(app: &App, prompt: Prompt, text: mpsc::Sender<String>) -> Result<String> {
    run(app, prompt, text, Effort::Normal).await
}

/// Returns the whole answer to a prompt of a translation or a plugin. The Claude subscription uses a smaller model for it,
/// because a book has many parts and a question must still have quota.
pub async fn answer_in_background(app: &App, prompt: Prompt) -> Result<String> {
    whole(app, prompt, Effort::Background).await
}

/// `true` if this computer uses DeepSeek, which can search the web.
pub fn can_search(app: &App) -> Result<bool> {
    Ok(app.config().computer && selected(app)?.as_ref().is_some_and(is_deepseek))
}

/// The DeepSeek service of this source. Other APIs do not have the web tools of DeepSeek.
fn is_deepseek(source: &AiSource) -> bool {
    let AiSource::Openai { base_url, .. } = source else {
        return false;
    };
    Url::parse(base_url).ok().is_some_and(|url| {
        url.origin().ascii_serialization() == http::DEEPSEEK
            || url.host_str().is_some_and(|host| host.ends_with(".deepseek.com"))
    })
}

/// Returns the whole answer to a prompt that needs the web. A small model does this work. Ask `can_search` first.
pub async fn search_locally(app: &App, prompt: Prompt) -> Result<String> {
    let source = selected(app)?.ok_or_else(|| Error::new("noSource", "this device has no AI source"))?;
    let AiSource::Openai { base_url, .. } = &source else {
        return Err(Error::new(
            "noSource",
            "this device has no AI source that can search the web",
        ));
    };
    if !is_deepseek(&source) {
        return Err(Error::new(
            "noSource",
            "this device has no AI source that can search the web",
        ));
    }
    app.log().info(&format!("answer with {}", source.kind()));
    let key = match source.key_name() {
        Some(name) => app.secrets()?.get(&name).await?,
        None => None,
    };
    let key = key.ok_or_else(|| Error::new("noKey", "the API key is missing"))?;
    let answer = async {
        let (send, mut pieces) = mpsc::channel(64);
        let (result, text) = tokio::join!(
            async {
                let mut output = Output { text: send, sent: 0 };
                let work = http::deepseek_search(app, base_url, &key, &prompt, &mut output).await;
                if work.is_ok() && output.is_empty() {
                    return Err(Error::new("emptyAnswer", "the answer has no text"));
                }
                work
            },
            async {
                let mut text = String::new();
                while let Some(piece) = pieces.recv().await {
                    text.push_str(&piece);
                }
                text
            }
        );
        result.map(|()| text)
    };
    tokio::time::timeout(LIMIT, answer)
        .await
        .map_err(|_| Error::new("timeout", "the answer took too long"))?
}

async fn whole(app: &App, prompt: Prompt, effort: Effort) -> Result<String> {
    let (send, mut pieces) = mpsc::channel(64);
    let (result, text) = tokio::join!(run(app, prompt, send, effort), async {
        let mut text = String::new();
        while let Some(piece) = pieces.recv().await {
            text.push_str(&piece);
        }
        text
    });
    result.map(|_| text)
}

#[derive(Clone, Copy, PartialEq)]
pub enum Effort {
    Normal,
    Background,
}

async fn run(app: &App, prompt: Prompt, text: mpsc::Sender<String>, effort: Effort) -> Result<String> {
    let source = selected(app)?.ok_or_else(|| Error::new("noSource", "this device has no AI source"))?;
    app.log().info(&format!("answer with {}", source.kind()));
    let key = match source.key_name() {
        Some(name) => app.secrets()?.get(&name).await?,
        None => None,
    };
    let mut output = Output { text, sent: 0 };
    let answer = async {
        match &source {
            AiSource::Claude(choice) => {
                let choice = models::complete(app, |models| &models.claude, choice);
                claude::answer(app, &prompt, &mut output, effort, &choice).await
            }
            // The choice is for questions. A long thinking for each part of a book would use up the quota.
            AiSource::Codex(choice) => {
                let choice = match effort {
                    Effort::Normal => models::complete(app, |models| &models.codex, choice),
                    Effort::Background => Choice::default(),
                };
                codex::answer(app, &prompt, &mut output, &choice).await
            }
            AiSource::Agy(choice) => {
                let choice = models::complete(app, |models| &models.agy, choice);
                agy::answer(app, &prompt, &mut output, effort, &choice).await
            }
            AiSource::Anthropic { model } => {
                let key = key.ok_or_else(|| Error::new("noKey", "the API key is missing"))?;
                http::anthropic(app, model, &key, &prompt, &mut output).await
            }
            // A server on this computer often needs no key.
            AiSource::Openai { base_url, model } => {
                http::openai(app, base_url, model, key.as_deref(), &prompt, &mut output).await
            }
        }
    };
    tokio::time::timeout(LIMIT, answer)
        .await
        .map_err(|_| Error::new("timeout", "the answer took too long"))??;
    if output.is_empty() {
        return Err(Error::new("emptyAnswer", "the answer has no text"));
    }
    Ok(source.name())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_only_for_the_local_network() {
        for good in [
            "https://api.example.com/v1",
            "http://localhost:11434/v1",
            "http://127.0.0.1:1/v1",
            "http://192.168.1.5/v1",
            "http://[::1]:8000/v1",
        ] {
            assert!(check_address(good).is_ok(), "{good}");
        }
        for bad in [
            "http://api.example.com/v1",
            "http://8.8.8.8/v1",
            "file:///etc/passwd",
            "https://user:pw@example.com",
            "x",
        ] {
            assert_eq!(check_address(bad).unwrap_err().code, "badAddress", "{bad}");
        }
    }

    #[test]
    fn a_key_belongs_to_one_server() {
        let source = |base_url: &str| AiSource::Openai {
            base_url: base_url.into(),
            model: "m".into(),
        };
        assert_eq!(
            source("https://a.example/v1").key_name(),
            source("https://a.example/v2/").key_name()
        );
        assert_ne!(
            source("https://a.example/v1").key_name(),
            source("https://b.example/v1").key_name()
        );
    }
}
