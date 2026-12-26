//! One answer from the official `claude` program. Checked with version 2.1.352.

use serde_json::Value;
use tokio::io::AsyncWriteExt;

use super::Prompt;
use super::program::{self, Process};
use super::source::{Effort, Output};
use crate::{App, Error, Result};

/// `--safe-mode` turns off the instructions, skills, hooks, plugins and servers of the user, and keeps the sign-in.
/// `--tools ""` leaves no tool.
const ARGS: &[&str] = &[
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt-file",
    "../system",
];

/// A translation needs no long thinking. It would take several times the quota and the time.
const TRANSLATION_ARGS: &[&str] = &["--model", "sonnet"];
const TRANSLATION_ENVIRONMENT: &[(&str, &str)] = &[("MAX_THINKING_TOKENS", "0")];

pub async fn answer(app: &App, prompt: &Prompt, output: &mut Output, effort: Effort) -> Result<()> {
    let program = program::find(app, "claude")
        .await
        .ok_or_else(|| Error::new("programMissing", "claude is not installed"))?;
    let system = Some(("system", prompt.system.as_str()));
    let mut process = match effort {
        Effort::Normal => Process::start_with_file(&program, ARGS, system, &[])?,
        Effort::Translation => {
            let args = [ARGS, TRANSLATION_ARGS].concat();
            Process::start_with_file(&program, &args, system, TRANSLATION_ENVIRONMENT)?
        }
    };
    let mut input = process.take_input();
    let write = async {
        if let Some(input) = &mut input {
            // A program that already stopped shows this in its output.
            let _ = input.write_all(prompt.user.as_bytes()).await;
        }
        drop(input);
    };
    let (_, result) = tokio::join!(write, read(&mut process, output));
    result
}

async fn read(process: &mut Process, output: &mut Output) -> Result<()> {
    let mut problem = None;
    while let Some(line) = process.line().await? {
        // Other programs, for example a wrapper script, can print lines that are not JSON.
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match message["type"].as_str() {
            Some("stream_event") => {
                let event = &message["event"];
                if event["type"] == "content_block_delta" && event["delta"]["type"] == "text_delta" {
                    output.push(event["delta"]["text"].as_str().unwrap_or_default()).await?;
                }
            }
            Some("assistant") => problem = message["error"].as_str().map(failure).or(problem),
            Some("result") => {
                if message["is_error"] == true {
                    return Err(problem.unwrap_or_else(|| status_failure(&message["api_error_status"])));
                }
                if message["stop_reason"] == "refusal" {
                    return Err(Error::new("refused", "the model did not answer this question"));
                }
                if output.is_empty() {
                    output.push(message["result"].as_str().unwrap_or_default()).await?;
                }
                return Ok(());
            }
            _ => {}
        }
    }
    Err(problem.unwrap_or_else(|| process.failure()))
}

fn failure(kind: &str) -> Error {
    match kind {
        "authentication_failed" | "oauth_org_not_allowed" => Error::new("notSignedIn", "claude is not signed in"),
        "billing_error" | "rate_limit" => Error::new("quota", "the plan has no quota now"),
        "overloaded" | "server_error" => Error::new("busy", "the service is busy"),
        "model_not_found" => Error::new("modelNotFound", "the service does not know the model"),
        _ => Error::new("programFailed", "claude reported an error"),
    }
}

fn status_failure(status: &Value) -> Error {
    match status.as_u64() {
        Some(401 | 403) => failure("authentication_failed"),
        Some(402 | 429) => failure("rate_limit"),
        Some(404) => failure("model_not_found"),
        Some(500..) => failure("server_error"),
        _ => failure(""),
    }
}
