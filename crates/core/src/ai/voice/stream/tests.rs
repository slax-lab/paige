//! Local WebSocket endpoints and synthetic 16-bit audio. No cloud accounts.
use super::*;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_websockets::ServerBuilder;

const ID: &str = "abcd1234abcd1234abcd1234abcd1234";
const KEY: &str = r#"{"app":"123456","access":"demoId","secret":"example-secret"}"#;

#[tokio::test]
async fn voice_cancellation_during_key_lookup_prevents_a_late_start() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(crate::Config {
        data: directory.path().into(),
        key_store: false,
        ..Default::default()
    })
    .unwrap();
    crate::open_for_test(&app).unwrap();
    let change = json!({"provider":"doubao","enabled":true,"key":"example-key"});
    app.call("ai.setVoice", change).await.unwrap();

    // Keep the key lookup pending until the app cancels the recording.
    let guard = app.ai().voice_settings.lock().await;
    let mut pending = std::pin::pin!(app.call("ai.startVoice", json!({"provider":"doubao"})));
    assert!(futures_util::poll!(&mut pending).is_pending());
    app.ai().voice.cancel(None);
    drop(guard);
    assert_eq!(pending.await.unwrap_err().code, "cancelled");
}

fn chunk(last: bool) -> Chunk {
    Chunk {
        id: ID.into(),
        audio: BASE64_STANDARD.encode([1, 2, 3, 4]),
        last,
    }
}

fn doubao_response(text: &str, last: bool) -> Message {
    let payload = json!({"result":{"text":text}}).to_string();
    let mut frame = vec![0x11, if last { 0x93 } else { 0x91 }, 0x10, 0];
    frame.extend_from_slice(&(if last { -2i32 } else { 1i32 }).to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload.as_bytes());
    Message::binary(frame)
}

fn response(provider: Provider, text: &str, last: bool) -> Message {
    let data = match provider {
        Provider::Doubao => return doubao_response(text, last),
        Provider::Aliyun => json!({"header":{"event":"result-generated"},"payload":{"output":{
            "sentence":{"text":text,"sentence_end":last,"end_time":if last {Some(60)} else {None}}
        }}}),
        Provider::Tencent => json!({"code":0,"result":{"voice_text_str":text,"slice_type":if last {2} else {1}}}),
        Provider::Iflytek => json!({"res_type":"asr","data":{"ls":last,"cn":{"st":{
            "type":if last {"0"} else {"1"},"rt":[{"ws":[{"cw":[{"w":text}]}]}]
        }}}}),
        _ => unreachable!(),
    };
    Message::text(data.to_string())
}

async fn serve(listener: TcpListener, provider: Provider) {
    let (tcp, _) = listener.accept().await.unwrap();
    let (request, mut ws) = ServerBuilder::new().accept(tcp).await.unwrap();
    let ready = match provider {
        Provider::Doubao => {
            assert_eq!(request.headers()["x-api-key"], "example-key");
            assert_eq!(request.headers()["x-api-resource-id"], "volc.seedasr.sauc.duration");
            assert_eq!(request.headers()["x-api-request-id"], ID);
            let msg = ws.next().await.unwrap().unwrap();
            let bytes = msg.as_payload();
            assert_eq!(&bytes[..4], [0x11, 0x10, 0x10, 0]);
            let data: Value = serde_json::from_slice(&bytes[8..]).unwrap();
            assert_eq!(data["audio"]["rate"], 16000);
            assert_eq!(data["request"]["model_name"], "bigmodel");
            None
        }
        Provider::Aliyun => {
            assert_eq!(request.headers()["authorization"], "Bearer example-key");
            let msg = ws.next().await.unwrap().unwrap();
            let data: Value = serde_json::from_slice(msg.as_payload()).unwrap();
            assert_eq!(data["header"]["action"], "run-task");
            assert_eq!(data["header"]["task_id"], ID);
            assert_eq!(data["payload"]["parameters"]["format"], "pcm");
            Some(json!({"header":{"event":"task-started","task_id":ID}}))
        }
        Provider::Tencent => Some(json!({"code":0,"message":"success","voice_id":ID})),
        Provider::Iflytek => Some(json!({"data":{"action":"started","sessionId":"example-session"}})),
        _ => unreachable!(),
    };
    if let Some(data) = ready {
        ws.send(Message::text(data.to_string())).await.unwrap();
    }
    for last in [false, true] {
        let audio = ws.next().await.unwrap().unwrap();
        assert!(audio.is_binary());
        if provider == Provider::Doubao {
            assert_eq!(
                &audio.as_payload()[..],
                [0x11, if last { 0x22 } else { 0x20 }, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4]
            );
        } else {
            assert_eq!(&audio.as_payload()[..], [1, 2, 3, 4]);
            if last {
                let end = ws.next().await.unwrap().unwrap();
                let data: Value = serde_json::from_str(end.as_text().unwrap()).unwrap();
                match provider {
                    Provider::Aliyun => {
                        assert_eq!(data["header"]["action"], "finish-task");
                        assert_eq!(data["header"]["task_id"], ID);
                    }
                    Provider::Tencent => assert_eq!(data, json!({"type":"end"})),
                    Provider::Iflytek => assert_eq!(data, json!({"end":true,"sessionId":"example-session"})),
                    _ => unreachable!(),
                }
            }
        }
        ws.send(response(provider, if last { "这句话" } else { "这句" }, last))
            .await
            .unwrap();
    }
    let finish = match provider {
        Provider::Aliyun => json!({"header":{"event":"task-finished"}}),
        Provider::Tencent => json!({"code":0,"final":1}),
        _ => return,
    };
    ws.send(Message::text(finish.to_string())).await.unwrap();
}

#[tokio::test]
async fn voice_streams_to_four_local_services_and_replaces_the_preview() {
    for provider in [Provider::Doubao, Provider::Aliyun, Provider::Tencent, Provider::Iflytek] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/speech", listener.local_addr().unwrap());
        let key = if matches!(provider, Provider::Tencent | Provider::Iflytek) {
            KEY
        } else {
            "example-key"
        };
        let client = request(provider, key, ID).unwrap().uri(&url).unwrap();
        let recorder = Recorder::default();
        recorder.reserve(ID).await;
        recorder
            .begin(
                Protocol {
                    provider,
                    id: ID.into(),
                    stable: String::new(),
                },
                client,
            )
            .unwrap();
        let server = tokio::spawn(serve(listener, provider));
        let mut updates = recorder.current().session.as_ref().unwrap().updates.clone();
        recorder.chunk(chunk(false)).await.unwrap();
        let preview = timeout(
            Duration::from_secs(5),
            updates.wait_for(|state| {
                matches!(state, Update::Finished(_)) || matches!(state, Update::Preview(s) if !s.is_empty())
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(matches!(&*preview, Update::Preview(text) if text == "这句"));
        drop(preview);
        // A second composer can request the microphone while the last reply is pending.
        let mut finish = std::pin::pin!(recorder.chunk(chunk(true)));
        assert!(futures_util::poll!(&mut finish).is_pending());
        let mut next = std::pin::pin!(recorder.reserve("next"));
        assert!(futures_util::poll!(&mut next).is_pending());
        assert_eq!(finish.await.unwrap(), "这句话");
        next.await;
        server.await.unwrap();
        assert!(recorder.current().session.is_none());
        assert_eq!(recorder.current().id, "next");
        assert!(recorder.chunk(chunk(true)).await.is_err());
    }
}

#[tokio::test]
async fn voice_cancellation_closes_the_connection_and_discards_late_audio() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/speech", listener.local_addr().unwrap());
    let client = request(Provider::Aliyun, "example-key", ID).unwrap().uri(&url).unwrap();
    let recorder = Recorder::default();
    recorder.reserve("old").await;
    recorder.reserve(ID).await;
    recorder
        .begin(
            Protocol {
                provider: Provider::Aliyun,
                id: ID.into(),
                stable: String::new(),
            },
            client,
        )
        .unwrap();
    let (tcp, _) = listener.accept().await.unwrap();
    let (_, mut ws) = ServerBuilder::new().accept(tcp).await.unwrap();
    assert!(ws.next().await.unwrap().unwrap().is_text());
    let old = Protocol {
        provider: Provider::Aliyun,
        id: "old".into(),
        stable: String::new(),
    };
    let client = request(Provider::Aliyun, "example-key", "old")
        .unwrap()
        .uri(&url)
        .unwrap();
    assert_eq!(recorder.begin(old, client).unwrap_err().code, "cancelled");
    let mut bad = chunk(false);
    bad.audio = BASE64_STANDARD.encode([0; 6402]);
    assert_eq!(recorder.chunk(bad).await.unwrap_err().code, "badRequest");
    recorder.cancel(Some("old"));
    assert_eq!(recorder.current().id, ID);
    recorder.cancel(Some(ID));
    assert_eq!(recorder.chunk(chunk(true)).await.unwrap_err().code, "cancelled");
    assert!(!matches!(timeout(Duration::from_secs(3),ws.next()).await.unwrap(),Some(Ok(m)) if m.is_binary()));
}
