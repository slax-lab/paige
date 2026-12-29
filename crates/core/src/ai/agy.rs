//! One answer from the official `agy` program (Google Antigravity). Checked with version 1.6.5.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use super::Prompt;
use super::models::Model;
use super::program::{self, Process};
use super::source::{Choice, EFFORTS, Effort, Output};
use crate::{App, Error, Result};

/// The longest time for the removal of one record.
const CLEAN_LIMIT: Duration = Duration::from_secs(5);
/// The longest time for the default model. It is shorter than the limit for the whole list.
const DEFAULT_LIMIT: Duration = Duration::from_secs(10);

/// `--no-server` keeps the work in this process, so the end of the process is the end of the work.
const ARGS: &[&str] = &[
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--no-server",
    "--disable-slash-commands",
    "--agent",
    "paige",
    "--settings",
    DENY,
];

/// The agent has no tools. These rules are a second lock: a rule to deny is stronger than all rules of the user.
const DENY: &str = r#"{"permissions":{"allow":[],"ask":[],"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}"#;

/// An agent of the working directory. `excludeDefaultComponents` removes the prompt and the tools of the program, and
/// the global rules of the user.
const AGENT_FILE: &str = "work/.agents/agents/paige.md";
const AGENT: &str = "---
name: paige
description: Answers one question about a book
tools: []
excludeDefaultComponents: true
---
";

pub async fn answer(app: &App, prompt: &Prompt, output: &mut Output, effort: Effort, choice: &Choice) -> Result<()> {
    let program = program::find(app, "agy")
        .await
        .ok_or_else(|| Error::new("programMissing", "agy is not installed"))?;
    let mut args = ARGS.to_vec();
    if effort == Effort::Normal {
        for (name, value) in [("--model", &choice.model), ("--effort", &choice.effort)] {
            args.extend(value.iter().flat_map(|value| [name, value.as_str()]));
        }
    } else {
        // A book has many parts, and a long thinking for each of them would use up the quota.
        args.extend(["--effort", "low"]);
    }
    let agent = format!("{AGENT}{}", prompt.system);
    // Values drop in the opposite order, so after a stop the program ends before its record goes.
    let mut record = None;
    let mut process = Process::start_with_file(&program, &args, Some((AGENT_FILE, &agent)), &[])?;
    let new = |id: &str| Record {
        program: program.clone(),
        directory: directory(app),
        id: id.into(),
    };
    let result = talk(&mut process, &mut record, new, prompt, output).await;
    drop(process);
    // The app can end right after the answer, so this waits for the removal. The removal is a task of its own, so a stop
    // now does not interrupt it.
    if let Some(mut record) = record {
        let _ = tokio::spawn(record.remove()).await;
    }
    result
}

async fn talk(
    process: &mut Process,
    record: &mut Option<Record>,
    new: impl Fn(&str) -> Record,
    prompt: &Prompt,
    output: &mut Output,
) -> Result<()> {
    while let Some(line) = process.line().await? {
        // The program can also print warnings that are not JSON.
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match message["event"].as_str() {
            // The question goes out only when its record has a known name.
            Some("init") if record.is_none() => {
                let id = message["conversation_id"].as_str().filter(|id| is_id(id));
                let id = id.ok_or_else(|| Error::new("programOutdated", "agy did not name the conversation"))?;
                *record = Some(new(id));
                let question = json!({ "event": "user", "message": { "content": prompt.user } });
                process.write_line(&question.to_string()).await;
                process.close_input();
            }
            Some("step_update") if message["step_update"]["step_type"] == "agent_response" => {
                let text = message["step_update"]["text_delta"].as_str().unwrap_or_default();
                output.push(text).await?;
            }
            Some("result") => {
                let result = &message["result"];
                if result["status"] != "SUCCESS" {
                    return Err(failure(result["error"].as_str().unwrap_or_default()));
                }
                if output.is_empty() {
                    output.push(result["response"].as_str().unwrap_or_default()).await?;
                }
                return Ok(());
            }
            _ => {}
        }
    }
    Err(process.failure())
}

/// The program saves each conversation, and it has no option against that. The record has text of the book, so it goes
/// when the answer ends, also after a stop or an error.
/// debt: when the app itself ends during an answer, the record stays.
struct Record {
    program: PathBuf,
    directory: Option<PathBuf>,
    /// Empty after the removal.
    id: String,
}

impl Record {
    fn remove(&mut self) -> impl Future<Output = ()> + Send + 'static {
        let (program, directory) = (self.program.clone(), self.directory.take());
        let id = std::mem::take(&mut self.id);
        async move {
            let clean = async {
                if let Ok(mut process) = Process::start(&program, &["conversations", "clean", "--yes", &id]) {
                    process.close_input();
                    while let Ok(Some(_)) = process.line().await {}
                }
            };
            let _ = tokio::time::timeout(CLEAN_LIMIT, clean).await;
            // `clean` leaves the transcript.
            if let Some(directory) = directory {
                let _ = tokio::fs::remove_dir_all(directory.join("brain").join(&id)).await;
            }
        }
    }
}

impl Drop for Record {
    fn drop(&mut self) {
        if !self.id.is_empty()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(self.remove());
        }
    }
}

/// The ID becomes an argument and a part of a path. Without a complete ID, `clean` could mean other conversations.
fn is_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

/// Where the program keeps its data.
fn directory(app: &App) -> Option<PathBuf> {
    match &app.stand_ins().programs {
        Some(directory) => Some(directory.clone()),
        None => Some(std::env::home_dir()?.join(".gemini/antigravity-cli")),
    }
}

/// The program prints `<id>-<level><tab><name> (<Level>)`, one line for each level. Neither command uses quota.
pub async fn models(program: &Path) -> Result<Vec<Model>> {
    let default = lines(program, &["-p=/model", "--output-format", "json", "--no-server"]);
    let (list, default) = tokio::join!(
        lines(program, &["models"]),
        tokio::time::timeout(DEFAULT_LIMIT, default),
    );
    // Without the default model, the list is still good.
    let default = default.ok().and_then(Result::ok).unwrap_or_default();
    let default = default.iter().find_map(|line| serde_json::from_str::<Value>(line).ok());
    let default = default.map(|answer| answer["command"]["data"]["id"].clone());
    Ok(group(&list?, default.as_ref().and_then(Value::as_str)))
}

async fn lines(program: &Path, args: &[&str]) -> Result<Vec<String>> {
    let mut process = Process::start(program, args)?;
    process.close_input();
    let mut lines = Vec::new();
    while let Some(line) = process.line().await? {
        lines.push(line);
    }
    Ok(lines)
}

/// One model for all its levels. An entry without a level is an orchestrator, which starts other agents. That makes no
/// sense for one answer.
fn group(lines: &[String], default: Option<&str>) -> Vec<Model> {
    let mut found: Vec<(&str, &str, Vec<&str>)> = Vec::new();
    for line in lines {
        let Some((id, name)) = line.trim_end().split_once('\t') else {
            continue;
        };
        let Some((base, level)) = split(id) else { continue };
        let name = name.rsplit_once(" (").map_or(name, |(name, _)| name);
        match found.iter_mut().find(|(known, ..)| *known == base) {
            Some((.., levels)) => levels.push(level),
            None => found.push((base, name, vec![level])),
        }
    }
    let default = default.and_then(split);
    found
        .into_iter()
        .filter_map(|(base, name, levels)| {
            let own = default.filter(|(id, _)| *id == base);
            // The program tells only the level of the default model.
            let effort = own.map_or("medium", |(_, level)| level);
            Model::new(&json!(base), &json!(name), own.is_some(), &json!(levels), Some(effort))
        })
        .collect()
}

fn split(id: &str) -> Option<(&str, &str)> {
    id.rsplit_once('-').filter(|(_, level)| EFFORTS.contains(level))
}

/// The program has no codes for its problems, only sentences.
fn failure(text: &str) -> Error {
    let text = text.to_lowercase();
    let has = |parts: &[&str]| parts.iter().any(|part| text.contains(part));
    if has(&["authentication", "log in", "unauthenticated", "permission_denied"]) {
        Error::new("notSignedIn", "agy is not signed in")
    } else if has(&["quota", "resource_exhausted", "429", "rate limit", "usage limit"]) {
        Error::new("quota", "the plan has no quota now")
    } else if has(&[
        "invalid model",
        "not recognized as a known model",
        "model is unavailable",
    ]) {
        Error::new("modelNotFound", "the service does not know the model")
    } else if has(&["overloaded", "unavailable", "503", "high traffic"]) {
        Error::new("busy", "the service is busy")
    } else {
        Error::new("programFailed", "agy reported an error")
    }
}
