//! Every source against stand-in programs and servers. No test uses a real account.

use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::IntoResponse;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::source::{AiSource, Choice, SELECTED, delete_key, select, select_offered, selected, sources};
use super::source::{answer_locally, can_search};
use super::{Prompt, answer_in_background, search_locally};
use crate::{App, Config, Error, StandIns, open_for_test};

struct Computer {
    app: App,
    directory: tempfile::TempDir,
}

impl Computer {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            data: directory.path().join("data"),
            device_name: "Test computer".into(),
            computer: true,
            key_store: false,
        })
        .unwrap();
        open_for_test(&app).unwrap();
        app.use_stand_ins(StandIns {
            programs: Some(directory.path().into()),
            ..StandIns::default()
        });
        Self { app, directory }
    }

    fn path(&self) -> &Path {
        self.directory.path()
    }

    /// Installs a stand-in program that is a shell script.
    #[cfg(unix)]
    fn install(&self, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = self.path().join(name);
        std::fs::write(&path, format!("#!/bin/sh\ncd '{}'\n{body}\n", self.path().display())).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    async fn select(&self, source: AiSource, key: Option<&str>) {
        select(&self.app, Some(source), key.map(Into::into), false)
            .await
            .unwrap();
    }

    /// Returns the result and the pieces of text.
    async fn ask(&self) -> (Result<String, Error>, Vec<String>) {
        let (send, mut receive) = mpsc::channel(1000);
        let prompt = Prompt {
            system: "Rules".into(),
            user: "第一行\n\"quoted\" $HOME `id`".into(),
        };
        let result = answer_locally(&self.app, prompt, send).await;
        let mut pieces = Vec::new();
        while let Ok(piece) = receive.try_recv() {
            pieces.push(piece);
        }
        (result, pieces)
    }

    async fn code(&self) -> &'static str {
        self.ask().await.0.unwrap_err().code
    }
}

#[tokio::test]
async fn a_computer_without_a_source_says_so() {
    let computer = Computer::new();
    assert_eq!(computer.code().await, "noSource");
    computer.select(AiSource::Claude(Choice::default()), None).await;
    assert_eq!(computer.code().await, "programMissing");
    computer.select(AiSource::Codex(Choice::default()), None).await;
    assert_eq!(computer.code().await, "programMissing");
    computer.select(AiSource::Agy(Choice::default()), None).await;
    assert_eq!(computer.code().await, "programMissing");
    let found = serde_json::to_value(sources(&computer.app).await.unwrap()).unwrap();
    assert_eq!(
        found,
        json!({ "computer": true, "claude": false, "codex": false, "agy": false, "selected": { "type": "agy" },
            "phoneFirst": false, "recent": [{ "type": "claude" }, { "type": "codex" }, { "type": "agy" }], "keys": [] })
    );
}

#[tokio::test]
async fn the_user_deletes_a_key() {
    let computer = Computer::new();
    let app = &computer.app;
    app.secrets().unwrap().set("session", "stays").await.unwrap();
    let local = AiSource::Openai {
        base_url: "http://127.0.0.1:9/v1".into(),
        model: "m".into(),
    };
    computer.select(local.clone(), Some("one")).await;
    computer
        .select(AiSource::Anthropic { model: "m".into() }, Some("two"))
        .await;
    let keys = async || serde_json::to_value(sources(app).await.unwrap()).unwrap()["keys"].clone();
    let (claude, other) = (
        json!({ "id": "ai.anthropic", "name": "Claude API" }),
        json!({ "id": "ai.openai.http://127.0.0.1:9", "name": "127.0.0.1" }),
    );
    assert_eq!(keys().await, json!([claude, other]));

    // The Claude API needs a key, so without the key it is no source.
    delete_key(app, "ai.anthropic").await.unwrap();
    assert_eq!(keys().await, json!([other]));
    let recent = serde_json::to_value(sources(app).await.unwrap()).unwrap()["recent"].clone();
    assert_eq!(
        recent,
        json!([{ "type": "openai", "baseUrl": "http://127.0.0.1:9/v1", "model": "m" }])
    );
    assert_eq!(computer.code().await, "noSource");

    // A public service needs a key too.
    let public = AiSource::Openai {
        base_url: "https://api.example.com/v1".into(),
        model: "m".into(),
    };
    computer.select(public, Some("three")).await;
    delete_key(app, "ai.openai.https://api.example.com").await.unwrap();
    assert_eq!(computer.code().await, "noSource");

    // A server on this computer often needs no key, so it stays the source.
    computer.select(local, None).await;
    delete_key(app, "ai.openai.http://127.0.0.1:9").await.unwrap();
    assert_eq!(keys().await, json!([]));
    assert_ne!(computer.code().await, "noSource");

    // This command must not delete the other secrets of the account.
    assert_eq!(delete_key(app, "session").await.unwrap_err().code, "notFound");
    let session = app.secrets().unwrap().get("session").await.unwrap();
    assert_eq!(session.as_deref(), Some("stays"));
}

#[cfg(unix)]
mod programs {
    use super::*;

    const DELTAS: &str = r#"
        echo '{"type":"system","subtype":"init","tools":[]}'
        echo 'a line that is not JSON'
        echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden"}}}'
        echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"慢慢"}}}'
        echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"读"}}}'
        echo '{"type":"assistant","message":{"content":[{"type":"text","text":"慢慢读"}]}}'"#;

    async fn claude(body: &str) -> Computer {
        let computer = Computer::new();
        computer.install("claude", body);
        computer.select(AiSource::Claude(Choice::default()), None).await;
        computer
    }

    #[tokio::test]
    async fn claude_gets_the_question_by_input_only() {
        let body = format!(
            r#"cd - > /dev/null; here=$(pwd); cat > "$here/../question"; cp "$here/../question" "$here/../system" "$(dirname "$0")/"
            printf '%s\n' "$@" > "$(dirname "$0")/arguments"; ls -A > "$(dirname "$0")/files"; env > "$(dirname "$0")/environment"
            {DELTAS}
            echo '{{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","result":"慢慢读"}}'"#
        );
        let computer = claude(&body).await;
        let (result, pieces) = computer.ask().await;
        assert_eq!(result.unwrap(), "Claude");
        assert_eq!(pieces, ["慢慢", "读"]);
        let read = |name: &str| std::fs::read_to_string(computer.path().join(name)).unwrap();
        assert_eq!(read("question"), "第一行\n\"quoted\" $HOME `id`");
        assert_eq!(read("system"), "Rules");
        assert_eq!(read("files"), "");
        assert!(!read("arguments").contains("第一行") && !read("arguments").contains("Rules"));
        assert!(read("arguments").contains("--tools\n\n--safe-mode\n"));
        assert!(!read("environment").contains("CARGO"));
    }

    #[tokio::test]
    async fn deepseek_searches_the_web_with_its_small_model_and_web_tools() {
        let prompt = Prompt {
            system: "Rules".into(),
            user: "Alice".into(),
        };
        let reply = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"{}\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n",
        );
        let (address, requests) = server(200, reply).await;
        let computer = Computer::new();
        computer.app.use_stand_ins(StandIns {
            deepseek: Some(address),
            ..StandIns::default()
        });
        computer
            .select(
                AiSource::Openai {
                    base_url: "https://api.deepseek.com".into(),
                    model: "deepseek-v4-pro".into(),
                },
                Some("key-1"),
            )
            .await;
        assert!(can_search(&computer.app).unwrap());
        assert_eq!(search_locally(&computer.app, prompt).await.unwrap(), "{}");
        let requests = requests.lock().unwrap();
        let (uri, headers, body) = &requests[0];
        assert_eq!(uri.path(), "/chat/completions");
        assert_eq!(headers["authorization"], "Bearer key-1");
        assert_eq!(body["model"], "deepseek-flash");
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(
            body["tools"],
            json!([{ "type": "deepseek_web_search" }, { "type": "deepseek_read_url" }])
        );
        assert_eq!(body["messages"][0]["content"], "Rules");
        assert_eq!(body["messages"][1]["content"], "Alice");
    }

    #[test]
    fn other_sources_do_not_search_the_web() {
        let directory = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            data: directory.path().into(),
            device_name: "Test computer".into(),
            computer: true,
            key_store: false,
        })
        .unwrap();
        open_for_test(&app).unwrap();
        for source in [
            None,
            Some(AiSource::Claude(Choice::default())),
            Some(AiSource::Codex(Choice::default())),
            Some(AiSource::Openai {
                base_url: "https://api.openai.com/v1".into(),
                model: "small".into(),
            }),
        ] {
            app.store().unwrap().set_local(SELECTED, &source).unwrap();
            assert!(!can_search(&app).unwrap(), "{source:?}");
        }
    }

    #[tokio::test]
    async fn claude_without_partial_text_still_answers() {
        let computer = claude(r#"cat > /dev/null; echo '{"type":"result","is_error":false,"result":"Yes"}'"#).await;
        assert_eq!(computer.ask().await.1, ["Yes"]);
    }

    #[tokio::test]
    async fn claude_reports_each_problem() {
        let error = |kind: &str| {
            format!(
                r#"cat > /dev/null
                echo '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"secret"}}]}},"error":"{kind}"}}'
                echo '{{"type":"result","subtype":"success","is_error":true,"result":"secret"}}'; exit 1"#
            )
        };
        for (body, code) in [
            (error("authentication_failed"), "notSignedIn"),
            (error("rate_limit"), "quota"),
            (error("billing_error"), "quota"),
            (error("server_error"), "busy"),
            (
                r#"echo '{"type":"result","is_error":true,"api_error_status":429}'"#.into(),
                "quota",
            ),
            (
                r#"echo '{"type":"result","is_error":false,"stop_reason":"refusal"}'"#.into(),
                "refused",
            ),
            (
                r#"echo '{"type":"result","is_error":false,"result":""}'"#.into(),
                "emptyAnswer",
            ),
            (
                "echo \"error: unknown option '--safe-mode'\" >&2; exit 1".into(),
                "programOutdated",
            ),
            ("echo '{\"type\":'; echo garbage".into(), "programFailed"),
            ("exit 3".into(), "programFailed"),
            (DELTAS.into(), "programFailed"),
        ] {
            let computer = claude(&body).await;
            let error = computer.ask().await.0.unwrap_err();
            assert_eq!(error.code, code, "{body}");
            assert!(!error.message.contains("secret"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_program_that_never_ends_reaches_the_time_limit() {
        assert_eq!(claude("sleep 600").await.code().await, "timeout");
    }

    #[tokio::test]
    async fn a_program_that_never_stops_talking_is_stopped() {
        let line = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789"}}}"#;
        let computer = claude(&format!("while :; do echo '{line}'; done")).await;
        let (send, mut receive) = mpsc::channel(10);
        tokio::spawn(async move { while receive.recv().await.is_some() {} });
        let prompt = Prompt {
            system: String::new(),
            user: String::new(),
        };
        let error = answer_locally(&computer.app, prompt, send).await.unwrap_err();
        assert_eq!(error.code, "answerTooLong");
    }

    /// Answers the requests of `codex app-server` in order. `turn` prints the messages of the turn.
    fn codex_body(account: &str, turn: &str) -> String {
        format!(
            r#"while read -r line; do
                printf '%s\n' "$line" >> requests
                case "$line" in
                *'"initialize"'*) echo '{{"id":0,"result":{{}}}}' ;;
                *account/read*) echo '{{"id":1,"result":{{"account":{account},"requiresOpenaiAuth":true}}}}' ;;
                *config/read*) echo '{{"id":2,"result":{{"config":{{"mcp_servers":{{"files":{{"command":"x"}}}}}}}}}}' ;;
                *thread/start*) echo '{{"id":3,"result":{{"thread":{{"id":"t1"}}}}}}' ;;
                *turn/start*) echo '{{"id":4,"result":{{}}}}'
                {turn}
                ;;
                esac
            done"#
        )
    }

    async fn codex(body: &str) -> Computer {
        let computer = Computer::new();
        computer.install("codex", body);
        computer.select(AiSource::Codex(Choice::default()), None).await;
        computer
    }

    const PLAN: &str = r#"{"type":"chatgpt"}"#;

    #[tokio::test]
    async fn codex_streams_the_answer_without_the_notes() {
        let turn = r#"
            echo '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"n","phase":"commentary"}}}'
            echo '{"method":"item/agentMessage/delta","params":{"itemId":"n","delta":"I think"}}'
            echo '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"n","phase":"commentary","text":"I think"}}}'
            echo '{"method":"item/started","params":{"item":{"type":"agentMessage","id":"a","phase":null}}}'
            echo '{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"Slow"}}'
            echo '{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"ly"}}'
            echo '{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"a","phase":null,"text":"Slowly"}}}'
            echo '{"id":"s1","method":"item/commandExecution/requestApproval","params":{}}'
            echo '{"method":"turn/completed","params":{"turn":{"status":"completed","error":null}}}'"#;
        let computer = codex(&codex_body(PLAN, turn)).await;
        let (result, pieces) = computer.ask().await;
        assert_eq!(result.unwrap(), "ChatGPT");
        assert_eq!(pieces, ["Slow", "ly"]);

        let requests = std::fs::read_to_string(computer.path().join("requests")).unwrap();
        let requests: Vec<Value> = requests
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let find = |method: &str| &requests.iter().find(|request| request["method"] == method).unwrap()["params"];
        let thread = find("thread/start");
        assert_eq!(thread["ephemeral"], true);
        assert_eq!(thread["sandbox"], "read-only");
        assert_eq!(
            thread["config"]["mcp_servers"],
            json!({ "files": { "enabled": false } })
        );
        assert_eq!(thread["config"]["features"]["shell_tool"], false);
        assert_eq!(find("turn/start")["input"][0]["text"], "第一行\n\"quoted\" $HOME `id`");
    }

    #[tokio::test]
    async fn codex_reports_each_problem() {
        let failed = |info: &str| {
            let turn = format!(
                r#"echo '{{"method":"turn/completed","params":{{"turn":{{"status":"failed","error":{{"message":"secret","codexErrorInfo":{info}}}}}}}}}'"#
            );
            codex_body(PLAN, &turn)
        };
        for (body, code) in [
            (codex_body("null", ""), "notSignedIn"),
            (failed(r#""unauthorized""#), "notSignedIn"),
            (failed(r#""usageLimitExceeded""#), "quota"),
            (failed(r#""serverOverloaded""#), "busy"),
            (failed(r#"{"httpConnectionFailed":{"httpStatusCode":null}}"#), "network"),
            (failed("null"), "programFailed"),
            (
                r#"echo '{"id":1,"error":{"code":-32601,"message":"secret"}}'; sleep 600"#.into(),
                "programOutdated",
            ),
            (
                "echo \"error: unrecognized subcommand 'app-server'\" >&2; exit 2".into(),
                "programOutdated",
            ),
            ("exit 0".into(), "programFailed"),
        ] {
            let error = codex(&body).await.ask().await.0.unwrap_err();
            assert_eq!(error.code, code, "{body}");
            assert!(!error.message.contains("secret"));
        }
    }

    fn choice(model: &str, effort: &str) -> Choice {
        Choice {
            model: Some(model.into()),
            effort: Some(effort.into()),
        }
    }

    /// Keeps the arguments, and answers.
    const ARGUMENTS: &str = r#"cat > /dev/null; printf '%s\n' "$@" > arguments
        echo '{"type":"result","is_error":false,"result":"Yes"}'"#;

    #[tokio::test]
    async fn claude_gets_the_chosen_model_only_for_questions() {
        let computer = claude(ARGUMENTS).await;
        let arguments = || std::fs::read_to_string(computer.path().join("arguments")).unwrap();
        computer.ask().await.0.unwrap();
        assert!(!arguments().contains("--model") && !arguments().contains("--effort"));

        computer.select(AiSource::Claude(choice("fable", "xhigh")), None).await;
        computer.ask().await.0.unwrap();
        assert!(arguments().contains("--model\nfable\n--effort\nxhigh\n"));

        let prompt = Prompt {
            system: "Rules".into(),
            user: "Text".into(),
        };
        answer_in_background(&computer.app, prompt).await.unwrap();
        assert!(arguments().contains("--model\nsonnet\n"));
        assert!(!arguments().contains("fable") && !arguments().contains("--effort"));
    }

    #[tokio::test]
    async fn codex_gets_the_chosen_model_only_for_questions() {
        let turn = r#"
            echo '{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"Yes"}}'
            echo '{"method":"turn/completed","params":{"turn":{"status":"completed","error":null}}}'"#;
        let computer = codex(&codex_body(PLAN, turn)).await;
        let requests = || {
            let path = computer.path().join("requests");
            let text = std::fs::read_to_string(&path).unwrap();
            std::fs::remove_file(path).unwrap();
            let find = |method: &str| {
                let mut lines = text.lines().map(|line| serde_json::from_str::<Value>(line).unwrap());
                lines.find(|request| request["method"] == method).unwrap()["params"].clone()
            };
            let (thread, turn) = (find("thread/start"), find("turn/start"));
            (thread.get("model").cloned(), turn.get("effort").cloned())
        };
        computer.ask().await.0.unwrap();
        assert_eq!(requests(), (None, None));
        computer.select(AiSource::Codex(choice("gpt-a", "low")), None).await;
        computer.ask().await.0.unwrap();
        assert_eq!(requests(), (Some(json!("gpt-a")), Some(json!("low"))));
        let prompt = Prompt {
            system: "Rules".into(),
            user: "Text".into(),
        };
        answer_in_background(&computer.app, prompt).await.unwrap();
        assert_eq!(requests(), (None, None));
    }

    #[tokio::test]
    async fn the_programs_tell_their_models() {
        let computer = Computer::new();
        let models = async |computer: &Computer| computer.app.call("ai.models", json!({})).await.unwrap();
        assert_eq!(models(&computer).await, json!({ "claude": [], "codex": [], "agy": [] }));

        let computer = Computer::new();
        computer.install(
            "claude",
            r#"read -r line; echo '{"type":"system"}'
            echo '{"type":"control_response","response":{"response":{"models":[
                {"value":"default","resolvedModel":"claude-b-2","displayName":"Default"},
                {"value":"a","resolvedModel":"claude-a-1","displayName":"A 1"},
                {"value":"b","resolvedModel":"claude-b-2","displayName":"Opus 5.5","supportedEffortLevels":["low","new","medium","max"]}
            ]}}}' | tr -d '\n'; echo"#,
        );
        computer.install(
            "codex",
            r#"while read -r line; do case "$line" in
                *config/read*) echo '{"id":2,"result":{"config":{"model":"gpt-b","model_reasoning_effort":"high"}}}' ;;
                *model/list*) echo '{"id":5,"result":{"data":[
                    {"model":"gpt-a","displayName":"GPT-A","isDefault":true,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"ultra"}]},
                    {"model":"gpt-b","displayName":"GPT-B","supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"low"}]}
                ]}}' | tr -d '\n'; echo ;;
            esac; done"#,
        );
        let expected = json!({
            "claude": [
                { "id": "a", "fullName": "claude-a-1", "name": "A 1", "isDefault": false, "efforts": [] },
                { "id": "b", "fullName": "claude-b-2", "name": "Opus 5.5", "isDefault": true, "efforts": ["low", "medium", "max"], "effort": "medium" },
            ],
            "codex": [
                { "id": "gpt-a", "name": "GPT-A", "isDefault": false, "efforts": ["low"], "effort": "low" },
                { "id": "gpt-b", "name": "GPT-B", "isDefault": true, "efforts": ["low", "high"], "effort": "high" },
            ],
            "agy": [],
        });
        assert_eq!(models(&computer).await, expected);
        // The second call does not start the programs again.
        computer.install("claude", "exit 1");
        assert_eq!(models(&computer).await, expected);

        // The menu shows the default model and level, so the program gets them.
        computer.install("claude", ARGUMENTS);
        computer.select(AiSource::Claude(Choice::default()), None).await;
        computer.ask().await.0.unwrap();
        let arguments = std::fs::read_to_string(computer.path().join("arguments")).unwrap();
        assert!(arguments.contains("--model\nb\n--effort\nmedium\n"));
    }

    #[tokio::test]
    async fn the_public_list_adds_the_models_that_an_old_claude_does_not_know() {
        const OLD: &str = r#"read -r line
            echo '{"type":"control_response","response":{"response":{"models":[{"value":"default","resolvedModel":"claude-opus-5-5"},{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","supportedEffortLevels":["low","medium"]}]}}}'"#;
        let old = json!({ "id": "opus", "fullName": "claude-opus-5-5", "name": "Opus 5.5", "isDefault": true, "efforts": ["low", "medium"], "effort": "medium" });
        let new = json!({ "id": "claude-opus-5-6", "name": "Opus 5.6", "isDefault": false, "efforts": ["low", "medium"], "effort": "medium" });
        let public = r#"{"data":[{"id":"anthropic/claude-opus-5.6"},{"id":"other/model-1"}]}"#;
        let unknown = json!([{ "name": "Claude", "isDefault": true, "efforts": [] }]);
        for (status, reply, program, expected, asked) in [
            (200, public, Some(OLD), json!([new, old]), 1),
            (500, public, Some(OLD), json!([old]), 1),
            (200, "<html>", Some(OLD), json!([old]), 1),
            // Without a list of the program there is nothing to add, so nothing goes out.
            (200, public, Some("exit 1"), unknown, 0),
            (200, public, None, json!([]), 0),
        ] {
            let (address, requests) = server(status, reply).await;
            let computer = Computer::new();
            computer.app.use_stand_ins(StandIns {
                programs: Some(computer.path().into()),
                public_models: Some(address),
                ..StandIns::default()
            });
            if let Some(program) = program {
                computer.install("claude", program);
            }
            let models = computer.app.call("ai.models", json!({})).await.unwrap();
            assert_eq!(models["claude"], expected, "{status} {reply} {program:?}");
            assert_eq!(requests.lock().unwrap().len(), asked, "{program:?}");
        }
    }

    #[tokio::test]
    async fn a_program_without_a_list_can_still_answer() {
        let computer = claude("exit 1").await;
        let models = computer.app.call("ai.models", json!({})).await.unwrap();
        assert_eq!(
            models["claude"],
            json!([{ "name": "Claude", "isDefault": true, "efforts": [] }])
        );
    }

    #[tokio::test]
    async fn one_failed_program_does_not_drop_the_other_cached_models() {
        let computer = Computer::new();
        computer.install(
            "claude",
            r#"read -r line
            echo '{"type":"control_response","response":{"response":{"models":[
                {"value":"default","resolvedModel":"claude-b-2","displayName":"Default"},
                {"value":"b","resolvedModel":"claude-b-2","displayName":"Opus 5.5","supportedEffortLevels":["low","medium"]}
            ]}}}' | tr -d '\n'; echo"#,
        );
        computer.install("codex", "exit 1");
        let first = computer.app.call("ai.models", json!({})).await.unwrap();
        assert_eq!(first["claude"][0]["id"], json!("b"));
        assert_eq!(
            first["codex"],
            json!([{ "name": "ChatGPT", "isDefault": true, "efforts": [] }])
        );

        // Claude stays cached even though codex failed on the first call.
        computer.install("claude", "exit 1");
        let second = computer.app.call("ai.models", json!({})).await.unwrap();
        assert_eq!(second["claude"], first["claude"]);
    }

    /// Answers `agy`. The body prints the messages after the question.
    fn agy_body(answer: &str) -> String {
        format!(
            r#"here=$OLDPWD
            printf '%s\n' "$*" >> calls
            case "$1" in
            models) printf 'Fetching...\ngem-4-neon-high\tGem Neon (High)\ngem-4-neon-low\tGem Neon (Low)\npro-orchestrator\tPro\nclaude-x-5-5-medium\tClaude X 5.5 (Medium)\n' ;;
            -p=/model) echo '{{"status":"SUCCESS","command":{{"data":{{"id":"gem-4-neon-high"}}}}}}' ;;
            conversations) touch cleaning; sleep 0.3; rm "$PWD/saved" ;;
            *)
                cp "$here/.agents/agents/paige.md" agent
                printf '%s\n' "$@" > arguments
                mkdir -p brain/{ID}; touch saved
                echo 'warning: x'
                echo '{{"event":"init","conversation_id":"{ID}","init":{{"tools":[]}}}}'
                cat > question
                {answer}
                ;;
            esac"#
        )
    }

    const ID: &str = "00000000-0000-4000-8000-000000000001";
    const AGY_ANSWER: &str = r#"
        echo '{"event":"step_update","step_update":{"step_type":"user_input","text_delta":"no"}}'
        echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"慢慢"}}'
        echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"读"}}'
        echo '{"event":"result","result":{"status":"SUCCESS","response":"慢慢读"}}'"#;

    async fn agy(answer: &str) -> Computer {
        let computer = Computer::new();
        computer.install("agy", &agy_body(answer));
        computer.select(AiSource::Agy(Choice::default()), None).await;
        computer
    }

    /// The record goes in the background.
    async fn no_record(computer: &Computer) {
        let limit = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while computer.path().join("saved").exists() || computer.path().join("brain").join(ID).exists() {
            assert!(std::time::Instant::now() < limit, "the record of agy stays");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn agy_answers_without_tools_and_leaves_no_record() {
        let computer = agy(AGY_ANSWER).await;
        let (result, pieces) = computer.ask().await;
        assert_eq!(result.unwrap(), "Antigravity");
        assert_eq!(pieces, ["慢慢", "读"]);
        let read = |name: &str| std::fs::read_to_string(computer.path().join(name)).unwrap();
        let question: Value = serde_json::from_str(&read("question")).unwrap();
        assert_eq!(question["message"]["content"], "第一行\n\"quoted\" $HOME `id`");
        assert!(
            read("agent").ends_with("---\nRules")
                && read("agent").contains("\ntools: []\nexcludeDefaultComponents: true\n")
        );
        let arguments = read("arguments");
        assert!(!arguments.contains("第一行") && !arguments.contains("Rules") && !arguments.contains("--model"));
        for action in ["command", "read_file", "write_file", "read_url", "execute_url", "mcp"] {
            assert!(arguments.contains(&format!("\"{action}(*)\"")), "{action}");
        }
        no_record(&computer).await;
        assert!(read("calls").contains(&format!("conversations clean --yes {ID}\n")));
    }

    #[tokio::test]
    async fn agy_leaves_no_record_after_a_stop() {
        let computer = agy("sleep 600").await;
        let asked = computer.path().join("question");
        tokio::select! {
            _ = computer.ask() => panic!("there is no answer"),
            () = async { while !asked.exists() { tokio::time::sleep(std::time::Duration::from_millis(20)).await } } => {}
        }
        no_record(&computer).await;
    }

    #[tokio::test]
    async fn agy_leaves_no_record_after_a_stop_during_the_removal() {
        let computer = agy(AGY_ANSWER).await;
        let cleaning = computer.path().join("cleaning");
        tokio::select! {
            _ = computer.ask() => panic!("the removal is not at its end"),
            () = async { while !cleaning.exists() { tokio::time::sleep(std::time::Duration::from_millis(20)).await } } => {}
        }
        no_record(&computer).await;
    }

    #[tokio::test]
    async fn agy_gets_the_chosen_model_only_for_questions() {
        let computer = agy(AGY_ANSWER).await;
        let arguments = || std::fs::read_to_string(computer.path().join("arguments")).unwrap();
        let models = computer.app.call("ai.models", json!({})).await.unwrap();
        assert_eq!(
            models["agy"],
            json!([
                { "id": "gem-4-neon", "name": "Gem Neon", "isDefault": true, "efforts": ["low", "high"], "effort": "high" },
                { "id": "claude-x-5-5", "name": "Claude X 5.5", "isDefault": false, "efforts": ["medium"], "effort": "medium" },
            ])
        );
        computer.ask().await.0.unwrap();
        assert!(arguments().contains("--model\ngem-4-neon\n--effort\nhigh\n"));
        computer
            .select(AiSource::Agy(choice("claude-x-5-5", "medium")), None)
            .await;
        computer.ask().await.0.unwrap();
        assert!(arguments().contains("--model\nclaude-x-5-5\n--effort\nmedium\n"));
        let prompt = Prompt {
            system: "Rules".into(),
            user: "Text".into(),
        };
        answer_in_background(&computer.app, prompt).await.unwrap();
        assert!(!arguments().contains("--model") && arguments().contains("--effort\nlow\n"));
    }

    #[tokio::test]
    async fn agy_reports_each_problem() {
        let error = |text: &str| {
            format!(r#"echo '{{"event":"result","result":{{"status":"ERROR","error":"secret {text}"}}}}'; exit 1"#)
        };
        for (answer, code) in [
            (error("authentication failed or timed out"), "notSignedIn"),
            (error("RESOURCE_EXHAUSTED (code 429)"), "quota"),
            (error("invalid model selection"), "modelNotFound"),
            (error("503 UNAVAILABLE"), "busy"),
            (error("x"), "programFailed"),
            (
                "echo 'flags provided but not defined: -agent' >&2; exit 2".into(),
                "programOutdated",
            ),
            ("exit 3".into(), "programFailed"),
        ] {
            let error = agy(&answer).await.ask().await.0.unwrap_err();
            assert_eq!(error.code, code, "{answer}");
            assert!(!error.message.contains("secret"));
        }
        // An ID that is not complete could delete other conversations, so nothing goes out.
        let computer = Computer::new();
        computer.install(
            "agy",
            r#"echo '{"event":"init","conversation_id":"--all"}'; cat > question"#,
        );
        computer.select(AiSource::Agy(Choice::default()), None).await;
        assert_eq!(computer.code().await, "programOutdated");
        assert!(
            std::fs::read_to_string(computer.path().join("question"))
                .unwrap_or_default()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_choice_stays_for_each_source_and_cannot_be_an_option() {
        let computer = Computer::new();
        let app = &computer.app;
        // An older app saved a source without a choice.
        app.store()
            .unwrap()
            .set_local("ai.source", &json!({ "type": "claude" }))
            .unwrap();
        computer.select(AiSource::Codex(choice("gpt-a", "low")), None).await;
        computer.select(AiSource::Claude(choice("opus[1m]", "max")), None).await;
        let found = serde_json::to_value(sources(app).await.unwrap()).unwrap();
        let (codex, claude) = (
            json!({ "type": "codex", "model": "gpt-a", "effort": "low" }),
            json!({ "type": "claude", "model": "opus[1m]", "effort": "max" }),
        );
        assert_eq!(found["selected"], claude);
        assert_eq!(found["recent"], json!([codex, claude]));

        for (model, effort, code) in [
            ("--settings", "low", "badModel"),
            ("", "low", "badModel"),
            ("a b", "low", "badModel"),
            ("opus", "ultra", "badEffort"),
        ] {
            let error = select(app, Some(AiSource::Claude(choice(model, effort))), None, false).await;
            assert_eq!(error.unwrap_err().code, code, "{model} {effort}");
        }
    }
}

type Request = (Uri, HeaderMap, Value);

/// A server that gives the same reply to each request. Returns its address and the requests.
async fn server(status: u16, reply: &str) -> (String, Arc<Mutex<Vec<Request>>>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let (reply, seen) = (reply.to_string(), requests.clone());
    let router = Router::new().fallback(move |uri: Uri, headers: HeaderMap, body: String| {
        let body = serde_json::from_str(&body).unwrap_or_default();
        seen.lock().unwrap().push((uri, headers, body));
        let location = [("location", "https://example.com/")];
        let reply = (StatusCode::from_u16(status).unwrap(), location, reply.clone()).into_response();
        async move { reply }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    (address, requests)
}

async fn anthropic(status: u16, reply: &str) -> (Computer, Arc<Mutex<Vec<Request>>>) {
    let (address, requests) = server(status, reply).await;
    let computer = Computer::new();
    computer.app.use_stand_ins(StandIns {
        anthropic: Some(address),
        ..StandIns::default()
    });
    let model = "claude-opus-5-6".into();
    computer.select(AiSource::Anthropic { model }, Some(" key-1 \n")).await;
    (computer, requests)
}

async fn openai(status: u16, reply: &str) -> (Computer, Arc<Mutex<Vec<Request>>>) {
    let (address, requests) = server(status, reply).await;
    let computer = Computer::new();
    let source = AiSource::Openai {
        base_url: format!("{address}/v1/"),
        model: "small".into(),
    };
    computer.select(source, Some("key-2")).await;
    (computer, requests)
}

#[tokio::test]
async fn anthropic_streams_an_answer() {
    let reply = concat!(
        "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
        "event: ping\ndata: {\"type\":\"ping\"}\n\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"慢\"}}\r\n\r\n",
        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"读\"}}\n\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );
    let (computer, requests) = anthropic(200, reply).await;
    let (result, pieces) = computer.ask().await;
    assert_eq!(result.unwrap(), "Claude API");
    assert_eq!(pieces, ["慢", "读"]);
    let tested = computer.app.call("ai.test", json!({})).await.unwrap();
    assert_eq!(tested, json!({ "name": "Claude API" }));
    let requests = requests.lock().unwrap();
    let (uri, headers, body) = &requests[0];
    assert_eq!(uri.path(), "/v1/messages");
    assert_eq!(headers["x-api-key"], "key-1");
    assert_eq!(headers["anthropic-version"], "2026-10-21");
    assert_eq!(body["system"], "Rules");
    assert!(body.get("tools").is_none() && body.get("temperature").is_none());
}

#[tokio::test]
async fn anthropic_reports_each_problem() {
    for (status, reply, code) in [
        (
            401,
            r#"{"error":{"type":"authentication_error","message":"secret"}}"#,
            "badKey",
        ),
        (402, r#"{"error":{"type":"billing_error"}}"#, "quota"),
        (404, r#"{"error":{"type":"not_found_error"}}"#, "modelNotFound"),
        (413, "<html>", "tooLong"),
        (429, r#"{"error":{"type":"rate_limit_error"}}"#, "busy"),
        (
            429,
            r#"{"error":{"type":"rate_limit_error","details":{"error_code":"enforced_spend_limit_reached"}}}"#,
            "quota",
        ),
        (529, "", "busy"),
        (
            400,
            r#"{"error":{"type":"invalid_request_error","message":"secret"}}"#,
            "rejected",
        ),
        (307, "", "rejected"),
        (
            200,
            "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}\n\n",
            "busy",
        ),
        (
            200,
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\n",
            "refused",
        ),
        (200, "data: {broken\n\n", "badAnswer"),
        (200, "data: {\"type\":\"message_start\"}\n\n", "network"),
        (200, "data: {\"type\":\"message_stop\"}\n\n", "emptyAnswer"),
    ] {
        let (computer, requests) = anthropic(status, reply).await;
        let error = computer.ask().await.0.unwrap_err();
        assert_eq!(error.code, code, "{status} {reply}");
        assert!(!error.message.contains("secret") && !error.message.contains("key-1"));
        assert_eq!(requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn a_compatible_server_streams_an_answer() {
    let reply = concat!(
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"Slow\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"ly\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{}}\n\ndata: [DONE]\n\n",
    );
    let (computer, requests) = openai(200, reply).await;
    let (result, pieces) = computer.ask().await;
    assert_eq!(result.unwrap(), "127.0.0.1");
    assert_eq!(pieces, ["Slow", "ly"]);
    let requests = requests.lock().unwrap();
    let (uri, headers, body) = &requests[0];
    assert_eq!(uri.path(), "/v1/chat/completions");
    assert_eq!(headers["authorization"], "Bearer key-2");
    assert_eq!(body["messages"][0], json!({ "role": "system", "content": "Rules" }));
}

#[tokio::test]
async fn a_compatible_server_reports_each_problem() {
    for (status, reply, code) in [
        (401, r#"{"error":{"code":"invalid_api_key"}}"#, "badKey"),
        (401, "[]", "badKey"),
        (
            400,
            r#"[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]"#,
            "badKey",
        ),
        (
            429,
            r#"{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}"#,
            "quota",
        ),
        (429, r#"{"error":{"type":"requests"}}"#, "busy"),
        (400, r#"{"error":{"code":"context_length_exceeded"}}"#, "tooLong"),
        (200, "data: {\"error\":{\"message\":\"x\"}}\n\n", "rejected"),
        (
            200,
            "data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n",
            "network",
        ),
        (
            200,
            "data: {\"choices\":[{\"finish_reason\":\"content_filter\"}]}\n\n",
            "refused",
        ),
    ] {
        let (computer, _) = openai(status, reply).await;
        assert_eq!(computer.code().await, code, "{status} {reply}");
    }
}

#[tokio::test]
async fn a_new_address_does_not_get_the_old_key() {
    let (computer, _) = openai(200, "data: [DONE]\n\n").await;
    let (address, requests) = server(200, "data: [DONE]\n\n").await;
    let source = AiSource::Openai {
        base_url: address,
        model: "small".into(),
    };
    computer.select(source, None).await;
    assert_eq!(computer.code().await, "emptyAnswer");
    assert!(!requests.lock().unwrap()[0].1.contains_key("authorization"));
}

#[tokio::test]
async fn a_server_that_is_not_there_is_a_network_problem() {
    let computer = Computer::new();
    let source = AiSource::Openai {
        base_url: "http://127.0.0.1:9".into(),
        model: "small".into(),
    };
    computer.select(source, None).await;
    assert_eq!(computer.code().await, "network");
    let model = "claude-opus-5-6".into();
    computer.select(AiSource::Anthropic { model }, None).await;
    assert_eq!(computer.code().await, "noKey");
}

/// Each service keeps its own model, so the user can change between them.
#[tokio::test]
async fn each_service_keeps_its_choice() {
    let computer = Computer::new();
    let api = |base_url: &str, model: &str| AiSource::Openai {
        base_url: base_url.into(),
        model: model.into(),
    };
    for source in [
        api("https://a.example/v1", "one"),
        api("https://b.example/v1", "two"),
        api("https://a.example/v1", "three"),
    ] {
        computer.select(source, Some("k")).await;
    }
    let found = serde_json::to_value(sources(&computer.app).await.unwrap()).unwrap();
    let models: Vec<&Value> = found["recent"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| &one["model"])
        .collect();
    assert_eq!(models, ["two", "three"]);
}

#[tokio::test]
async fn a_service_tells_its_models() {
    let reply = r#"{"data":[{"id":"models/gem-1"},{"id":"small"},{"id":""},{"name":"x"}]}"#;
    let (computer, requests) = openai(200, reply).await;
    let app = &computer.app;
    let base = sources_of(app).await["selected"]["baseUrl"].clone();
    let source = json!({ "type": "openai", "baseUrl": base, "model": "" });
    for (key, header) in [(None, "Bearer key-2"), (Some(" new "), "Bearer new")] {
        let models = app
            .call("ai.apiModels", json!({ "source": source, "key": key }))
            .await
            .unwrap();
        assert_eq!(models, json!(["gem-1", "small"]));
        let (uri, headers, _) = requests.lock().unwrap().pop().unwrap();
        assert_eq!(
            (uri.path(), headers["authorization"].to_str().unwrap()),
            ("/v1/models", header)
        );
    }
    // A look at the list saves nothing.
    app.call("ai.select", json!({ "source": null })).await.unwrap();
    let (server, seen) = server(200, reply).await;
    let other = json!({ "type": "openai", "baseUrl": server, "model": "" });
    app.call("ai.apiModels", json!({ "source": other, "key": "k" }))
        .await
        .unwrap();
    assert_eq!(sources_of(app).await["keys"].as_array().unwrap().len(), 1);
    // The saved key of the other server does not go to this one.
    app.call("ai.apiModels", json!({ "source": other })).await.unwrap();
    assert!(!seen.lock().unwrap()[1].1.contains_key("authorization"));

    let (computer, requests) = anthropic(200, r#"{"data":[{"id":"claude-a"}]}"#).await;
    let source = json!({ "type": "anthropic", "model": "" });
    let models = computer
        .app
        .call("ai.apiModels", json!({ "source": source }))
        .await
        .unwrap();
    assert_eq!(models, json!(["claude-a"]));
    assert_eq!(requests.lock().unwrap()[0].1["x-api-key"], "key-1");

    for (status, reply, code) in [
        (401, "{}", "badKey"),
        (200, "<html>", "badAnswer"),
        (404, "", "modelNotFound"),
    ] {
        let (computer, _) = openai(status, reply).await;
        let source = sources_of(&computer.app).await["selected"].clone();
        let error = computer
            .app
            .call("ai.apiModels", json!({ "source": source }))
            .await
            .unwrap_err();
        assert_eq!(error.code, code, "{status} {reply}");
    }
    for (source, code) in [
        (
            json!({ "type": "openai", "baseUrl": "http://api.example.com", "model": "" }),
            "badAddress",
        ),
        (json!({ "type": "claude" }), "badRequest"),
    ] {
        let error = computer
            .app
            .call("ai.apiModels", json!({ "source": source }))
            .await
            .unwrap_err();
        assert_eq!(error.code, code);
    }
}

async fn sources_of(app: &App) -> Value {
    serde_json::to_value(sources(app).await.unwrap()).unwrap()
}

#[tokio::test]
async fn a_phone_answers_with_its_own_key_but_runs_no_program() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        device_name: "Test phone".into(),
        computer: false,
        key_store: false,
    })
    .unwrap();
    open_for_test(&app).unwrap();
    for source in [
        AiSource::Claude(Choice::default()),
        AiSource::Codex(Choice::default()),
        AiSource::Agy(Choice::default()),
    ] {
        let error = select(&app, Some(source), None, false).await.unwrap_err();
        assert_eq!(error.code, "notComputer");
    }
    let reply = "data: {\"choices\":[{\"delta\":{\"content\":\"Yes\"},\"finish_reason\":\"stop\"}]}\n\n";
    let (base_url, requests) = server(200, reply).await;
    let source = AiSource::Openai {
        base_url,
        model: "small".into(),
    };
    // Another device cannot choose for the phone.
    let error = select_offered(&app, source.clone()).await.unwrap_err();
    assert_eq!(error.code, "notComputer");

    select(&app, Some(source), Some("key".into()), false).await.unwrap();
    assert_eq!(
        app.call("ai.test", json!({})).await.unwrap(),
        json!({ "name": "127.0.0.1" })
    );
    assert_eq!(requests.lock().unwrap()[0].1["authorization"], "Bearer key");
    assert_eq!(app.call("ai.route", json!({})).await.unwrap()["via"], "local");
    // The work on a whole book still needs a computer.
    let route = app.call("ai.route", json!({ "wholeBook": true })).await.unwrap();
    assert_eq!(route, json!({ "via": "none" }));
}

#[tokio::test]
async fn only_a_service_that_the_user_shares_gets_a_record() {
    let computer = Computer::new();
    let app = &computer.app;
    let source = |base_url: &str| AiSource::Openai {
        base_url: base_url.into(),
        model: "m".into(),
    };

    // An older app saved this key and promised that it stays here.
    let public = source("https://api.example.com/v1");
    let id = "ai.openai.https://api.example.com";
    app.secrets().unwrap().set(id, "old").await.unwrap();
    select(app, Some(public.clone()), None, false).await.unwrap();
    assert!(app.store().unwrap().get::<Value>("aiService", id).unwrap().is_none());
    // The end of a key on another device does not reach it.
    app.delete("aiService", id).unwrap();
    super::shared::apply(app).await.unwrap();
    assert_eq!(app.secrets().unwrap().get(id).await.unwrap().as_deref(), Some("old"));
    assert_eq!(
        sources_of(app).await["selected"]["baseUrl"],
        "https://api.example.com/v1"
    );

    select(app, Some(public), None, true).await.unwrap();
    let record = app.store().unwrap().get::<Value>("aiService", id).unwrap().unwrap();
    assert!(record["key"].is_string(), "{record}");

    // Another device cannot reach these.
    for address in ["http://127.0.0.1:9/v1", "http://localhost:9/v1", "http://[::1]:9/v1"] {
        select(app, Some(source(address)), Some("key".into()), true)
            .await
            .unwrap();
    }
    select(app, Some(AiSource::Claude(Choice::default())), None, true)
        .await
        .unwrap();
    assert_eq!(app.store().unwrap().list::<Value>("aiService").unwrap().len(), 1);
}

#[tokio::test]
async fn a_wrong_record_of_a_service_does_nothing() {
    let computer = Computer::new();
    let app = &computer.app;
    let service = |url: &str| json!({ "source": { "type": "openai", "baseUrl": url, "model": "m" } });
    for (id, data) in [
        ("ai.anthropic", service("http://192.168.1.2/v1")),
        ("ai.openai.http://api.example.com", service("http://api.example.com/v1")),
        ("ai.openai.http://127.0.0.1", service("http://127.0.0.1/v1")),
        ("session", json!({ "source": { "type": "claude" } })),
        ("ai.anthropic", json!(null)),
    ] {
        app.put("aiService", id, &data).unwrap();
        assert!(super::shared::apply(app).await.unwrap().is_empty());
    }
    assert_eq!(sources_of(app).await["recent"], json!([]));
    // A server in the local network needs no key.
    app.put(
        "aiService",
        "ai.openai.http://192.168.1.2",
        &service("http://192.168.1.2/v1"),
    )
    .unwrap();
    super::shared::apply(app).await.unwrap();
    assert_eq!(sources_of(app).await["recent"][0]["baseUrl"], "http://192.168.1.2/v1");
}

/// Two devices could have changed the record, and the app could have stopped between two steps.
#[tokio::test]
async fn a_shared_key_survives_a_stop_and_an_older_record() {
    let computer = Computer::new();
    let app = &computer.app;
    let store = app.store().unwrap();
    let id = "ai.openai.https://api.example.com";
    let source = AiSource::Openai {
        base_url: "https://api.example.com/v1".into(),
        model: "m".into(),
    };
    let record = || store.get::<Value>("aiService", id).unwrap().unwrap();
    let foreign = |stamp: &str| json!({ "source": { "type": "openai", "baseUrl": "https://api.example.com/v1", "model": "m" }, "key": stamp });

    // A key from an older app is shared, also if there is a key of another device that did not arrive.
    app.secrets().unwrap().set(id, "own").await.unwrap();
    let far = format!("{:012x}{:016x}", u64::MAX >> 20, 1);
    app.put("aiService", id, &foreign(&far)).unwrap();
    select(app, Some(source.clone()), None, true).await.unwrap();
    let stamp = record()["key"].as_str().unwrap().to_string();
    assert!(stamp > far);
    assert!(super::shared::apply(app).await.unwrap().is_empty());

    // The app stopped after the new key and before its stamp. The devices agree again on the key of the record.
    let stamps = json!({ id: stamp });
    store.set_local("ai.shared", &json!({})).unwrap();
    let missing = super::shared::apply(app).await.unwrap();
    assert_eq!(missing.len(), 1);
    super::shared::save_key(app, &missing[0], "own").await.unwrap();
    assert_eq!(store.local::<Value>("ai.shared").unwrap(), Some(stamps));

    // The app stopped after the end of the record and before the end of the key.
    app.delete("aiService", id).unwrap();
    super::shared::apply(app).await.unwrap();
    assert_eq!(app.secrets().unwrap().get(id).await.unwrap(), None);
    assert_eq!(sources_of(app).await["selected"], Value::Null);
}

#[tokio::test]
async fn a_phone_uses_a_saved_api_until_the_user_stops_it() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        device_name: "Test phone".into(),
        computer: false,
        key_store: false,
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let api = |host: &str| AiSource::Openai {
        base_url: format!("https://{host}/v1"),
        model: "m".into(),
    };
    for host in ["a.example", "b.example"] {
        select(&app, Some(api(host)), Some("key".into()), false).await.unwrap();
    }
    // An older app saved "my computer" as no choice.
    app.store().unwrap().set_local(SELECTED, &None::<AiSource>).unwrap();
    assert_eq!(selected(&app).unwrap(), Some(api("b.example")));

    // Without the key, the other saved service follows, and the interface hears about it.
    let mut events = app.subscribe();
    delete_key(&app, "ai.openai.https://b.example").await.unwrap();
    assert_eq!(selected(&app).unwrap(), Some(api("a.example")));
    // The end of the shared record has its own event.
    let mut names = std::iter::from_fn(|| events.try_recv().ok().map(|event| event.name));
    assert!(names.any(|name| name == "ai.selected"));

    // The user chose the service that is gone, not this one.
    let first = async || sources_of(&app).await["phoneFirst"] == true;
    let choose = json!({ "source": api("a.example"), "phoneFirst": true });
    app.call("ai.select", choose.clone()).await.unwrap();
    assert!(first().await);
    select(&app, Some(api("b.example")), Some("key".into()), false)
        .await
        .unwrap();
    assert!(first().await, "the settings do not change who answers first");
    delete_key(&app, "ai.openai.https://b.example").await.unwrap();
    assert!(!first().await);

    app.call("ai.select", choose).await.unwrap();
    app.call("ai.computerFirst", json!({})).await.unwrap();
    assert!(!first().await);
    assert_eq!(selected(&app).unwrap(), Some(api("a.example")));

    // Another device deletes the shared key. The other saved service follows, but the user did not choose that one.
    let shared = json!({ "source": api("b.example"), "key": "key", "phoneFirst": true });
    app.call("ai.select", shared).await.unwrap();
    assert!(first().await);
    app.delete("aiService", "ai.openai.https://b.example").unwrap();
    super::shared::apply(&app).await.unwrap();
    assert_eq!(selected(&app).unwrap(), Some(api("a.example")));
    assert!(!first().await);

    select(&app, None, None, false).await.unwrap();
    assert_eq!(selected(&app).unwrap(), None);
    // The key stays until the user deletes it.
    assert_eq!(sources_of(&app).await["keys"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_phone_does_not_use_a_service_of_another_device_by_itself() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        device_name: "Test phone".into(),
        computer: false,
        key_store: false,
    })
    .unwrap();
    open_for_test(&app).unwrap();
    // A server in the local network needs no key, so the service is ready at once.
    let source = AiSource::Openai {
        base_url: "http://192.168.1.2/v1".into(),
        model: "m".into(),
    };
    let data = json!({ "source": { "type": "openai", "baseUrl": "http://192.168.1.2/v1", "model": "m" } });
    app.put("aiService", "ai.openai.http://192.168.1.2", &data).unwrap();
    super::shared::apply(&app).await.unwrap();
    assert_eq!(sources_of(&app).await["recent"].as_array().unwrap().len(), 1);
    assert_eq!(selected(&app).unwrap(), None);

    select(&app, Some(source.clone()), None, true).await.unwrap();
    super::shared::apply(&app).await.unwrap();
    assert_eq!(selected(&app).unwrap(), Some(source));

    // After the user stops the API, the next sync lists the service again, but does not use it.
    select(&app, None, None, false).await.unwrap();
    super::shared::apply(&app).await.unwrap();
    assert_eq!(sources_of(&app).await["recent"].as_array().unwrap().len(), 1);
    assert_eq!(selected(&app).unwrap(), None);
}
