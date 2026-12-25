//! Requests to the account server.

use std::net::IpAddr;
use std::time::Duration;

use paige_wire::{Failure, TrialLine};
use reqwest::{Method, RequestBuilder, Response, Url};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::ai::Prompt;
use crate::{Error, Result};

const LIMIT: Duration = Duration::from_secs(20);
const SILENCE: Duration = Duration::from_secs(90);
const MAX_REPLY: usize = 1024 * 1024;

#[derive(Clone)]
pub struct Client {
    pub http: reqwest::Client,
    pub server: String,
    /// Empty before the sign-in.
    pub token: String,
}

impl Client {
    pub async fn post<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T> {
        self.send(self.request(Method::POST, path)?.json(&body).timeout(LIMIT))
            .await
    }

    /// Waits up to `wait` for an answer, because the server holds this request until something changes.
    pub async fn get<T: DeserializeOwned>(&self, path: &str, wait: Duration) -> Result<T> {
        self.send(self.request(Method::GET, path)?.timeout(LIMIT + wait)).await
    }

    fn request(&self, method: Method, path: &str) -> Result<RequestBuilder> {
        let mut token = reqwest::header::HeaderValue::from_str(&format!("Bearer {}", self.token))
            .map_err(|_| Error::new("signedOut", "the session is damaged"))?;
        token.set_sensitive(true);
        Ok(self
            .http
            .request(method, format!("{}{path}", self.server))
            .header(reqwest::header::AUTHORIZATION, token))
    }

    async fn send<T: DeserializeOwned>(&self, request: RequestBuilder) -> Result<T> {
        let body = read_all(checked(request.send().await?).await?).await?;
        serde_json::from_slice(&body).map_err(|_| wrong_answer())
    }

    /// Asks one trial question. Returns the name of the service and the number of questions left. A failure can
    /// change the number too, so `left` gets it at once.
    pub async fn ask(&self, prompt: &Prompt, text: mpsc::Sender<String>, left: impl Fn(u32)) -> Result<String> {
        let request = self
            .request(Method::POST, "/v1/trial")?
            .json(&json!({ "system": prompt.system, "user": prompt.user }));
        let silent = |_| Error::new("network", "the account server is silent");
        let response = tokio::time::timeout(SILENCE, request.send()).await.map_err(silent)??;
        let mut response = checked(response).await?;
        let mut buffer = Vec::new();
        while let Some(chunk) = tokio::time::timeout(SILENCE, response.chunk())
            .await
            .map_err(silent)??
        {
            buffer.extend_from_slice(&chunk);
            while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                match serde_json::from_slice(&line).map_err(|_| wrong_answer())? {
                    TrialLine::Text { text: piece } => {
                        if text.send(piece).await.is_err() {
                            return Err(Error::new("stopped", "nobody waits for the answer"));
                        }
                    }
                    TrialLine::Done { name, trial_left } => {
                        left(trial_left);
                        return Ok(name);
                    }
                    TrialLine::Failed { code, trial_left } => {
                        left(trial_left);
                        return Err(Error::remote(&code));
                    }
                }
            }
            if buffer.len() > MAX_REPLY {
                return Err(wrong_answer());
            }
        }
        Err(Error::new("network", "the answer ended too early"))
    }
}

fn wrong_answer() -> Error {
    Error::new("network", "the account server sent a wrong answer")
}

/// Turns an error of the account server into an `Error`. Other pages, for example of a hotel network, are no answer.
async fn checked(response: Response) -> Result<Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    let body = read_all(response).await?;
    match serde_json::from_slice::<Failure>(&body) {
        Ok(failure) if paige_wire::CODES.contains(&failure.code.as_str()) => Err(Error::remote(&failure.code)),
        _ => Err(wrong_answer()),
    }
}

async fn read_all(mut response: Response) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_REPLY {
            return Err(wrong_answer());
        }
    }
    Ok(body)
}

/// Checks the address of an account server. Codes and tokens go there, so only a local address can use `http`.
pub fn server_address(text: &str) -> Result<String> {
    let wrong = || Error::new("badAddress", "the address of the account server is wrong");
    let url = Url::parse(text.trim()).map_err(|_| wrong())?;
    let host = url.host_str().ok_or_else(wrong)?;
    let local = match host
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
        .map(|ip| ip.to_canonical())
    {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
        Err(_) => host == "localhost" || host.ends_with(".local"),
    };
    let secure = url.scheme() == "https" || (url.scheme() == "http" && local);
    let extra = !url.username().is_empty() || url.password().is_some() || url.query().is_some();
    if !secure || extra || url.fragment().is_some() {
        return Err(wrong());
    }
    Ok(url.as_str().trim_end_matches('/').into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_servers_can_use_http() {
        let good = [
            ("https://paige.example.com/", "https://paige.example.com"),
            (" http://127.0.0.1:8787 ", "http://127.0.0.1:8787"),
            ("http://192.168.1.5:8787/x/", "http://192.168.1.5:8787/x"),
            ("http://[::1]:8787", "http://[::1]:8787"),
            ("http://mac.local:8787", "http://mac.local:8787"),
        ];
        for (text, address) in good {
            assert_eq!(server_address(text).unwrap(), address);
        }
        for text in [
            "",
            "paige.example.com",
            "http://paige.example.com",
            "http://8.8.8.8",
            "file:///etc/passwd",
            "https://user:secret@example.com",
            "https://example.com?x=1",
            "http://127.0.0.1.example.com",
        ] {
            assert_eq!(server_address(text).unwrap_err().code, "badAddress", "{text}");
        }
    }
}
