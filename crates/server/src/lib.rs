//! Account server: email codes, the device list and the trial quota. See docs/spec.md section 5.
//! It never stores or logs questions, answers, books, codes or tokens.

mod codes;
mod db;
mod mail;
mod trial;

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::str::FromStr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path as UrlPath, Query, State};
use axum::http::request::Parts;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use iroh_base::{PublicKey, Signature};
use paige_wire::{
    AccountInfo, Challenge, CodeRequest, DeleteRequest, Failure, MAX_PROMPT_BYTES, STATE_WAIT_SECONDS, SignInReply,
    SignInRequest, TrialLine, TrialRequest, normal_email, proof,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::StreamExt;
use tokio_stream::wrappers::ReceiverStream;

pub use codes::{CODE_PAUSE_MS, Purpose};
use codes::{Codes, Limits};
use db::{Caller, Db};
pub use mail::Mail;
pub use trial::{Kind, Upstream};

const MINUTE_MS: u64 = 60 * 1000;
const CHALLENGE_LIFE_MS: u64 = 5 * MINUTE_MS;
const MAX_CHALLENGES: usize = 10_000;

/// An error that the app can show. It has no details, because details can contain private data.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fault {
    code: &'static str,
    status: StatusCode,
}

macro_rules! faults {
    ($($name:ident = $code:literal, $status:ident;)*) => {
        impl Fault {
            $(pub const $name: Self = Self { code: $code, status: StatusCode::$status };)*
        }
        #[cfg(test)]
        const ALL_CODES: &[&str] = &[$($code),*];
    };
}

faults! {
    ACCOUNT_DELETED = "accountDeleted", UNAUTHORIZED;
    BAD_DEVICE = "badDevice", BAD_REQUEST;
    BAD_EMAIL = "badEmail", BAD_REQUEST;
    BAD_REQUEST = "badRequest", BAD_REQUEST;
    CODE_EXPIRED = "codeExpired", BAD_REQUEST;
    MAIL_FAILED = "mailFailed", BAD_GATEWAY;
    NO_TRIAL = "noTrial", FORBIDDEN;
    NOT_APPROVED = "notApproved", FORBIDDEN;
    NOT_FOUND = "notFound", NOT_FOUND;
    NOT_YET = "notYet", TOO_MANY_REQUESTS;
    SIGNED_OUT = "signedOut", UNAUTHORIZED;
    STORAGE = "storage", INTERNAL_SERVER_ERROR;
    TOO_LARGE = "tooLarge", PAYLOAD_TOO_LARGE;
    TOO_MANY = "tooMany", TOO_MANY_REQUESTS;
    TOO_MANY_DEVICES = "tooManyDevices", FORBIDDEN;
    TOO_SOON = "tooSoon", TOO_MANY_REQUESTS;
    TRIAL_FAILED = "trialFailed", BAD_GATEWAY;
    WRONG_CODE = "wrongCode", BAD_REQUEST;
}

impl From<rusqlite::Error> for Fault {
    fn from(error: rusqlite::Error) -> Self {
        // The text of a database error can contain a value, so the log gets only the kind.
        eprintln!("database error: {:?}", error.sqlite_error_code());
        Self::STORAGE
    }
}

impl From<JsonRejection> for Fault {
    fn from(error: JsonRejection) -> Self {
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            Self::TOO_LARGE
        } else {
            Self::BAD_REQUEST
        }
    }
}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        let body = Failure {
            code: self.code.into(),
            message: self.code.into(),
        };
        (self.status, Json(body)).into_response()
    }
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("the system has a random source");
    bytes
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn signature(text: &str) -> Option<Signature> {
    let bytes: Vec<u8> = (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(text.get(at..at + 2)?, 16).ok())
        .collect::<Option<_>>()?;
    Signature::try_from(&bytes[..]).ok()
}

fn random_id() -> String {
    hex(&random::<16>())
}

/// Tokens are long and random, so a plain hash is enough.
fn hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct Options {
    pub mail: Mail,
    pub upstream: Option<Upstream>,
    /// `true` behind a reverse proxy that sets `X-Forwarded-For`.
    pub behind_proxy: bool,
    /// The time between two mails to one address. `CODE_PAUSE_MS`, or less in tests.
    pub code_pause_ms: u64,
}

#[derive(Clone)]
pub struct Server(Arc<Inner>);

struct Inner {
    options: Options,
    db: Mutex<Db>,
    codes: Mutex<Codes>,
    limits: Mutex<Limits>,
    challenges: Mutex<HashMap<String, u64>>,
    /// Account IDs whose state changed.
    changed: broadcast::Sender<String>,
    http: reqwest::Client,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

type Reply<T> = Result<Json<T>, Fault>;

impl Server {
    pub fn open(database: &Path, options: Options) -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self(Arc::new(Inner {
            options,
            db: Mutex::new(Db::open(database)?),
            codes: Mutex::default(),
            limits: Mutex::default(),
            challenges: Mutex::default(),
            changed: broadcast::channel(1024).0,
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .build()?,
        })))
    }

    pub async fn serve(self, listener: tokio::net::TcpListener) -> std::io::Result<()> {
        axum::serve(
            listener,
            self.router().into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/v1/challenge", post(challenge))
            .route("/v1/code", post(send_sign_in_code))
            .route("/v1/sign-in", post(sign_in))
            .route("/v1/state", get(state))
            .route("/v1/devices/{id}/approve", post(approve))
            .route("/v1/devices/{id}/remove", post(remove))
            .route("/v1/sign-out", post(sign_out))
            .route("/v1/account/code", post(send_delete_code))
            .route("/v1/account/delete", post(delete_account))
            .route("/v1/trial", post(ask))
            .route("/health", get(|| async { "ok" }))
            // JSON can need more bytes than the text, for example for line ends.
            .layer(DefaultBodyLimit::max(2 * MAX_PROMPT_BYTES + 1024))
            .with_state(self)
    }

    /// SQLite blocks, so it runs outside the async threads.
    async fn db<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Db) -> Result<T, Fault> + Send + 'static,
    ) -> Result<T, Fault> {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || work(&mut lock(&inner.db)))
            .await
            .unwrap_or(Err(Fault::STORAGE))
    }

    fn tell(&self, account_id: &str) {
        // An error only means that no device waits.
        let _ = self.0.changed.send(account_id.into());
    }

    fn limit(&self, what: &str, who: &str, max: usize, window_ms: u64) -> Result<(), Fault> {
        lock(&self.0.limits)
            .allow(&format!("{what} {who}"), max, window_ms, now_ms())
            .then_some(())
            .ok_or(Fault::TOO_MANY)
    }

    /// The app must not offer trial questions that nobody can answer.
    fn info(&self, mut info: AccountInfo) -> AccountInfo {
        if self.0.options.upstream.is_none() {
            info.trial_left = 0;
        }
        info
    }

    /// `device` is the only device that can use the code: its key for a sign-in, or its ID for a deletion.
    async fn send_code(&self, email: String, device: String, purpose: Purpose) -> Result<(), Fault> {
        let code = lock(&self.0.codes).create(&email, &device, self.0.options.code_pause_ms, now_ms())?;
        if self.0.options.mail.send(&email, purpose, &code).await.is_err() {
            // The error of the mail service can contain the address, so the log does not get it.
            eprintln!("the mail service refused a mail");
            lock(&self.0.codes).forget(&email, &device);
            return Err(Fault::MAIL_FAILED);
        }
        Ok(())
    }
}

/// The network address of the client, for the limits. One IPv6 customer has a whole /64 network.
struct Client(String);

impl FromRequestParts<Server> for Client {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, server: &Server) -> Result<Self, Infallible> {
        let direct = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.ip());
        // The client can write the first entries itself. Only the last one comes from the proxy.
        let forwarded = parts
            .headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|value| value.to_str().ok()?.rsplit(',').next()?.trim().parse().ok());
        let address = if server.0.options.behind_proxy {
            forwarded.or(direct)
        } else {
            direct
        };
        Ok(Self(match address.map(|address: IpAddr| address.to_canonical()) {
            Some(IpAddr::V6(address)) => format!("{:x?}", &address.segments()[..4]),
            Some(address) => address.to_string(),
            None => String::new(),
        }))
    }
}

struct Token(String);

impl FromRequestParts<Server> for Token {
    type Rejection = Fault;

    async fn from_request_parts(parts: &mut Parts, _: &Server) -> Result<Self, Fault> {
        parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
            .map(|token| Self(token.into()))
            .ok_or(Fault::SIGNED_OUT)
    }
}

async fn challenge(State(server): State<Server>, client: Client) -> Reply<Challenge> {
    server.limit("challenge", &client.0, 60, 10 * MINUTE_MS)?;
    let (challenge, now) = (random_id(), now_ms());
    let mut challenges = lock(&server.0.challenges);
    challenges.retain(|_, end| *end > now);
    if challenges.len() >= MAX_CHALLENGES {
        return Err(Fault::TOO_MANY);
    }
    challenges.insert(challenge.clone(), now + CHALLENGE_LIFE_MS);
    Ok(Json(Challenge { challenge }))
}

fn check_email(email: &str) -> Result<String, Fault> {
    let email = normal_email(email);
    if email.len() > 254 || !email.is_ascii() || lettre::Address::from_str(&email).is_err() {
        return Err(Fault::BAD_EMAIL);
    }
    Ok(email)
}

/// The answer is the same for a known and an unknown address.
async fn send_sign_in_code(
    State(server): State<Server>,
    client: Client,
    body: Result<Json<CodeRequest>, JsonRejection>,
) -> Reply<()> {
    let request = body?.0;
    let email = check_email(&request.email)?;
    let key = PublicKey::from_str(&request.key).map_err(|_| Fault::BAD_DEVICE)?;
    server.limit("code", &client.0, 30, 60 * MINUTE_MS)?;
    server.send_code(email, key.to_string(), Purpose::SignIn).await?;
    Ok(Json(()))
}

async fn sign_in(
    State(server): State<Server>,
    client: Client,
    body: Result<Json<SignInRequest>, JsonRejection>,
) -> Reply<SignInReply> {
    let mut request = body?.0;
    request.email = check_email(&request.email)?;
    server.limit("sign-in", &client.0, 60, 10 * MINUTE_MS)?;

    // The proof comes first, so a wrong device does not use up the code.
    let now = now_ms();
    let fresh = lock(&server.0.challenges)
        .remove(&request.challenge)
        .is_some_and(|end| end > now);
    let key = PublicKey::from_str(&request.key).map_err(|_| Fault::BAD_DEVICE)?;
    let signature = signature(&request.signature).ok_or(Fault::BAD_DEVICE)?;
    if !fresh
        || key
            .verify(&proof(&request.challenge, &request.email), &signature)
            .is_err()
    {
        return Err(Fault::BAD_DEVICE);
    }
    // One key has one form in the database.
    request.key = key.to_string();

    lock(&server.0.codes).check(&request.email, &request.key, &request.code, now)?;
    let token = hex(&random::<32>());
    let reply_token = token.clone();
    let (caller, info) = server
        .db(move |db| {
            let caller = db.sign_in(&request, &token, now as i64)?;
            let info = db.info(&caller, now as i64)?;
            Ok((caller, info))
        })
        .await?;
    server.tell(&caller.account_id);
    Ok(Json(SignInReply {
        token: reply_token,
        state: server.info(info),
    }))
}

#[derive(Deserialize)]
struct Since {
    /// The version that the device knows. The server then waits for a newer one.
    version: Option<u64>,
}

async fn state(State(server): State<Server>, Token(token): Token, Query(since): Query<Since>) -> Reply<AccountInfo> {
    // Listen before the first read, so no change gets lost between them.
    let mut changes = server.0.changed.subscribe();
    let end = tokio::time::Instant::now() + Duration::from_secs(STATE_WAIT_SECONDS);
    loop {
        let token = token.clone();
        let info = server
            .db(move |db| {
                let (caller, now) = (db.caller(&token)?, now_ms() as i64);
                db.seen(&caller.device_id, now)?;
                db.info(&caller, now)
            })
            .await?;
        if since.version != Some(info.version) || tokio::time::Instant::now() >= end {
            return Ok(Json(server.info(info)));
        }
        let account_id = info.account_id.clone();
        let _ = tokio::time::timeout_at(end, async {
            loop {
                match changes.recv().await {
                    Ok(changed) if changed != account_id => {}
                    // After a lost message the state must be read again too.
                    _ => break,
                }
            }
        })
        .await;
    }
}

async fn approve(State(server): State<Server>, Token(token): Token, UrlPath(device_id): UrlPath<String>) -> Reply<()> {
    let caller = server.db(move |db| db.approve(&token, &device_id)).await?;
    server.tell(&caller.account_id);
    Ok(Json(()))
}

async fn remove(State(server): State<Server>, Token(token): Token, UrlPath(device_id): UrlPath<String>) -> Reply<()> {
    let caller = server.db(move |db| db.remove(&token, Some(&device_id))).await?;
    server.tell(&caller.account_id);
    Ok(Json(()))
}

/// The device leaves the list, so a signed-out computer does not block the next device.
async fn sign_out(State(server): State<Server>, Token(token): Token) -> Reply<()> {
    let caller = server.db(move |db| db.remove(&token, None)).await?;
    server.tell(&caller.account_id);
    Ok(Json(()))
}

async fn send_delete_code(State(server): State<Server>, client: Client, Token(token): Token) -> Reply<()> {
    let caller: Caller = server.db(move |db| db.caller(&token)).await?;
    server.limit("code", &client.0, 30, 60 * MINUTE_MS)?;
    server
        .send_code(caller.email, caller.device_id, Purpose::Delete)
        .await?;
    Ok(Json(()))
}

async fn delete_account(
    State(server): State<Server>,
    Token(token): Token,
    body: Result<Json<DeleteRequest>, JsonRejection>,
) -> Reply<()> {
    let code = body?.0.code;
    let (caller_token, now) = (token.clone(), now_ms());
    let caller = server.db(move |db| db.caller(&caller_token)).await?;
    lock(&server.0.codes).check(&caller.email, &caller.device_id, &code, now)?;
    server.db(move |db| db.delete_account(&token, now as i64)).await?;
    // The next account with this address must not wait because of this code.
    lock(&server.0.codes).forget(&caller.email, &caller.device_id);
    server.tell(&caller.account_id);
    Ok(Json(()))
}

/// Answers with one JSON object per line.
async fn ask(
    State(server): State<Server>,
    Token(token): Token,
    body: Result<Json<TrialRequest>, JsonRejection>,
) -> Result<Response, Fault> {
    let prompt = body?.0;
    if prompt.system.len() + prompt.user.len() > MAX_PROMPT_BYTES {
        return Err(Fault::TOO_LARGE);
    }
    if server.0.options.upstream.is_none() {
        return Err(Fault::NO_TRIAL);
    }
    let caller_token = token.clone();
    let caller = server.db(move |db| db.caller(&caller_token)).await?;
    // Failed questions go back to the quota, so their number needs a limit of its own.
    server.limit("ask", &caller.account_id, 10, MINUTE_MS)?;
    let (caller, left) = server.db(move |db| db.take_question(&token)).await?;
    server.tell(&caller.account_id);

    let (lines, receiver) = mpsc::channel::<TrialLine>(16);
    tokio::spawn(run_question(server, caller.account_id, prompt, left, lines));
    let body = ReceiverStream::new(receiver).map(|line| {
        let mut text = serde_json::to_string(&line).unwrap_or_default();
        text.push('\n');
        Ok::<_, Infallible>(text)
    });
    Ok((
        [(header::CONTENT_TYPE, "application/x-ndjson")],
        Body::from_stream(body),
    )
        .into_response())
}

/// Runs apart from the request, so the quota is correct even when the device goes away.
async fn run_question(
    server: Server,
    account_id: String,
    prompt: TrialRequest,
    left: u32,
    lines: mpsc::Sender<TrialLine>,
) {
    let Some(upstream) = &server.0.options.upstream else {
        return;
    };
    let (pieces, mut received) = mpsc::channel(16);
    let answer = async {
        let result = upstream.answer(&server.0.http, &prompt, &pieces).await;
        drop(pieces);
        result
    };
    let forward = async {
        while let Some(text) = received.recv().await {
            if lines.send(TrialLine::Text { text }).await.is_err() {
                return;
            }
        }
    };
    let result = tokio::select! {
        (result, ()) = async { tokio::join!(answer, forward) } => result,
        // The device stopped the answer. The question counts, because the model has worked for it.
        () = lines.closed() => return,
    };
    let last = match result {
        Ok(()) => TrialLine::Done {
            name: upstream.name.clone(),
            trial_left: left,
        },
        Err(reason) => {
            eprintln!("trial question failed: {reason}");
            let owner = account_id.clone();
            let left = server.db(move |db| db.return_question(&owner)).await.unwrap_or(left);
            server.tell(&account_id);
            TrialLine::Failed {
                code: Fault::TRIAL_FAILED.code.into(),
                trial_left: left,
            }
        }
    };
    let _ = lines.send(last).await;
}

#[cfg(test)]
mod tests;
