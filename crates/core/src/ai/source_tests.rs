//! Every source against stand-in programs and servers. No test uses a real account.

use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::IntoResponse;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::source::{AiSource, delete_key, select, sources};
use super::{Prompt, answer_locally};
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
            server: "http://127.0.0.1:9".into(),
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
        select(&self.app, Some(source), key.map(Into::into)).await.unwrap();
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
    computer.select(AiSource::Claude, None).await;
    assert_eq!(computer.code().await, "programMissing");
    computer.select(AiSource::Codex, None).await;
    assert_eq!(computer.code().await, "programMissing");
    let found = serde_json::to_value(sources(&computer.app).await.unwrap()).unwrap();
    assert_eq!(
        found,
        json!({ "computer": true, "claude": false, "codex": false, "selected": { "type": "codex" }, "hasKey": false, "keys": [] })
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
        computer.select(AiSource::Claude, None).await;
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
        computer.select(AiSource::Codex, None).await;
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

#[tokio::test]
async fn a_phone_cannot_select_a_source() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        server: String::new(),
        device_name: "Test phone".into(),
        computer: false,
        key_store: false,
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let error = select(&app, Some(AiSource::Claude), None).await.unwrap_err();
    assert_eq!(error.code, "notComputer");
}
