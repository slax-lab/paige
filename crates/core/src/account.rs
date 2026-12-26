//! The account of this device: sign-in, the device list, and the work that belongs to the open account.
//! See docs/spec.md section 5.

mod client;
mod saved;
#[cfg(test)]
pub(crate) mod tests;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh::SecretKey;
use paige_wire::{AccountInfo, Challenge, DeviceInfo, STATE_WAIT_SECONDS, SignInReply, SignInRequest, normal_email};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::ai::Prompt;
use crate::app::{args, reply, unknown};
use crate::store::now_ms;
use crate::{App, Error, Result, StandIns, Store, sync};
use client::{Client, server_address};
pub(crate) use saved::lock;
use saved::{Saved, SavedAccount, is_account_id, remove_directories, save};

/// A device that the server heard from in this time is online. It is longer than one wait for the state.
const ONLINE_MS: u64 = 60 * 1000;
/// The clock of this device is good when the server agrees to this degree.
const GOOD_CLOCK_MS: u64 = 5 * 60 * 1000;
const SIGN_OUT_LIMIT: Duration = Duration::from_secs(5);
const ACCOUNT_DELETED: &str = "accountDeleted";

/// Secrets that belong to no account yet, or no longer.
const NO_ACCOUNT: &str = "none";
const NEW_KEY: &str = "new-key";
const SIGN_OUTS: &str = "sign-outs";
/// The secret of an open account.
const SESSION: &str = "session";
/// Local values in the database of the account.
const OWNER: &str = "owner";
const DEVICES: &str = "devices";
const OPENED: &str = "opened";

/// The same shape as `AccountState` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AccountState {
    #[default]
    SignedOut,
    SignedIn {
        account_id: String,
        email: String,
        device_id: String,
        approved: bool,
        trial_left: u32,
        first_run: bool,
        offline: bool,
    },
}

/// What the account module keeps in memory for one app.
#[derive(Default)]
pub struct Accounts {
    /// Sign-in, sign-out and deletion run one after the other.
    gate: tokio::sync::Mutex<()>,
    session: Mutex<Option<Arc<Session>>>,
    saved: Mutex<Saved>,
    started: AtomicBool,
}

impl Accounts {
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }
}

/// The connection of the open account to the server and to the other devices.
pub struct Session {
    /// A handle that is bound to this account.
    pub app: App,
    pub key: SecretKey,
    pub device_id: String,
    account_id: String,
    client: Client,
    /// The last known list. Sync uses it without a network too.
    pub devices: watch::Sender<Known>,
    pub engine: Mutex<Option<Arc<sync::Engine>>>,
    /// Ends the pause after a failed request.
    retry: Notify,
    work: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Known {
    pub approved: bool,
    pub devices: Vec<DeviceInfo>,
    /// The time of this list on the clock of this device.
    at: u64,
    version: u64,
}

#[derive(Serialize, Deserialize)]
struct SessionSecret {
    token: String,
    key: String,
}

/// The key of a device that signs in. The code in the mail works only with it, and a second try is the same device.
#[derive(Serialize, Deserialize)]
struct NewKey {
    email: String,
    key: String,
}

/// A session that the server does not know as ended yet.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct SignOut {
    server: String,
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    computer: bool,
    approved: bool,
    current: bool,
    online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_seen_at: Option<u64>,
}

#[derive(Deserialize)]
struct SignIn {
    email: String,
    code: String,
}

#[derive(Deserialize)]
struct Email {
    email: String,
}

#[derive(Deserialize)]
struct Code {
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceId {
    device_id: String,
}

#[derive(Deserialize)]
struct Address {
    url: Option<String>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    let app = app.unbound();
    // These three must not stop in the middle when the caller goes away.
    let task = match action {
        "signIn" => {
            let SignIn { email, code } = args(value)?;
            tokio::spawn(async move { reply(sign_in(&app, &email, code.trim()).await?) })
        }
        "signOut" => tokio::spawn(async move { reply(sign_out(&app).await?) }),
        "delete" => {
            let Code { code } = args(value)?;
            tokio::spawn(async move { reply(delete(&app, code.trim()).await?) })
        }
        "state" => return reply(app.account()),
        "requestCode" => return reply(request_code(&app, args::<Email>(value)?.email).await?),
        "devices" => return reply(devices(&app).await?),
        "approve" => return reply(approve(&app, &args::<DeviceId>(value)?.device_id).await?),
        "removeDevice" => return reply(remove_device(&app, &args::<DeviceId>(value)?.device_id).await?),
        "server" => return reply(json!({ "url": server(&app, args::<Address>(value)?.url).await? })),
        _ => return Err(unknown(action)),
    };
    task.await
        .map_err(|_| Error::new("storage", "the work on the account stopped"))?
}

// ---- Opening and closing ----

/// Opens the last account of this device. It needs no network. `App::new` calls this.
pub fn restore(app: &App) -> Result<()> {
    let data = &app.config().data;
    let mut saved = Saved::read(data);
    saved.remove = remove_directories(data, saved.remove);
    if let Some(account) = saved.account.take_if(|account| !is_account_id(&account.account_id)) {
        app.log().error(&format!(
            "the saved account has a wrong ID of {} characters",
            account.account_id.len()
        ));
    }
    if let Some(account) = &saved.account {
        let database = directory(app, &account.account_id).join("paige.db");
        // Do not make an empty database here. That would hide the loss of the old one.
        match database.is_file().then(|| Store::open(&database, &account.device_id)) {
            Some(Ok(store)) => {
                app.open(state_of(account, false), Some(Arc::new(store)));
            }
            Some(Err(error)) => {
                app.log().failure("the database of the account", &error);
                saved.account = None;
            }
            None => {
                app.log().error("the database of the account does not exist");
                saved.account = None;
            }
        }
    }
    *lock(&app.accounts().saved) = saved;
    Ok(())
}

/// Starts the background work. The first command calls this, because then a runtime and the stand-ins of a test exist.
pub fn start(app: &App) {
    if app.accounts().started.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.unbound();
    app.start_work();
    tokio::spawn(async move {
        send_sign_outs(&app).await;
        loop {
            match session(&app).await {
                // The key store can be locked for some time after the start.
                Err(error) if error.code == "keyStore" => tokio::time::sleep(Duration::from_secs(10)).await,
                _ => return,
            }
        }
    });
}

fn directory(app: &App, account_id: &str) -> PathBuf {
    app.config().data.join("accounts").join(account_id)
}

fn state_of(account: &SavedAccount, first_run: bool) -> AccountState {
    AccountState::SignedIn {
        account_id: account.account_id.clone(),
        email: account.email.clone(),
        device_id: account.device_id.clone(),
        approved: account.approved,
        trial_left: account.trial_left,
        first_run,
        offline: false,
    }
}

fn no_session() -> Error {
    Error::new("signedOut", "no account is open")
}

/// The session of the open account. The first call after the start reads the token.
async fn session(app: &App) -> Result<Arc<Session>> {
    let _gate = app.accounts().gate.lock().await;
    open_session(app).await
}

/// The caller holds the gate.
async fn open_session(app: &App) -> Result<Arc<Session>> {
    if let Some(session) = current(app) {
        return Ok(session);
    }
    let account = lock(&app.accounts().saved).account.clone().ok_or_else(no_session)?;
    let secret = app.secrets_of(&account.account_id).get(SESSION).await?;
    let secret = secret.and_then(|text| {
        let secret: SessionSecret = serde_json::from_str(&text).ok()?;
        Some((secret.token, secret.key.parse::<SecretKey>().ok()?))
    });
    let Some((token, key)) = secret else {
        // For example after a move to a new computer without the key store. The user must sign in again.
        close(app, false).await;
        save(app, |saved| saved.account = None).await?;
        return Err(no_session());
    };
    let bound = app.bound();
    let known = bound
        .store()?
        .local::<Known>(DEVICES)
        .ok()
        .flatten()
        .unwrap_or_default();
    Ok(run(
        app,
        bound,
        account.account_id,
        account.device_id,
        token,
        key,
        known,
    ))
}

fn current(app: &App) -> Option<Arc<Session>> {
    lock(&app.accounts().session).clone()
}

/// The session of a bound handle. A late task of a closed account gets nothing.
pub(crate) fn session_of(app: &App) -> Option<Arc<Session>> {
    let session = current(app)?;
    let open = matches!(app.account(), AccountState::SignedIn { account_id, .. } if account_id == session.account_id);
    open.then_some(session)
}

fn run(
    app: &App,
    bound: App,
    account_id: String,
    device_id: String,
    token: String,
    key: SecretKey,
    known: Known,
) -> Arc<Session> {
    let session = Arc::new(Session {
        client: client(app, token),
        app: bound,
        key,
        device_id,
        account_id,
        devices: watch::channel(known).0,
        engine: Mutex::default(),
        retry: Notify::new(),
        work: Mutex::default(),
    });
    let worker = session.clone();
    let work = tokio::spawn(async move {
        tokio::join!(watch_state(&worker), sync::run(&worker));
    });
    *lock(&session.work) = Some(work);
    *lock(&app.accounts().session) = Some(session.clone());
    session
}

/// Ends all work of the open account and closes its database. `wait` also waits for the network to close.
async fn close(app: &App, wait: bool) {
    // This comes first. From here on, a late task cannot reach the next account.
    app.open(AccountState::SignedOut, None);
    let Some(session) = lock(&app.accounts().session).take() else {
        return;
    };
    let work = lock(&session.work).take();
    if let Some(work) = work {
        work.abort();
        let _ = work.await;
    }
    let engine = lock(&session.engine).take();
    if let Some(engine) = engine {
        engine.close(wait).await;
    }
}

impl App {
    /// Closes the account without a sign-out, for example before the app ends.
    pub async fn close(&self) {
        let _gate = self.accounts().gate.lock().await;
        close(&self.unbound(), true).await;
        self.log().info("exit");
    }
}

// ---- Commands ----

fn client(app: &App, token: String) -> Client {
    Client {
        http: app.http().clone(),
        server: current_server(app),
        token,
    }
}

fn current_server(app: &App) -> String {
    let saved = lock(&app.accounts().saved).server.clone();
    saved.unwrap_or_else(|| app.config().server.trim_end_matches('/').into())
}

async fn server(app: &App, url: Option<String>) -> Result<String> {
    if let Some(url) = url {
        // An empty address selects the normal server again.
        let address = (!url.trim().is_empty()).then(|| server_address(&url)).transpose()?;
        let _gate = app.accounts().gate.lock().await;
        if app.account() != AccountState::SignedOut {
            return Err(Error::new("signedIn", "the server can change only without an account"));
        }
        save(app, move |saved| saved.server = address).await?;
    }
    Ok(current_server(app))
}

/// With an open account, the code is for the deletion of this account.
async fn request_code(app: &App, email: String) -> Result<()> {
    if app.account() == AccountState::SignedOut {
        let email = normal_email(&email);
        let key = {
            let _gate = app.accounts().gate.lock().await;
            new_key(app, &email).await?
        };
        let body = json!({ "email": email, "key": key.public().to_string() });
        client(app, String::new()).post("/v1/code", body).await
    } else {
        let session = session(app).await?;
        session.client.post("/v1/account/code", json!({})).await
    }
}

/// Returns the key for the next sign-in with this address, and makes it when it does not exist.
/// The caller holds the gate.
async fn new_key(app: &App, email: &str) -> Result<SecretKey> {
    let spare = app.secrets_of(NO_ACCOUNT);
    let old = spare.get(NEW_KEY).await?;
    let old = old.and_then(|text| serde_json::from_str::<NewKey>(&text).ok());
    let old = old.filter(|old| old.email == email);
    if let Some(key) = old.and_then(|old| old.key.parse().ok()) {
        return Ok(key);
    }
    let key = SecretKey::generate();
    let new = NewKey {
        email: email.into(),
        key: hex(&key.to_bytes()),
    };
    spare.set(NEW_KEY, &serde_json::to_string(&new)?).await?;
    Ok(key)
}

async fn sign_in(app: &App, email: &str, code: &str) -> Result<AccountState> {
    let _gate = app.accounts().gate.lock().await;
    if app.account() != AccountState::SignedOut {
        return Err(Error::new("signedIn", "an account is open"));
    }
    // An old session of this computer would make the new one wait for an approval.
    send_sign_outs(app).await;

    let email = normal_email(email);
    let spare = app.secrets_of(NO_ACCOUNT);
    let key = new_key(app, &email).await?;

    let client = client(app, String::new());
    let Challenge { challenge } = client.post("/v1/challenge", json!({})).await?;
    let request = SignInRequest {
        code: code.into(),
        name: app.config().device_name.clone(),
        computer: app.config().computer,
        key: key.public().to_string(),
        signature: hex(&key.sign(&paige_wire::proof(&challenge, &email)).to_bytes()),
        email: email.clone(),
        challenge,
    };
    let answer: Result<SignInReply> = client.post("/v1/sign-in", serde_json::to_value(request)?).await;
    if matches!(&answer, Err(error) if error.code == "badDevice") {
        spare.delete(NEW_KEY).await?;
    }
    let SignInReply { token, state: info } = answer?;
    if !is_account_id(&info.account_id) || info.email != email {
        return Err(Error::new("network", "the account server sent a wrong account"));
    }

    let directory = directory(app, &info.account_id);
    let device_id = info.device_id.clone();
    let store = tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&directory)?;
        Store::open(&directory.join("paige.db"), &device_id)
    })
    .await
    .map_err(|_| Error::new("storage", "the database did not open"))??;
    // A wrong server must not open the data of another account.
    if store.local::<String>(OWNER)?.is_some_and(|owner| owner != email) {
        return Err(Error::new("wrongAccount", "this data belongs to another account"));
    }
    store.set_local(OWNER, &email)?;
    let first_run = store.local::<bool>(OPENED)?.is_none();

    let account = SavedAccount {
        account_id: info.account_id.clone(),
        email,
        device_id: info.device_id.clone(),
        approved: info.approved,
        trial_left: info.trial_left,
        deleting: false,
    };
    let secret = SessionSecret {
        token: token.clone(),
        key: hex(&key.to_bytes()),
    };
    app.secrets_of(&account.account_id)
        .set(SESSION, &serde_json::to_string(&secret)?)
        .await?;
    let known = Known::new(&info);
    store.set_local(DEVICES, &known)?;
    let to_save = account.clone();
    save(app, move |saved| saved.account = Some(to_save)).await?;
    store.set_local(OPENED, &true)?;
    // The device exists now. A failure here only leaves a key that no server knows as new.
    let _ = spare.delete(NEW_KEY).await;

    let state = state_of(&account, first_run);
    let bound = app.open(state.clone(), Some(Arc::new(store)));
    run(app, bound, account.account_id, account.device_id, token, key, known);
    Ok(state)
}

async fn sign_out(app: &App) -> Result<()> {
    let _gate = app.accounts().gate.lock().await;
    if let Ok(session) = open_session(app).await {
        // The list comes first, so a crash after this line still ends the session on the server.
        let end = SignOut {
            server: session.client.server.clone(),
            token: session.client.token.clone(),
        };
        change_sign_outs(app, |list| list.push(end)).await?;
        forget(app, &session.account_id).await?;
    } else {
        close(app, false).await;
        save(app, |saved| saved.account = None).await?;
    }
    send_sign_outs(app).await;
    Ok(())
}

/// Closes the account and removes the token. The books stay for the next sign-in with the same account.
async fn forget(app: &App, account_id: &str) -> Result<()> {
    close(app, false).await;
    save(app, |saved| saved.account = None).await?;
    app.secrets_of(account_id).delete(SESSION).await
}

async fn change_sign_outs(app: &App, change: impl FnOnce(&mut Vec<SignOut>)) -> Result<()> {
    let spare = app.secrets_of(NO_ACCOUNT);
    let text = spare.get(SIGN_OUTS).await?;
    let mut list = text
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    change(&mut list);
    if list.is_empty() {
        spare.delete(SIGN_OUTS).await
    } else {
        spare.set(SIGN_OUTS, &serde_json::to_string(&list)?).await
    }
}

/// Tells the server about sessions that ended. Without a network, the next start or sign-in tries again.
async fn send_sign_outs(app: &App) {
    let mut list = Vec::new();
    if change_sign_outs(app, |found| list = found.clone()).await.is_err() {
        return;
    }
    for end in list {
        let client = Client {
            http: app.http().clone(),
            server: end.server.clone(),
            token: end.token.clone(),
        };
        let sent = tokio::time::timeout(SIGN_OUT_LIMIT, client.post::<()>("/v1/sign-out", json!({}))).await;
        if matches!(&sent, Ok(Ok(()))) || matches!(&sent, Ok(Err(error)) if is_over(error)) {
            let _ = change_sign_outs(app, |found| found.retain(|other| *other != end)).await;
        }
    }
}

async fn delete(app: &App, code: &str) -> Result<()> {
    let _gate = app.accounts().gate.lock().await;
    let session = open_session(app).await?;
    let set = |deleting| {
        save(app, move |saved| {
            saved.account.iter_mut().for_each(|a| a.deleting = deleting)
        })
    };
    set(true).await?;
    let mut result = session
        .client
        .post::<()>("/v1/account/delete", json!({ "code": code }))
        .await;
    if matches!(&result, Err(error) if error.code == "network") {
        // The answer can be lost after the deletion. The state shows what happened.
        match session.client.get::<AccountInfo>("/v1/state", Duration::ZERO).await {
            Err(error) if is_over(&error) => result = Err(error),
            // The mark stays, so the next contact can finish the deletion.
            Err(_) => return result,
            Ok(_) => {}
        }
    }
    match result {
        Ok(()) => erase(app, &session.account_id).await,
        Err(error) if error.code == ACCOUNT_DELETED => erase(app, &session.account_id).await,
        Err(error) if is_over(&error) => {
            forget(app, &session.account_id).await?;
            Err(error)
        }
        Err(error) => {
            set(false).await?;
            Err(error)
        }
    }
}

/// The server ended this session. `ACCOUNT_DELETED` goes only to the device that asked for the deletion.
fn is_over(error: &Error) -> bool {
    matches!(error.code, "signedOut" | ACCOUNT_DELETED)
}

fn is_deleting(app: &App) -> bool {
    lock(&app.accounts().saved)
        .account
        .as_ref()
        .is_some_and(|account| account.deleting)
}

/// Deletes all data of a deleted account from this device.
async fn erase(app: &App, account_id: &str) -> Result<()> {
    close(app, false).await;
    let id = account_id.to_string();
    // The ID stays in the list until the next start. A late write of a book can make the directory again.
    save(app, move |saved| {
        saved.account = None;
        saved.remove.push(id);
    })
    .await?;
    let cleared = app.secrets_of(account_id).clear().await;
    let (data, id) = (app.config().data.clone(), account_id.to_string());
    let _ = tokio::task::spawn_blocking(move || remove_directories(&data, vec![id])).await;
    cleared
}

async fn devices(app: &App) -> Result<Vec<Device>> {
    let session = match session(app).await {
        Ok(session) => session,
        Err(error) => {
            // The local test account has no server.
            let AccountState::SignedIn {
                device_id, approved, ..
            } = app.account()
            else {
                return Err(error);
            };
            return Ok(vec![Device {
                id: device_id,
                name: app.config().device_name.clone(),
                computer: app.config().computer,
                approved,
                current: true,
                online: true,
                last_seen_at: None,
            }]);
        }
    };
    // `watch_state` keeps the list current, so this answers at once, also without a network.
    session.retry();
    let known = session.devices.borrow().clone();
    let connected = lock(&session.engine).clone();
    let devices = known.devices.into_iter().map(|device| {
        let current = device.id == session.device_id;
        let connected = connected.as_ref().is_some_and(|engine| engine.is_connected(&device.id));
        let last_seen_at = known.at.saturating_sub(device.seen_ago_ms);
        Device {
            current,
            online: current || connected || last_seen_at + ONLINE_MS > now_ms(),
            last_seen_at: Some(last_seen_at),
            id: device.id,
            name: device.name,
            computer: device.computer,
            approved: device.approved,
        }
    });
    Ok(devices.collect())
}

/// Device IDs become a part of a path on the server.
fn check_device(device_id: &str) -> Result<()> {
    if is_account_id(device_id) {
        Ok(())
    } else {
        Err(Error::not_found("the device"))
    }
}

async fn approve(app: &App, device_id: &str) -> Result<()> {
    check_device(device_id)?;
    let session = session(app).await?;
    let path = format!("/v1/devices/{device_id}/approve");
    session.client.post::<()>(&path, json!({})).await?;
    refresh(&session).await
}

async fn remove_device(app: &App, device_id: &str) -> Result<()> {
    check_device(device_id)?;
    let session = session(app).await?;
    if device_id == session.device_id {
        return sign_out(app).await;
    }
    let path = format!("/v1/devices/{device_id}/remove");
    let removed = session.client.post::<()>(&path, json!({})).await;
    refresh(&session).await?;
    match removed {
        // Another device was faster.
        Err(error) if error.code == "notFound" => Ok(()),
        result => result,
    }
}

/// Asks with the trial quota of the account. The same contract as `ai::answer_locally`.
pub async fn ask_trial(app: &App, prompt: Prompt, text: mpsc::Sender<String>) -> Result<String> {
    let session = session_of(app).ok_or_else(|| Error::new("noTrial", "no session with the account server"))?;
    let app = &session.app;
    let left = |trial_left| {
        app.update_account(|state| {
            if let AccountState::SignedIn { trial_left: old, .. } = state {
                *old = trial_left;
            }
        });
    };
    session.client.ask(&prompt, text, left).await
}

// ---- Contact with the server ----

impl Known {
    fn new(info: &AccountInfo) -> Self {
        Self {
            approved: info.approved,
            devices: info.devices.clone(),
            at: now_ms(),
            version: info.version,
        }
    }
}

/// Keeps the state current. The server holds each request until something changes, so an approval arrives at once.
async fn watch_state(session: &Arc<Session>) {
    let mut version = None;
    let mut pause = 1;
    loop {
        let begin = tokio::time::Instant::now();
        let (path, wait) = match version {
            Some(version) => (format!("/v1/state?version={version}"), STATE_WAIT_SECONDS),
            None => ("/v1/state".into(), 0),
        };
        let result = session
            .client
            .get::<AccountInfo>(&path, Duration::from_secs(wait))
            .await;
        let result = match result {
            Ok(info) => apply(session, info).await,
            Err(error) => Err(error),
        };
        match result {
            Ok(new) => {
                pause = 1;
                // A server that answers at once without a change must not get endless requests.
                if version == Some(new) && begin.elapsed() < Duration::from_secs(1) {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                version = Some(new);
            }
            Err(error) if is_over(&error) => {
                session.app.log().failure("session", &error);
                // The end of the session stops this task, so the work runs in its own task.
                tokio::spawn(removed(session.clone(), error.code));
                return;
            }
            Err(error) => {
                if set_offline(session, true) {
                    session.app.log().failure("account server", &error);
                }
                version = None;
                let _ = tokio::time::timeout(Duration::from_secs(pause), session.retry.notified()).await;
                pause = (pause * 2).min(30);
            }
        }
    }
}

impl Session {
    /// Contacts the server now, for example after the device wakes up.
    pub fn retry(&self) {
        self.retry.notify_waiters();
    }
}

async fn refresh(session: &Arc<Session>) -> Result<()> {
    let result = session.client.get::<AccountInfo>("/v1/state", Duration::ZERO).await;
    match result {
        Ok(info) => apply(session, info).await.map(|_| ()),
        Err(error) => {
            if is_over(&error) {
                removed(session.clone(), error.code).await;
            }
            Err(error)
        }
    }
}

/// Compares what the user sees. The time of the last contact changes with each answer of the server.
fn is_same_list(old: &[DeviceInfo], new: &[DeviceInfo]) -> bool {
    let seen = |device: &DeviceInfo| (device.id.clone(), device.name.clone(), device.approved);
    old.iter().map(seen).eq(new.iter().map(seen))
}

/// Returns `true` if this is a change.
fn set_offline(session: &Session, value: bool) -> bool {
    let changed = session.app.update_account(|state| {
        if let AccountState::SignedIn { offline, .. } = state {
            *offline = value;
        }
    });
    changed.is_some()
}

/// Uses a new state from the server. Returns its version.
async fn apply(session: &Session, info: AccountInfo) -> Result<u64> {
    if info.account_id != session.account_id || info.device_id != session.device_id {
        return Err(Error::new(
            "network",
            "the account server sent the state of another device",
        ));
    }
    let new = Known::new(&info);
    let mut is_other_list = false;
    let is_newer = session.devices.send_if_modified(|known| {
        // Two requests can overtake each other.
        if new.version < known.version && known.at + 60_000 > new.at {
            return false;
        }
        is_other_list = !is_same_list(&known.devices, &new.devices);
        *known = new.clone();
        true
    });
    if !is_newer {
        return Ok(info.version);
    }
    session.app.update_account(|state| {
        if let AccountState::SignedIn {
            approved,
            trial_left,
            offline,
            ..
        } = state
        {
            (*approved, *trial_left, *offline) = (info.approved, info.trial_left, false);
        }
    });
    if is_other_list {
        session.app.emit("devices.changed", ());
    }
    let store = session.app.store()?;
    let good_clock = now_ms().abs_diff(info.now) < GOOD_CLOCK_MS;
    let stored = tokio::task::spawn_blocking(move || {
        store.set_local(DEVICES, &new)?;
        if good_clock { store.repair_clocks() } else { Ok(()) }
    });
    stored
        .await
        .map_err(|_| Error::new("storage", "the device list was not saved"))??;

    let is_same = |saved: &Saved| {
        let account = saved.account.as_ref();
        account.is_some_and(|a| (a.approved, a.trial_left, a.deleting) == (info.approved, info.trial_left, false))
    };
    let same = is_same(&lock(&session.app.accounts().saved));
    if !same {
        let id = session.account_id.clone();
        // A deletion that runs now holds the gate. This answer can be older, so it does not say how the deletion ends.
        let app = session.app.unbound();
        let gate = app.accounts().gate.try_lock();
        let is_settled = gate.is_ok();
        save(&session.app, move |saved| {
            // The account can close at the same time.
            if let Some(account) = saved.account.as_mut().filter(|account| account.account_id == id) {
                account.approved = info.approved;
                account.trial_left = info.trial_left;
                // The server still knows the account, so a deletion with an unknown result did not happen.
                account.deleting &= !is_settled;
            }
        })
        .await?;
    }
    Ok(info.version)
}

/// Signs out after the server removed this device or the account. The data goes only when the user of this device asked
/// for the deletion and the server confirms it. Another device can remove this one after a deletion that failed.
async fn removed(session: Arc<Session>, code: &'static str) {
    let app = session.app.unbound();
    let _gate = app.accounts().gate.lock().await;
    if current(&app).is_some_and(|now| Arc::ptr_eq(&now, &session)) {
        let _ = if code == ACCOUNT_DELETED && is_deleting(&app) {
            erase(&app, &session.account_id).await
        } else {
            forget(&app, &session.account_id).await
        };
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Opens the data of an account without the account server. Only `paige-dev signed-in` and tests use this.
pub fn open_for_test(app: &App) -> Result<()> {
    let directory = directory(app, "test");
    std::fs::create_dir_all(&directory)?;
    // The books of the official packs would be in the way of other tests.
    let stand_ins = app.stand_ins();
    app.use_stand_ins(StandIns {
        packs: stand_ins.packs.clone().or(Some(PathBuf::new())),
        ..(*stand_ins).clone()
    });
    let state = AccountState::SignedIn {
        account_id: "test".into(),
        email: "test@example.com".into(),
        device_id: "test".into(),
        approved: true,
        trial_left: 0,
        first_run: false,
        offline: false,
    };
    app.open(state, Some(Arc::new(Store::open(&directory.join("paige.db"), "test")?)));
    Ok(())
}
