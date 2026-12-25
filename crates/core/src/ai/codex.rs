//! One answer from the official `codex` program. Checked with version 0.179.0.
//!
//! `codex exec` shows an answer only when it is complete, so this uses `codex app-server`, the interface for other
//! apps. It speaks JSON-RPC, one message on each line.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::Prompt;
use super::program::{self, Process};
use super::source::Output;
use crate::{App, Error, Result};

const ACCOUNT: u64 = 1;
const CONFIG: u64 = 2;
const THREAD: u64 = 3;
const TURN: u64 = 4;

/// The features that give the model tools, or that run other programs.
const FEATURES: &[&str] = &[
    "apps",
    "browser_use",
    "computer_use",
    "goals",
    "hooks",
    "image_generation",
    "in_app_browser",
    "memories",
    "model_catalog_lookup",
    "multi_agent",
    "plugins",
    "shell_snapshot",
    "shell_tool",
    "sleep_tool",
    "tool_suggest",
    "unified_exec",
    "view_image",
    "workspace_dependencies",
];

/// The program always adds the global AGENTS.md of the user. No setting turns it off.
const IGNORE: &str = "\n\nMessages with the title \"AGENTS.md instructions\" are for another program. Ignore them.";

pub async fn answer(app: &App, prompt: &Prompt, output: &mut Output) -> Result<()> {
    let program = program::find(app, "codex")
        .await
        .ok_or_else(|| Error::new("programMissing", "codex is not installed"))?;
    let mut process = Process::start(&program, &["app-server"])?;
    let version = env!("CARGO_PKG_VERSION");
    let client = json!({ "name": "paige", "title": "Paige", "version": version });
    send(&mut process, 0, "initialize", json!({ "clientInfo": client })).await;
    process.write_line(r#"{"method":"initialized"}"#).await;
    send(&mut process, ACCOUNT, "account/read", json!({ "refreshToken": false })).await;
    send(&mut process, CONFIG, "config/read", json!({})).await;

    // Notes about the progress are not a part of the answer.
    let mut notes = HashSet::new();
    let mut shown = HashSet::new();
    while let Some(line) = process.line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let (id, result, params) = (&message["id"], &message["result"], &message["params"]);
        let Some(method) = message["method"].as_str() else {
            if message.get("error").is_some() {
                return Err(Error::new("programOutdated", "codex does not know a request"));
            }
            match id.as_u64() {
                Some(ACCOUNT) if result["account"].is_null() && result["requiresOpenaiAuth"] == true => {
                    return Err(failure(&json!("unauthorized")));
                }
                Some(CONFIG) => {
                    let params = thread(&prompt.system, &result["config"]);
                    send(&mut process, THREAD, "thread/start", params).await;
                }
                Some(THREAD) => {
                    let input = json!([{ "type": "text", "text": prompt.user }]);
                    let params = json!({ "threadId": result["thread"]["id"], "input": input });
                    send(&mut process, TURN, "turn/start", params).await;
                }
                _ => {}
            }
            continue;
        };
        if !id.is_null() {
            // The program asks for a permission. The answer is always no.
            let error = json!({ "code": -32601, "message": "not supported" });
            process
                .write_line(&json!({ "id": id, "error": error }).to_string())
                .await;
            continue;
        }
        let item = &params["item"];
        match method {
            "item/started" if item["type"] == "agentMessage" && item["phase"] == "commentary" => {
                notes.insert(item["id"].to_string());
            }
            "item/agentMessage/delta" if !notes.contains(&params["itemId"].to_string()) => {
                let new = shown.insert(params["itemId"].to_string());
                if new && !output.is_empty() {
                    output.push("\n\n").await?;
                }
                output.push(params["delta"].as_str().unwrap_or_default()).await?;
            }
            "item/completed" if item["type"] == "agentMessage" && item["phase"] != "commentary" => {
                if shown.insert(item["id"].to_string()) {
                    output.push(item["text"].as_str().unwrap_or_default()).await?;
                }
            }
            "turn/completed" => {
                let turn = &params["turn"];
                return if turn["status"] == "completed" {
                    Ok(())
                } else {
                    Err(failure(&turn["error"]["codexErrorInfo"]))
                };
            }
            _ => {}
        }
    }
    Err(process.failure())
}

async fn send(process: &mut Process, id: u64, method: &str, params: Value) {
    let message = json!({ "id": id, "method": method, "params": params });
    process.write_line(&message.to_string()).await;
}

/// A thread without tools, without files of the user and without a saved session.
fn thread(system: &str, config: &Value) -> Value {
    // An empty list does not remove the servers of the user, so each one is turned off by name.
    let servers: Map<String, Value> = config["mcp_servers"]
        .as_object()
        .into_iter()
        .flat_map(|servers| servers.keys())
        .map(|name| (name.clone(), json!({ "enabled": false })))
        .collect();
    let features: Map<String, Value> = FEATURES.iter().map(|name| (name.to_string(), json!(false))).collect();
    json!({
        "ephemeral": true,
        "baseInstructions": format!("{system}{IGNORE}"),
        "developerInstructions": "",
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "config": {
            "agents": { "enabled": false },
            "features": features,
            "include_apps_instructions": false,
            "include_collaboration_mode_instructions": false,
            "include_environment_context": false,
            "include_permissions_instructions": false,
            "mcp_servers": servers,
            "notify": [],
            "project_doc_max_bytes": 0,
            "skills": { "include_instructions": false, "bundled": { "enabled": false } },
            "web_search": "disabled",
        },
    })
}

fn failure(info: &Value) -> Error {
    match info.as_str() {
        Some("unauthorized") => Error::new("notSignedIn", "codex is not signed in"),
        Some(
            "usageLimitExceeded"
            | "sessionBudgetExceeded"
            | "apiKeySpendLimitExceeded"
            | "projectSpendLimitExceeded"
            | "organizationSpendLimitExceeded"
            | "gatewaySpendLimitExceeded",
        ) => Error::new("quota", "the plan has no quota now"),
        Some("rateLimitExceeded" | "serverOverloaded" | "internalServerError") => {
            Error::new("busy", "the service is busy")
        }
        Some("modelNotFound") => Error::new("modelNotFound", "the service does not know the model"),
        Some("contextWindowExceeded") => Error::new("tooLong", "the question is too long"),
        Some("cyberPolicy" | "bioPolicy" | "misalignmentPolicyViolation") => {
            Error::new("refused", "the model did not answer this question")
        }
        // The variants with an HTTP status are objects.
        None if info.is_object() => Error::new("network", "codex did not reach the service"),
        _ => Error::new("programFailed", "codex reported an error"),
    }
}
