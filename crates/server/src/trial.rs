//! The model service that answers trial questions.

use std::time::Duration;

use paige_wire::TrialRequest;
use reqwest::header::HeaderValue;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_stream::StreamExt;

const MAX_ANSWER_TOKENS: u32 = 2_000;
const MAX_ANSWER_BYTES: usize = 64 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const SILENCE: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Anthropic,
    OpenAi,
}

pub struct Upstream {
    pub kind: Kind,
    /// Without the path, for example `https://api.anthropic.com` or `https://api.example.com/v1`.
    pub url: String,
    pub key: String,
    pub model: String,
    /// The name that the app shows.
    pub name: String,
}

/// The reason is a short fixed text for the log. It never contains the question or the answer.
type Outcome<T> = Result<T, &'static str>;

impl Upstream {
    /// Sends each new piece of text to `text`. Stops when the receiver is gone.
    pub async fn answer(
        &self,
        http: &reqwest::Client,
        prompt: &TrialRequest,
        text: &mpsc::Sender<String>,
    ) -> Outcome<()> {
        let secret = |value: String| {
            let mut value = HeaderValue::from_str(&value).map_err(|_| "the key has wrong characters")?;
            value.set_sensitive(true);
            Ok::<_, &'static str>(value)
        };
        let base = self.url.trim_end_matches('/');
        let request = match self.kind {
            Kind::Anthropic => http
                .post(format!("{base}/v1/messages"))
                .header("x-api-key", secret(self.key.clone())?)
                .header("anthropic-version", "2023-06-01")
                .json(&json!({
                    "model": self.model, "max_tokens": MAX_ANSWER_TOKENS, "stream": true, "system": prompt.system,
                    "messages": [{ "role": "user", "content": prompt.user }],
                })),
            Kind::OpenAi => http
                .post(format!("{base}/chat/completions"))
                .header("authorization", secret(format!("Bearer {}", self.key))?)
                .json(&json!({
                    "model": self.model, "max_tokens": MAX_ANSWER_TOKENS, "stream": true,
                    "messages": [
                        { "role": "system", "content": prompt.system },
                        { "role": "user", "content": prompt.user },
                    ],
                })),
        };
        let response = tokio::time::timeout(SILENCE, request.send())
            .await
            .map_err(|_| "the model service did not answer")?
            .map_err(|_| "the model service is not reachable")?;
        if !response.status().is_success() {
            return Err("the model service refused the question");
        }

        let mut body = response.bytes_stream();
        let (mut buffer, mut length) = (Vec::new(), 0);
        loop {
            let chunk = tokio::time::timeout(SILENCE, body.next())
                .await
                .map_err(|_| "the model service stopped sending")?
                .ok_or("the answer ended too early")?
                .map_err(|_| "the connection to the model service broke")?;
            buffer.extend_from_slice(&chunk);
            while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                match self.read_line(&line)? {
                    Step::Skip => {}
                    Step::Text(piece) => {
                        length += piece.len();
                        if text.send(piece).await.is_err() {
                            return Ok(());
                        }
                        if length > MAX_ANSWER_BYTES {
                            return Ok(());
                        }
                    }
                    Step::End if length == 0 => return Err("the answer is empty"),
                    Step::End => return Ok(()),
                }
            }
            if buffer.len() > MAX_LINE_BYTES {
                return Err("the model service sent a line that is too long");
            }
        }
    }

    fn read_line(&self, line: &[u8]) -> Outcome<Step> {
        let Some(data) = line.strip_prefix(b"data:") else {
            return Ok(Step::Skip);
        };
        let data = data.trim_ascii();
        if data == b"[DONE]" {
            return Ok(Step::End);
        }
        let event: Value = serde_json::from_slice(data).map_err(|_| "the model service sent wrong data")?;
        if event.get("error").is_some_and(|error| !error.is_null()) {
            return Err("the model service reported an error");
        }
        let piece = match self.kind {
            Kind::Anthropic if event["type"] == "message_stop" => return Ok(Step::End),
            Kind::Anthropic => &event["delta"]["text"],
            Kind::OpenAi => &event["choices"][0]["delta"]["content"],
        };
        Ok(match piece.as_str() {
            Some(piece) if !piece.is_empty() => Step::Text(piece.into()),
            _ => Step::Skip,
        })
    }
}

enum Step {
    Skip,
    Text(String),
    End,
}
