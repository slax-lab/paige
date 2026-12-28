//! One answer from the official `claude` program. Checked with version 2.1.352.

use std::path::Path;

use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use super::Prompt;
use super::models::Model;
use super::program::{self, Process};
use super::source::{Choice, Effort, Output};
use crate::{App, Error, Result};

/// `--safe-mode` turns off the instructions, skills, hooks, plugins and servers of the user, and keeps the sign-in.
const ARGS: &[&str] = &[
    "--safe-mode",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt-file",
    "../system",
];

const NO_TOOLS: &[&str] = &["--tools", ""];

/// Only the web, and the small model. Nobody can answer a request for a permission, so the tools have it already.
const SEARCH_ARGS: &[&str] = &[
    "--tools",
    "WebSearch,WebFetch",
    "--allowedTools",
    "WebSearch,WebFetch",
    "--model",
    "haiku",
];

/// A translation needs no long thinking. It would take several times the quota and the time.
const TRANSLATION_ARGS: &[&str] = &["--model", "sonnet"];
const TRANSLATION_ENVIRONMENT: &[(&str, &str)] = &[("MAX_THINKING_TOKENS", "0")];

pub async fn answer(app: &App, prompt: &Prompt, output: &mut Output, effort: Effort, choice: &Choice) -> Result<()> {
    let program = program::find(app, "claude")
        .await
        .ok_or_else(|| Error::new("programMissing", "claude is not installed"))?;
    let system = Some(("system", prompt.system.as_str()));
    let mut process = match effort {
        Effort::Normal => {
            let mut args = [NO_TOOLS, ARGS].concat();
            for (name, value) in [("--model", &choice.model), ("--effort", &choice.effort)] {
                args.extend(value.iter().flat_map(|value| [name, value.as_str()]));
            }
            Process::start_with_file(&program, &args, system, &[])?
        }
        Effort::Background => {
            let args = [NO_TOOLS, ARGS, TRANSLATION_ARGS].concat();
            Process::start_with_file(&program, &args, system, TRANSLATION_ENVIRONMENT)?
        }
        Effort::Search => Process::start_with_file(&program, &[SEARCH_ARGS, ARGS].concat(), system, &[])?,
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

/// The program tells its models before the first question. No model runs, so this uses no quota.
const LIST_ARGS: &[&str] = &[
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--safe-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
];

pub async fn models(program: &Path) -> Result<Vec<Model>> {
    let mut process = Process::start(program, LIST_ARGS)?;
    let request = json!({ "type": "control_request", "request_id": "models", "request": { "subtype": "initialize" } });
    process.write_line(&request.to_string()).await;
    while let Some(line) = process.line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["type"] == "control_response" {
            return Ok(list(&message["response"]["response"]["models"]));
        }
    }
    Err(process.failure())
}

/// The entry `default` has the full name of the default model. The other entries are the models.
fn list(models: &Value) -> Vec<Model> {
    let models = models.as_array().map_or(&[][..], Vec::as_slice);
    let default = models.iter().find(|model| model["value"] == "default");
    let default = default.map(|model| &model["resolvedModel"]);
    let mut found = false;
    models
        .iter()
        .filter(|model| model["value"] != "default")
        .filter_map(|model| {
            let is_default = !found && default.is_some_and(|name| *name == model["resolvedModel"]);
            found |= is_default;
            Model::new(
                &model["value"],
                &model["displayName"],
                is_default,
                &model["supportedEffortLevels"],
                default_effort(&model["displayName"]),
            )
            .map(|one| one.with_full_name(&model["resolvedModel"]))
        })
        .collect()
}

/// "Opus 5.6" is version (5, 6) of "Opus". Any other form is `None`.
pub fn version(name: &str, separator: char) -> Option<(&str, (u32, u32))> {
    let (series, version) = name.split_once(separator)?;
    let (major, minor) = version.split_once('.').unwrap_or((version, "0"));
    let is_word = !series.is_empty() && series.bytes().all(|byte| byte.is_ascii_alphabetic());
    is_word.then_some((series, (major.parse().ok()?, minor.parse().ok()?)))
}

/// The program does not tell the level that it uses without a choice. These are the levels of its documentation:
/// https://code.claude.com/docs/en/model-config#adjust-effort-level
/// debt: a new exception needs a change here. The app sends the level that it shows, so the menu stays true.
pub fn default_effort(name: &Value) -> Option<&'static str> {
    let (series, version) = version(name.as_str()?, ' ')?;
    Some(match series {
        "Opus" if version == (4, 7) => "xhigh",
        "Fable" if version >= (5, 2) => "medium",
        "Opus" | "Sonnet" | "Haiku" if version >= (5, 5) => "medium",
        _ => "high",
    })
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
