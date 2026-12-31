//! One answer from an API. Both APIs send the text as server-sent events.

use reqwest::{RequestBuilder, Response, StatusCode, redirect};
use serde_json::{Value, json};

use super::Prompt;
use super::source::Output;
use crate::{App, Error, Result};

const ANTHROPIC: &str = "https://api.anthropic.com";
const ANTHROPIC_VERSION: &str = "2026-10-21";
pub(super) const DEEPSEEK: &str = "https://api.deepseek.com";
/// The small model of DeepSeek for a web search.
const DEEPSEEK_SEARCH_MODEL: &str = "deepseek-flash";
/// The model also thinks with these tokens.
const MAX_TOKENS: u32 = 16_000;
/// The longest event in bytes.
const MAX_EVENT: usize = 1024 * 1024;

pub async fn anthropic(app: &App, model: &str, key: &str, prompt: &Prompt, output: &mut Output) -> Result<()> {
    let stand_ins = app.stand_ins();
    let server = stand_ins.anthropic.as_deref().unwrap_or(ANTHROPIC);
    let request = client()?
        .post(format!("{server}/v1/messages"))
        .header("x-api-key", header(key)?)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .json(&json!({
            "model": model,
            "max_tokens": MAX_TOKENS,
            "stream": true,
            "system": prompt.system,
            "messages": [{ "role": "user", "content": prompt.user }],
        }));
    let mut events = Events::open(request).await?;
    while let Some(event) = events.next().await? {
        match event["type"].as_str() {
            Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                output.push(event["delta"]["text"].as_str().unwrap_or_default()).await?;
            }
            Some("message_delta") if event["delta"]["stop_reason"] == "refusal" => return Err(refused()),
            Some("message_stop") => return Ok(()),
            Some("error") => return Err(failure(None, &event["error"])),
            _ => {}
        }
    }
    Err(cut_off())
}

pub async fn openai(
    _app: &App,
    base_url: &str,
    model: &str,
    key: Option<&str>,
    prompt: &Prompt,
    output: &mut Output,
) -> Result<()> {
    let mut request = client()?
        .post(format!("{}/chat/completions", base_url.trim_end_matches('/')))
        .json(&json!({
            "model": model,
            "stream": true,
            "messages": [
                { "role": "system", "content": prompt.system },
                { "role": "user", "content": prompt.user },
            ],
        }));
    if let Some(key) = key {
        request = request.header("authorization", header(&format!("Bearer {key}"))?);
    }
    let mut events = Events::open(request).await?;
    let mut finished = false;
    while let Some(event) = events.next().await? {
        if event.get("error").is_some_and(|error| !error.is_null()) {
            return Err(failure(None, &event["error"]));
        }
        let choice = &event["choices"][0];
        output
            .push(choice["delta"]["content"].as_str().unwrap_or_default())
            .await?;
        match choice["finish_reason"].as_str() {
            Some("content_filter") => return Err(refused()),
            Some(_) => finished = true,
            None => {}
        }
    }
    // Some servers do not send the last line `[DONE]`.
    if finished || events.done {
        Ok(())
    } else {
        Err(cut_off())
    }
}

/// Searches the web with the server tools of DeepSeek. The model searches and opens pages on its own.
pub async fn deepseek_search(app: &App, base_url: &str, key: &str, prompt: &Prompt, output: &mut Output) -> Result<()> {
    let server = app
        .stand_ins()
        .deepseek
        .clone()
        .unwrap_or_else(|| base_url.trim_end_matches('/').to_string());
    let request = client()?
        .post(format!("{server}/chat/completions"))
        .header("authorization", header(&format!("Bearer {key}"))?)
        .json(&json!({
            "model": DEEPSEEK_SEARCH_MODEL,
            "stream": true,
            "thinking": { "type": "enabled" },
            "tools": [
                { "type": "deepseek_web_search" },
                { "type": "deepseek_read_url" },
            ],
            "messages": [
                { "role": "system", "content": prompt.system },
                { "role": "user", "content": prompt.user },
            ],
        }));
    let mut events = Events::open(request).await?;
    let mut finished = false;
    while let Some(event) = events.next().await? {
        if event.get("error").is_some_and(|error| !error.is_null()) {
            return Err(failure(None, &event["error"]));
        }
        let choice = &event["choices"][0];
        output
            .push(choice["delta"]["content"].as_str().unwrap_or_default())
            .await?;
        match choice["finish_reason"].as_str() {
            Some("content_filter") => return Err(refused()),
            Some(_) => finished = true,
            None => {}
        }
    }
    if finished || events.done {
        Ok(())
    } else {
        Err(cut_off())
    }
}

/// The longest list of models in bytes. The list of OpenRouter has about 1 MB.
const MAX_LIST: usize = 8 * 1024 * 1024;

pub async fn anthropic_models(app: &App, key: &str) -> Result<Vec<String>> {
    let stand_ins = app.stand_ins();
    let server = stand_ins.anthropic.as_deref().unwrap_or(ANTHROPIC);
    let request = client()?
        .get(format!("{server}/v1/models?limit=1000"))
        .header("x-api-key", header(key)?)
        .header("anthropic-version", ANTHROPIC_VERSION);
    models(request).await
}

pub async fn openai_models(base_url: &str, key: Option<&str>) -> Result<Vec<String>> {
    let mut request = client()?.get(format!("{}/models", base_url.trim_end_matches('/')));
    if let Some(key) = key {
        request = request.header("authorization", header(&format!("Bearer {key}"))?);
    }
    models(request).await
}

/// Both APIs give the list in the same form.
async fn models(request: RequestBuilder) -> Result<Vec<String>> {
    let mut response = open(request).await?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_LIST {
            return Err(Error::new("badAnswer", "the list of models is too long"));
        }
    }
    let list: Value =
        serde_json::from_slice(&body).map_err(|_| Error::new("badAnswer", "the service sent text that is not JSON"))?;
    let list = list["data"]
        .as_array()
        .ok_or_else(|| Error::new("badAnswer", "the service sent no list of models"))?;
    Ok(list
        .iter()
        .filter_map(|model| model["id"].as_str())
        // Google writes `models/` before each name, and accepts the name without it.
        .map(|id| id.strip_prefix("models/").unwrap_or(id))
        .filter(|id| !id.trim().is_empty() && id.len() <= 200)
        .map(Into::into)
        .collect())
}

/// A redirect could send the key and the text to another server, so this client does not follow redirects.
pub(super) fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent("Paige")
        .connect_timeout(std::time::Duration::from_secs(10))
        .redirect(redirect::Policy::none())
        .build()?)
}

/// Keeps the key out of debug output.
pub(super) fn header(value: &str) -> Result<reqwest::header::HeaderValue> {
    let mut value = reqwest::header::HeaderValue::from_str(value)
        .map_err(|_| Error::new("badKey", "the API key contains characters that are not allowed"))?;
    value.set_sensitive(true);
    Ok(value)
}

struct Events {
    response: Response,
    buffer: Vec<u8>,
    done: bool,
}

/// Sends a request. An answer with an error status becomes an error.
async fn open(request: RequestBuilder) -> Result<Response> {
    let mut response = request.send().await?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        body.extend_from_slice(&chunk);
        if body.len() > 64 * 1024 {
            break;
        }
    }
    let mut body: Value = serde_json::from_slice(&body).unwrap_or_default();
    // Google puts the error of a question into a list.
    if let Value::Array(errors) = body {
        body = errors.into_iter().next().unwrap_or_default();
    }
    Err(failure(Some(status), &body["error"]))
}

impl Events {
    async fn open(request: RequestBuilder) -> Result<Self> {
        Ok(Self {
            response: open(request).await?,
            buffer: Vec::new(),
            done: false,
        })
    }

    /// The JSON of the next event. Both APIs put it on one line.
    async fn next(&mut self) -> Result<Option<Value>> {
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                let Some(data) = line.strip_prefix(b"data:").map(<[u8]>::trim_ascii) else {
                    continue;
                };
                if data == b"[DONE]" {
                    self.done = true;
                    return Ok(None);
                }
                return serde_json::from_slice(data)
                    .map(Some)
                    .map_err(|_| Error::new("badAnswer", "the service sent text that is not JSON"));
            }
            if self.buffer.len() > MAX_EVENT {
                return Err(Error::new("badAnswer", "the service sent an event that is too long"));
            }
            match self.response.chunk().await? {
                Some(chunk) => self.buffer.extend_from_slice(&chunk),
                None => return Ok(None),
            }
        }
    }
}

fn refused() -> Error {
    Error::new("refused", "the model did not answer this question")
}

fn cut_off() -> Error {
    Error::new("network", "the answer stopped before its end")
}

/// The text of the service can contain a part of the question or the key, so it stays out of the message.
fn failure(status: Option<StatusCode>, error: &Value) -> Error {
    let kind =
        [&error["type"], &error["code"], &error["details"]["error_code"]].map(|kind| kind.as_str().unwrap_or(""));
    let is = |names: &[&str]| kind.iter().any(|kind| names.contains(kind));
    let status = status.map_or(0, |status| status.as_u16());
    // Google has no code for a wrong key, only this sentence.
    let message = error["message"].as_str().unwrap_or_default().to_lowercase();
    let is_key = status == 400 && message.contains("valid") && message.contains("api key");
    if is(&["insufficient_quota", "billing_error", "enforced_spend_limit_reached"]) || status == 402 {
        Error::new("quota", "the API account has no quota")
    } else if is(&["authentication_error", "permission_error", "invalid_api_key"])
        || is_key
        || matches!(status, 401 | 403)
    {
        Error::new("badKey", "the service did not accept the API key")
    } else if is(&["not_found_error", "model_not_found"]) || status == 404 {
        Error::new("modelNotFound", "the service does not know the model or the address")
    } else if is(&["request_too_large", "context_length_exceeded"]) || status == 413 {
        Error::new("tooLong", "the question is too long")
    } else if is(&["rate_limit_error", "overloaded_error", "api_error", "timeout_error"])
        || matches!(status, 429 | 500..)
    {
        Error::new("busy", "the service is busy")
    } else {
        Error::new(
            "rejected",
            format!("the service rejected the request with status {status}"),
        )
    }
}
