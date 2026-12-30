//! Saved speech credentials stay in the core. Only single-use tokens go to the web view.
use super::http::{client, header};
use super::shared;
use crate::{App, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

mod protocol;
pub(super) mod stream;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Provider {
    #[default]
    ElevenLabs,
    Soniox,
    Doubao,
    Aliyun,
    Tencent,
    Iflytek,
}

impl Provider {
    fn secret(self) -> &'static str {
        match self {
            Self::ElevenLabs => "voice.elevenlabs",
            Self::Soniox => "voice.soniox",
            Self::Doubao => "voice.doubao",
            Self::Aliyun => "voice.aliyun",
            Self::Tencent => "voice.tencent",
            Self::Iflytek => "voice.iflytek",
        }
    }
}

/// `true` for the name of a speech key in the key store.
pub(super) fn is_key(id: &str) -> bool {
    provider_of(id).is_some()
}

fn provider_of(id: &str) -> Option<Provider> {
    serde_json::from_value(json!(id.strip_prefix("voice.")?)).ok()
}

#[derive(Default, Deserialize, Serialize, PartialEq)]
struct Settings {
    enabled: bool,
    provider: Provider,
}

impl Settings {
    async fn status(&self, app: &App) -> Result<Value> {
        let id = self.provider.secret();
        let saved = app.secrets()?.names().await?.iter().any(|name| name == id);
        let shared = saved && shared::is_shared(&*app.store()?, id)?;
        let chosen = chosen(app)?.is_some();
        Ok(
            json!({"enabled": self.enabled, "provider": self.provider, "hasKey": saved, "shared": shared, "chosen": chosen}),
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
    #[serde(flatten)]
    settings: Settings,
    key: Option<String>,
    app_id: Option<String>,
    access_id: Option<String>,
    #[serde(default)]
    delete_key: bool,
    /// Shares a key that an older app saved only here. A new key is always shared.
    #[serde(default)]
    share: bool,
}

#[derive(Deserialize)]
pub(super) struct Request {
    pub(super) provider: Provider,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Login {
    pub(super) app: String,
    pub(super) access: String,
    pub(super) secret: String,
}

fn credential(change: &Change) -> Result<Option<String>> {
    let invalid = || Error::new("badKey", "invalid speech credentials");
    let ids = change.app_id.is_some() || change.access_id.is_some();
    let Some(key) = &change.key else {
        return if ids { Err(invalid()) } else { Ok(None) };
    };
    let key = key.trim();
    if change.delete_key || key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid());
    }
    let provider = change.settings.provider;
    if !matches!(provider, Provider::Tencent | Provider::Iflytek) {
        return if ids { Err(invalid()) } else { Ok(Some(key.into())) };
    }
    let validate = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|s| {
                (1..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
            .map(str::to_owned)
            .ok_or_else(invalid)
    };
    let app = validate(&change.app_id)?;
    if provider == Provider::Tencent && !app.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    let login = Login {
        app,
        access: validate(&change.access_id)?,
        secret: key.into(),
    };
    Ok(Some(serde_json::to_string(&login).map_err(|_| invalid())?))
}

/// The choice on this device. `None` before the first one.
fn chosen(app: &App) -> Result<Option<Settings>> {
    Ok(app.store()?.local("voice")?.flatten())
}

/// Before the first choice, a device shows the service whose key came from another device. It stays off.
fn load(app: &App) -> Result<Settings> {
    if let Some(chosen) = chosen(app)? {
        return Ok(chosen);
    }
    let newest = shared::newest_voice(&*app.store()?)?;
    Ok(Settings {
        enabled: false,
        provider: newest.and_then(|id| provider_of(&id)).unwrap_or_default(),
    })
}

pub(super) async fn settings(app: &App) -> Result<Value> {
    let _one = app.ai().sources.lock().await;
    load(app)?.status(app).await
}

pub(super) async fn change(app: &App, change: Change) -> Result<Value> {
    let key = credential(&change)?;
    let _one = app.ai().sources.lock().await;
    let previous = chosen(app)?;
    let next = change.settings;
    let is_new = previous.as_ref() != Some(&next);
    let store = app.store()?;
    // A database error must not replace or delete the old key.
    if is_new {
        store.set_local("voice", &next)?;
    }
    let id = next.provider.secret();
    let work = async {
        if let Some(key) = key {
            shared::replace_key(app, id, &key).await?;
            shared::publish_voice(app, id).await?;
        } else if change.delete_key {
            shared::delete_key(app, id).await?;
            shared::forget(app, id)?;
        } else if change.share {
            shared::publish_voice(app, id).await?;
        }
        next.status(app).await
    };
    let state = match work.await {
        Ok(state) => state,
        Err(error) => {
            if is_new {
                store.set_local("voice", &previous)?;
            }
            return Err(error);
        }
    };
    app.ai().voice.cancel(None);
    Ok(state)
}

pub(super) async fn saved_key(app: &App, provider: Provider) -> Result<String> {
    let _one = app.ai().sources.lock().await;
    let current = load(app)?;
    if !current.enabled || current.provider != provider {
        return Err(Error::new("disabled", "speech recognition is off for this provider"));
    }
    app.secrets()?
        .get(provider.secret())
        .await?
        .ok_or_else(|| Error::new("badKey", "missing speech key"))
}

pub(super) async fn token(app: &App, Request { provider }: Request) -> Result<String> {
    let url = match provider {
        Provider::ElevenLabs => "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe",
        Provider::Soniox => "https://api.soniox.com/v1/auth/temporary-api-key",
        _ => return Err(Error::new("badRequest", "this provider has no speech token")),
    };
    let key = saved_key(app, provider).await?;
    exchange(provider, &key, url).await
}

pub(super) async fn exchange(provider: Provider, key: &str, url: &str) -> Result<String> {
    let request = client()?.post(url).timeout(Duration::from_secs(10));
    let (request, field) = match provider {
        Provider::ElevenLabs => (
            request
                .header("xi-api-key", header(key)?)
                .query(&[("max_session_duration_seconds", 150)]),
            "token",
        ),
        Provider::Soniox => (
            request
                .header("Authorization", header(&format!("Bearer {key}"))?)
                .json(&json!({"usage_type":"transcribe_websocket", "expires_in_seconds":60,
                "single_use":true, "max_session_duration_seconds":150})),
            "api_key",
        ),
        _ => return Err(Error::new("badRequest", "this provider has no speech token")),
    };
    let failed = || Error::new("voiceFailed", "cannot get a speech token");
    let mut response = request.send().await.map_err(|_| failed())?;
    match response.status().as_u16() {
        200..=299 => {}
        401 | 403 => return Err(Error::new("badKey", "speech key rejected")),
        _ => return Err(failed()),
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
        if body.len() + chunk.len() > 16 * 1024 {
            return Err(failed());
        }
        body.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&body).map_err(|_| failed())?;
    data[field]
        .as_str()
        .filter(|s| !s.is_empty() && *s != key)
        .map(str::to_owned)
        .ok_or_else(failed)
}
