//! Synthetic keys and local token servers only.
use crate::{App, Config, open_for_test};
use serde_json::json;

#[tokio::test]
async fn voice_keeps_the_key_and_selection_after_a_storage_error() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        key_store: false,
        ..Default::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let first = json!({"enabled":true,"provider":"elevenlabs","key":"old-example"});
    let saved = app.call("ai.setVoice", first).await.unwrap();
    let folder = app.library_directory().unwrap();
    let db = rusqlite::Connection::open(folder.join("paige.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_voice BEFORE INSERT ON local WHEN NEW.key = 'voice'
         BEGIN SELECT RAISE(ABORT, 'test write error'); END;",
    )
    .unwrap();
    let replace = json!({"enabled":false,"provider":"elevenlabs","key":"new-example"});
    let delete = json!({"enabled":false,"provider":"elevenlabs","deleteKey":true});
    for change in [replace.clone(), delete] {
        assert!(app.call("ai.setVoice", change).await.is_err());
        assert_eq!(app.call("ai.voice", json!({})).await.unwrap(), saved);
        let key = app.secrets().unwrap().get("voice.elevenlabs").await.unwrap();
        assert_eq!(key.as_deref(), Some("old-example"));
    }

    db.execute_batch("DROP TRIGGER fail_voice").unwrap();
    std::fs::create_dir(folder.join("secrets.json.new")).unwrap();
    assert!(app.call("ai.setVoice", replace).await.is_err());
    assert_eq!(app.call("ai.voice", json!({})).await.unwrap(), saved);
    let key = app.secrets().unwrap().get("voice.elevenlabs").await.unwrap();
    assert_eq!(key.as_deref(), Some("old-example"));
}

#[tokio::test]
async fn voice_settings_are_local_and_keys_stay_separate() {
    let directory = tempfile::tempdir().unwrap();
    let config = || Config {
        data: directory.path().into(),
        device_name: "Phone".into(),
        computer: false,
        key_store: false,
    };
    let app = App::new(config()).unwrap();
    open_for_test(&app).unwrap();
    let off = json!({"enabled":false, "provider":"elevenlabs"});
    let on = json!({"enabled":true, "provider":"elevenlabs"});
    let other = json!({"enabled":true, "provider":"soniox"});
    let state = |settings: &serde_json::Value, saved| {
        let mut state = settings.clone();
        state["hasKey"] = json!(saved);
        state["shared"] = json!(saved);
        state["chosen"] = json!(true);
        state
    };
    let mut first = state(&off, false);
    first["chosen"] = json!(false);
    assert_eq!(app.call("ai.voice", json!({})).await.unwrap(), first);
    let save = |settings: &serde_json::Value, key: &str| {
        let mut change = settings.clone();
        change["key"] = json!(key);
        change
    };
    assert!(app.call("ai.setVoice", save(&on, "   ")).await.is_err());
    assert!(app.call("ai.voiceToken", on.clone()).await.is_err());
    assert_eq!(
        app.call("ai.setVoice", save(&on, "first")).await.unwrap(),
        state(&on, true)
    );
    assert_eq!(
        app.call("ai.setVoice", other.clone()).await.unwrap(),
        state(&other, false)
    );
    assert!(app.call("ai.voiceToken", on.clone()).await.is_err());
    app.call("ai.setVoice", save(&other, "second")).await.unwrap();
    assert_eq!(app.call("ai.setVoice", off.clone()).await.unwrap(), state(&off, true));
    assert!(app.call("ai.voiceToken", on.clone()).await.is_err());
    drop(app);
    let app = App::new(config()).unwrap();
    open_for_test(&app).unwrap();
    assert_eq!(app.call("ai.voice", json!({})).await.unwrap(), state(&off, true));
    let mut delete = on.clone();
    delete["deleteKey"] = json!(true);
    assert_eq!(app.call("ai.setVoice", delete).await.unwrap(), state(&on, false));
    assert_eq!(
        app.call("ai.setVoice", other.clone()).await.unwrap(),
        state(&other, true)
    );
    assert!(
        app.call("ai.setVoice", json!({"provider":"other","enabled":true}))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn voice_tokens_use_the_selected_protocol() {
    use super::voice::{Provider, exchange};
    use axum::{Json, Router, http::HeaderMap, routing::post};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new()
        .route(
            "/eleven",
            post(|headers: HeaderMap| async move {
                assert_eq!(headers["xi-api-key"], "first");
                Json(json!({"token":"temporary"}))
            }),
        )
        .route(
            "/soniox",
            post(|headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
                assert_eq!(headers["authorization"], "Bearer second");
                assert_eq!(body["single_use"], true);
                assert_eq!(body["usage_type"], "transcribe_websocket");
                Json(json!({"api_key":"limited"}))
            }),
        )
        .route(
            "/redirect",
            post(|| async { axum::response::Redirect::temporary("/eleven") }),
        )
        .route(
            "/denied",
            post(|| async { (axum::http::StatusCode::UNAUTHORIZED, "first") }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    assert_eq!(
        exchange(Provider::ElevenLabs, "first", &format!("{url}/eleven"))
            .await
            .unwrap(),
        "temporary"
    );
    assert_eq!(
        exchange(Provider::Soniox, "second", &format!("{url}/soniox"))
            .await
            .unwrap(),
        "limited"
    );
    for path in ["redirect", "denied"] {
        let error = exchange(Provider::ElevenLabs, "first", &format!("{url}/{path}"))
            .await
            .unwrap_err();
        assert!(!error.message.contains("first"));
    }
    server.abort();
}

#[tokio::test]
async fn voice_requires_a_complete_key_set_for_each_provider() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        ..Default::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    for provider in ["doubao", "aliyun", "tencent", "iflytek"] {
        let mut change = json!({"provider":provider, "enabled":true});
        let state = app.call("ai.setVoice", change.clone()).await.unwrap();
        assert_eq!(
            state,
            json!({"provider":provider,"enabled":true,"hasKey":false,"shared":false,"chosen":true})
        );
        assert!(app.call("ai.startVoice", change.clone()).await.is_err());
        change["key"] = json!("example-key");
        if matches!(provider, "tencent" | "iflytek") {
            assert!(app.call("ai.setVoice", change.clone()).await.is_err());
            change["appId"] = json!("123456");
            assert!(app.call("ai.setVoice", change.clone()).await.is_err());
            change["accessId"] = json!("demo&extra=value");
            assert!(app.call("ai.setVoice", change.clone()).await.is_err());
            change["accessId"] = json!("demoId");
        }
        let state = app.call("ai.setVoice", change.clone()).await.unwrap();
        assert_eq!(
            state,
            json!({"provider":provider,"enabled":true,"hasKey":true,"shared":true,"chosen":true})
        );
        assert!(app.call("ai.voiceToken", change).await.is_err());
    }
    for provider in ["tencent", "doubao", "iflytek", "aliyun"] {
        let change = json!({"provider":provider,"enabled":true});
        assert_eq!(app.call("ai.setVoice", change.clone()).await.unwrap()["hasKey"], true);
        let delete = json!({"provider":provider,"enabled":true,"deleteKey":true});
        assert_eq!(app.call("ai.setVoice", delete).await.unwrap()["hasKey"], false);
        assert!(app.call("ai.startVoice", change).await.is_err());
    }
}

/// An older app saved this key and promised that it stays on the device.
#[tokio::test]
async fn an_older_voice_key_stays_local_until_the_user_shares_it() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        ..Default::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let id = "voice.soniox";
    let on = json!({"enabled":true,"provider":"soniox"});
    app.secrets().unwrap().set(id, "old-example").await.unwrap();
    let state = app.call("ai.setVoice", on.clone()).await.unwrap();
    assert_eq!(
        state,
        json!({"enabled":true,"provider":"soniox","hasKey":true,"shared":false,"chosen":true})
    );
    let record = || app.store().unwrap().get::<serde_json::Value>("voiceKey", id).unwrap();
    assert!(record().is_none());
    // The end of the key on another device does not reach it.
    app.delete("voiceKey", id).unwrap();
    super::shared::apply(&app).await.unwrap();
    let saved = app.secrets().unwrap().get(id).await.unwrap();
    assert_eq!(saved.as_deref(), Some("old-example"));

    let mut share = on.clone();
    share["share"] = json!(true);
    assert_eq!(app.call("ai.setVoice", share).await.unwrap()["shared"], true);
    let stamp = record().unwrap()["key"].as_str().unwrap().to_string();
    let key = super::shared::key(&app, id, &stamp).await.unwrap();
    assert_eq!(key.as_deref(), Some("old-example"));

    // The app stopped after the end of the record and before the end of the key.
    app.delete("voiceKey", id).unwrap();
    super::shared::apply(&app).await.unwrap();
    assert_eq!(app.secrets().unwrap().get(id).await.unwrap(), None);
    // The choice of the user stays.
    assert_eq!(app.call("ai.voice", json!({})).await.unwrap()["provider"], "soniox");
}

#[tokio::test]
async fn a_wrong_record_of_a_voice_key_does_nothing() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        ..Default::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    for (id, data) in [
        ("session", json!({"key":"1"})),
        ("voice.other", json!({"key":"1"})),
        ("voice.soniox", json!({"key":1})),
        ("voice.soniox", json!(null)),
    ] {
        app.put("voiceKey", id, &data).unwrap();
        assert!(super::shared::apply(&app).await.unwrap().is_empty());
    }
}

/// The user saves a key again after its deletion, but the write of its record or of its stamp fails, as after a stop.
#[tokio::test]
async fn a_failed_write_does_not_lose_a_new_voice_key() {
    let directory = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: directory.path().into(),
        ..Default::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let id = "voice.soniox";
    let save = json!({"enabled":true,"provider":"soniox","key":"new-example"});
    let delete = json!({"enabled":true,"provider":"soniox","deleteKey":true});
    app.call("ai.setVoice", save.clone()).await.unwrap();
    let db = rusqlite::Connection::open(app.library_directory().unwrap().join("paige.db")).unwrap();
    for write in [
        "records WHEN NEW.kind = 'voiceKey'",
        "local WHEN NEW.key = 'ai.shared' AND NEW.value LIKE '%voice.soniox%'",
    ] {
        app.call("ai.setVoice", delete.clone()).await.unwrap();
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_write BEFORE INSERT ON {write} BEGIN SELECT RAISE(ABORT, 'test write error'); END;"
        ))
        .unwrap();
        assert!(app.call("ai.setVoice", save.clone()).await.is_err());
        db.execute_batch("DROP TRIGGER fail_write").unwrap();

        super::shared::apply(&app).await.unwrap();
        let saved = app.secrets().unwrap().get(id).await.unwrap();
        assert_eq!(saved.as_deref(), Some("new-example"));
        let state = app.call("ai.voice", json!({})).await.unwrap();
        assert_eq!((&state["hasKey"], &state["shared"]), (&json!(true), &json!(false)));
    }
}
