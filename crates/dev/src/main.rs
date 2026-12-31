//! Serves the real core over HTTP for browser tests. It has no access control, so it listens on this computer only.
//! Usage: paige-dev <data directory> <port> [phone] [test-library] [first-run]
//! PAIGE_ONLINE is the address of a stand-in for Project Gutenberg and Open Library.
//! PAIGE_PROGRAMS is the directory of stand-ins for `claude`, `codex` and `agy`. Without it, this device has no programs.
//! PAIGE_ANTHROPIC is the address of a stand-in for the Anthropic API.
//! PAIGE_PUBLIC_MODELS is the address of a stand-in for the public list of models. Without it, there is no list.
//! PAIGE_PACKS is a directory of content packs. `test-library` without it has no packs.
//! PAIGE_QUEUE_WAIT is the time in milliseconds that a computer waits before it takes work that all computers see.
//! `POST /core/advance/<ms>` moves the clock of the review schedule.
//! PAIGE_LOCAL_PEERS is the directory through which the test devices find each other. They do not use the public network.
//! PAIGE_PUBLIC_NETWORK=1 turns this off: the devices then find each other in the same way as the app.
//! It also serves the built interface from `dist`, so one process is one device.

use std::convert::Infallible;
use std::path::PathBuf;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use paige_core::{App, AppState, Config, Error, StandIns};
use serde_json::Value;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::{Stream, StreamExt};
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

/// The app and the browser tests use the same policy, so browser tests find violations.
fn policy() -> Result<HeaderValue, Box<dyn std::error::Error>> {
    let config: Value = serde_json::from_str(include_str!("../../../src-tauri/tauri.conf.json"))?;
    let policy = config["app"]["security"]["csp"]
        .as_str()
        .ok_or("the app has no policy")?;
    Ok(HeaderValue::from_str(policy)?)
}

type Failure = (StatusCode, Json<Error>);

/// A time in milliseconds from the environment.
fn wait(name: &str) -> Option<Duration> {
    std::env::var(name).ok()?.parse().ok().map(Duration::from_millis)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [data, port, rest @ ..] = &args[..] else {
        return Err("usage: paige-dev <data directory> <port> [phone] [test-library] [first-run]".into());
    };
    let computer = !rest.iter().any(|arg| arg == "phone");
    let app = App::new(Config {
        data: data.into(),
        device_name: if computer {
            "Test computer".into()
        } else {
            "Test phone".into()
        },
        computer,
        key_store: false,
    })?;
    app.log().catch_panics();
    let peers =
        std::env::var_os("PAIGE_LOCAL_PEERS").map_or_else(|| std::path::Path::new(data).join("peers"), PathBuf::from);
    let public = std::env::var("PAIGE_PUBLIC_NETWORK").is_ok_and(|value| value == "1");
    app.use_stand_ins(StandIns {
        network: (!public).then_some(peers),
        online: std::env::var("PAIGE_ONLINE").ok(),
        programs: Some(std::env::var_os("PAIGE_PROGRAMS").unwrap_or_default().into()),
        anthropic: std::env::var("PAIGE_ANTHROPIC").ok(),
        deepseek: std::env::var("PAIGE_DEEPSEEK").ok(),
        public_models: std::env::var("PAIGE_PUBLIC_MODELS").ok(),
        packs: std::env::var_os("PAIGE_PACKS").map(Into::into),
        queue_wait: wait("PAIGE_QUEUE_WAIT"),
        daily_wait: wait("PAIGE_DAILY_WAIT"),
        ..StandIns::default()
    });
    if rest.iter().any(|arg| arg == "test-library") {
        paige_core::open_for_test(&app)?;
    }
    if rest.iter().any(|arg| arg == "first-run") {
        app.update_state(|state| {
            if let AppState::Open { first_run, .. } = state {
                *first_run = true;
            }
        });
    }

    let core = Router::new()
        .route("/call/{name}", post(call))
        .route("/import/{file_name}", post(import))
        .route("/advance/{ms}", post(advance))
        .route("/book/{id}/{*path}", get(resource))
        .route("/events", get(events))
        .layer(DefaultBodyLimit::max(200 * 1024 * 1024))
        .with_state(app);
    let policy = SetResponseHeaderLayer::overriding(header::CONTENT_SECURITY_POLICY, policy()?);
    let router = Router::new()
        .nest("/core", core)
        .fallback_service(ServeDir::new("dist"))
        .layer(policy);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port.parse()?)).await?;
    println!("ready {}", listener.local_addr()?);
    axum::serve(listener, router).await?;
    Ok(())
}

fn failure(error: Error) -> Failure {
    (StatusCode::BAD_REQUEST, Json(error))
}

async fn call(
    State(app): State<App>,
    Path(name): Path<String>,
    Json(args): Json<Value>,
) -> Result<Json<Value>, Failure> {
    app.call(&name, args).await.map(Json).map_err(failure)
}

async fn import(State(app): State<App>, Path(file_name): Path<String>, body: Bytes) -> Result<Json<Value>, Failure> {
    app.import(&file_name, body.into()).await.map(Json).map_err(failure)
}

async fn advance(State(app): State<App>, Path(ms): Path<u64>) -> Json<Value> {
    let mut stand_ins = (*app.stand_ins()).clone();
    stand_ins.clock_ahead += Duration::from_millis(ms);
    app.use_stand_ins(stand_ins);
    Json(Value::Null)
}

async fn resource(
    State(app): State<App>,
    Path((id, path)): Path<(String, String)>,
) -> Result<impl IntoResponse, Failure> {
    let (kind, content) = app.resource(&id, &path).await.map_err(failure)?;
    Ok(([(header::CONTENT_TYPE, kind)], content))
}

async fn events(State(app): State<App>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let events = BroadcastStream::new(app.subscribe())
        .filter_map(|event| Event::default().json_data(event.ok()?).ok())
        .map(Ok);
    Sse::new(events).keep_alive(KeepAlive::default())
}
