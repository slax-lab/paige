//! The devices of the user: how two of them connect with a code, who belongs to the group, and how one leaves it.
//! There is no account and no server. See docs/spec.md section 5.
//!
//! The group is a set of records that the sync brings to every device. A `device` record adds a public key. A
//! `removedDevice` record with the same ID removes it for ever: a device that comes back uses a new key. So the order in
//! which the devices hear about a change does not matter.

mod backup;
mod pairing;
mod saved;
#[cfg(test)]
pub(crate) mod tests;

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::app::{args, reply, unknown};
use crate::{App, Error, Result, Store, sync};
pub(crate) use backup::{address as backup_address, transport as backup_transport};
pub(crate) use saved::DIRECTORY;
pub(crate) use saved::lock;
use saved::{DATABASE, Saved};

const DEVICE: &str = "device";
const REMOVED: &str = "removedDevice";
/// The secret with the key of this device. It exists only after the first connection to another device.
const SESSION: &str = "session";
/// Local values in the database.
const OPENED: &str = "opened";
const OLD_DEVICES: &str = "devices";
/// How long a device that leaves waits for the others.
const LEAVE_LIMIT: Duration = Duration::from_secs(5);

/// The same shape as `AppState` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AppState {
    /// The app ends, or the database does not open.
    #[default]
    Closed,
    Open {
        library_id: String,
        device_id: String,
        first_run: bool,
        /// Another device removed this one while the app ran.
        removed: bool,
    },
}

/// What this module keeps in memory for one app.
#[derive(Default)]
pub struct Devices {
    /// Changes of the key and of the group run one after the other.
    gate: tokio::sync::Mutex<()>,
    session: Mutex<Option<Arc<Session>>>,
    started: AtomicBool,
    offer: Mutex<Option<pairing::Offer>>,
    pub rest: sync::rest::Rest,
}

impl Devices {
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }
}

/// The connection to the other devices. It exists only while there are any.
pub struct Session {
    /// A handle that is bound to the open library.
    pub app: App,
    pub key: SecretKey,
    /// All devices of the group, this one included.
    pub devices: watch::Sender<Vec<DeviceInfo>>,
    pub engine: Mutex<Option<Arc<sync::Engine>>>,
    work: Mutex<Option<JoinHandle<()>>>,
    pub relay: backup::Waiting,
}

/// The content of a `device` record. Its ID is the public key.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct DeviceRecord {
    name: String,
    computer: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeviceInfo {
    /// The public key.
    pub id: String,
    pub name: String,
    pub computer: bool,
}

/// An older app also saved a token here.
#[derive(Serialize, Deserialize)]
struct SessionSecret {
    key: String,
}

/// The device list that an older app got from its account service.
#[derive(Deserialize)]
struct OldList {
    approved: bool,
    devices: Vec<OldDevice>,
}

#[derive(Deserialize)]
struct OldDevice {
    name: String,
    computer: bool,
    approved: bool,
    key: String,
}

/// The same shape as `Device` in src/commands.ts.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    computer: bool,
    current: bool,
    online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_seen_at: Option<u64>,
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

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    let app = app.unbound();
    // These must not stop in the middle when the caller goes away.
    let task = match action {
        "join" => {
            let Code { code } = args(value)?;
            tokio::spawn(async move { reply(pairing::join(&app, &code).await?) })
        }
        "remove" => {
            let DeviceId { device_id } = args(value)?;
            tokio::spawn(async move { reply(remove(&app, &device_id).await?) })
        }
        "state" => return reply(app.state()),
        "list" => {
            resume(&app).await?;
            // The user wants to know who is online.
            app.devices().rest.stay(sync::rest::LONG);
            return reply(list(&app)?);
        }
        "relay" => {
            resume(&app).await?;
            return reply(backup::state(&app)?);
        }
        "setRelay" => {
            let backup::Choice { address } = args(value)?;
            resume(&app).await?;
            return reply(backup::set(&app, address.as_deref())?);
        }
        "showCode" => return reply(pairing::show(&app).await?),
        "waitForDevice" => return reply(pairing::wait_for_device(&app).await?),
        "hideCode" => {
            pairing::hide(&app);
            return reply(());
        }
        _ => return Err(unknown(action)),
    };
    task.await
        .map_err(|_| Error::new("storage", "the work on the devices stopped"))?
}

// ---- Opening and closing ----

/// Opens the library of this device. `App::new` calls this. A problem leaves the app closed, and the interface says so.
pub fn restore(app: &App) {
    let result = open_library(app);
    if let Err(error) = result {
        app.log().failure("the library", &error);
    }
}

fn open_library(app: &App) -> Result<()> {
    let data = &app.config().data;
    let saved = Saved::read(data)?;
    let directory = data.join(DIRECTORY).join(&saved.library_id);
    std::fs::create_dir_all(&directory)?;
    let store = Store::open(&directory.join(DATABASE), &saved.device_id)?;
    use_old_list(&store)?;
    let first_run = store.local::<bool>(OPENED)?.is_none();
    store.set_local(OPENED, &true)?;
    let state = AppState::Open {
        library_id: saved.library_id,
        device_id: saved.device_id,
        first_run,
        removed: false,
    };
    app.open(state, Some(Arc::new(store)));
    Ok(())
}

/// Keeps the connections from the time of the accounts. Each device writes the same records.
fn use_old_list(store: &Store) -> Result<()> {
    let old = store.local::<Value>(OLD_DEVICES)?;
    if let Some(list) = old.and_then(|old| serde_json::from_value::<OldList>(old).ok())
        && list.approved
    {
        for device in list.devices.into_iter().filter(|device| device.approved) {
            if let Ok(key) = device.key.parse::<PublicKey>() {
                let record = DeviceRecord {
                    name: device.name,
                    computer: device.computer,
                };
                store.put_default(DEVICE, &key.to_string(), &record)?;
            }
        }
    }
    store.delete_local(OLD_DEVICES)
}

/// Starts the background work. The first command calls this, because then a runtime and the stand-ins of a test exist.
pub fn start(app: &App) {
    if app.devices().started.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.unbound();
    app.start_work();
    tokio::spawn(async move {
        loop {
            match resume(&app).await {
                // The key store can be locked for some time after the start.
                Err(error) if error.code == "keyStore" => tokio::time::sleep(Duration::from_secs(10)).await,
                Err(error) => return app.log().failure("the connection to the devices", &error),
                Ok(()) => return,
            }
        }
    });
}

/// Connects to the devices from the last time. Without any, there is no network and no question for the key store.
/// A command that needs the devices also calls this, because it can come before the work of `start` is done.
pub(crate) async fn resume(app: &App) -> Result<()> {
    if current(app).is_some() {
        return Ok(());
    }
    let _gate = app.devices().gate.lock().await;
    if current(app).is_some() || !app.store()?.has_any(DEVICE)? {
        return Ok(());
    }
    match saved_key(app).await? {
        Some(key) => connect(app, key).map(|_| ()),
        // For example after a move to a new computer without the key store. The others do not know a new key.
        None => forget(app, true).await,
    }
}

async fn saved_key(app: &App) -> Result<Option<SecretKey>> {
    let text = app.secrets()?.get(SESSION).await?;
    let secret = text.and_then(|text| serde_json::from_str::<SessionSecret>(&text).ok());
    Ok(secret.and_then(|secret| secret.key.parse().ok()))
}

/// The key of this device. The caller holds the gate.
async fn own_key(app: &App) -> Result<SecretKey> {
    if let Some(session) = current(app) {
        return Ok(session.key.clone());
    }
    if let Some(key) = saved_key(app).await? {
        return Ok(key);
    }
    let key = SecretKey::generate();
    let secret = SessionSecret {
        key: hex(&key.to_bytes()),
    };
    app.secrets()?.set(SESSION, &serde_json::to_string(&secret)?).await?;
    Ok(key)
}

fn own_info(app: &App, key: &SecretKey) -> DeviceInfo {
    DeviceInfo {
        id: key.public().to_string(),
        name: app.config().device_name.clone(),
        computer: app.config().computer,
    }
}

fn current(app: &App) -> Option<Arc<Session>> {
    lock(&app.devices().session).clone()
}

/// The session of a bound handle. A late task of a closed library gets nothing.
pub(crate) fn session_of(app: &App) -> Option<Arc<Session>> {
    app.store().ok()?;
    current(app)
}

/// Starts the sync with the devices of the group. The caller holds the gate.
fn connect(app: &App, key: SecretKey) -> Result<Arc<Session>> {
    if let Some(session) = current(app) {
        refresh(&session)?;
        return Ok(session);
    }
    let bound = app.bound();
    let own = own_info(app, &key);
    app.devices().rest.stay(sync::rest::LONG);
    add(&bound, &own)?;
    let session = Arc::new(Session {
        devices: watch::channel(group(&*bound.store()?)?).0,
        app: bound,
        key,
        engine: Mutex::default(),
        work: Mutex::default(),
        relay: backup::Waiting::default(),
    });
    let worker = session.clone();
    *lock(&session.work) = Some(tokio::spawn(async move { sync::run(&worker).await }));
    *lock(&app.devices().session) = Some(session.clone());
    session.app.emit("devices.changed", ());
    // Another device possibly removed this one before the app ended.
    refresh(&session)?;
    Ok(session)
}

/// Writes the record of a device, if it says something new.
fn add(app: &App, device: &DeviceInfo) -> Result<()> {
    let record = DeviceRecord {
        name: device.name.clone(),
        computer: device.computer,
    };
    if app.store()?.get::<DeviceRecord>(DEVICE, &device.id)?.as_ref() == Some(&record) {
        return Ok(());
    }
    app.put(DEVICE, &device.id, &record)
}

fn group(store: &Store) -> Result<Vec<DeviceInfo>> {
    let removed: BTreeSet<String> = store.list::<Value>(REMOVED)?.into_iter().map(|(id, _)| id).collect();
    let devices = store.list::<DeviceRecord>(DEVICE)?.into_iter();
    Ok(devices
        .filter(|(id, _)| !removed.contains(id))
        .map(|(id, record)| DeviceInfo {
            id,
            name: record.name,
            computer: record.computer,
        })
        .collect())
}

pub(crate) fn is_removed(app: &App, id: &str) -> bool {
    app.store()
        .and_then(|store| store.is_known(REMOVED, id))
        .unwrap_or(false)
}

/// `true` if records of these kinds can change the group.
pub(crate) fn is_about_devices(kinds: &Value) -> bool {
    let kinds = kinds.as_array().into_iter().flatten();
    kinds
        .filter_map(Value::as_str)
        .any(|kind| matches!(kind, DEVICE | REMOVED | backup::RELAY))
}

/// Reads the group again after a change of the records.
pub(crate) fn refresh(session: &Arc<Session>) -> Result<()> {
    let id = session.key.public().to_string();
    if is_removed(&session.app, &id) {
        was_removed(&session.app, session.key.public());
        return Ok(());
    }
    let new = group(&*session.app.store()?)?;
    let changed = session.devices.send_if_modified(|old| {
        let changed = *old != new;
        *old = new;
        changed
    });
    if changed {
        session.app.emit("devices.changed", ());
    }
    Ok(())
}

/// Another device removed this one. The end of the session stops the caller, so the work runs in its own task.
pub(crate) fn was_removed(app: &App, key: PublicKey) {
    let app = app.unbound();
    tokio::spawn(async move {
        let _gate = app.devices().gate.lock().await;
        if current(&app).is_some_and(|session| session.key.public() == key) {
            let result = forget(&app, true).await;
            app.log().result(
                "removed by another device",
                std::time::Instant::now(),
                &result.map(|()| Value::Null),
            );
        }
    });
}

/// Ends the connections. `wait` also waits for the network to close.
async fn disconnect(app: &App, wait: bool) {
    let Some(session) = lock(&app.devices().session).take() else {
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

/// Leaves the group on this device. The books and notes stay. The next connection uses a new key, because the old one is
/// removed for ever. The caller holds the gate.
async fn forget(app: &App, removed: bool) -> Result<()> {
    disconnect(app, false).await;
    // The records go without a trace. As deleted records, they would later remove the devices of the next group.
    app.store()?.erase(&[DEVICE, REMOVED, backup::RELAY], sync::LOCAL)?;
    app.update_state(|state| {
        if let AppState::Open { removed: old, .. } = state {
            *old = removed;
        }
    });
    app.emit("devices.changed", ());
    app.secrets()?.delete(SESSION).await
}

impl App {
    /// Closes the library, for example before the app ends.
    pub async fn close(&self) {
        let app = self.unbound();
        pairing::hide(&app);
        let _gate = app.devices().gate.lock().await;
        // This comes first. From here on, a late task reaches nothing.
        app.open(AppState::Closed, None);
        disconnect(&app, true).await;
        app.log().info("exit");
    }
}

// ---- Commands ----

fn list(app: &App) -> Result<Vec<Device>> {
    let store = app.store()?;
    let Some(session) = session_of(app) else {
        return Ok(vec![Device {
            id: "this".into(),
            name: app.config().device_name.clone(),
            computer: app.config().computer,
            current: true,
            online: true,
            last_seen_at: None,
        }]);
    };
    let own = session.key.public().to_string();
    let engine = lock(&session.engine).clone();
    let devices = session.devices.borrow().clone().into_iter().map(|device| {
        let current = device.id == own;
        Device {
            current,
            online: current || engine.as_ref().is_some_and(|engine| engine.is_connected(&device.id)),
            last_seen_at: store.local(&sync::seen(&device.id)).ok().flatten(),
            id: device.id,
            name: device.name,
            computer: device.computer,
        }
    });
    let mut devices: Vec<Device> = devices.collect();
    // The keys are random, so an order by name is the one that the user can follow.
    devices.sort_by(|a, b| (!a.current, &a.name, &a.id).cmp(&(!b.current, &b.name, &b.id)));
    Ok(devices)
}

/// Removes another device from the group. With the ID of this device, this device leaves.
async fn remove(app: &App, id: &str) -> Result<()> {
    resume(app).await?;
    let _gate = app.devices().gate.lock().await;
    let none = || Error::not_found("the device");
    let session = current(app).ok_or_else(none)?;
    if !session.devices.borrow().iter().any(|device| device.id == id) {
        // Another device was faster.
        return if is_removed(app, id) { Ok(()) } else { Err(none()) };
    }
    session.app.put(REMOVED, id, &json!({}))?;
    if id != session.key.public().to_string() {
        return refresh(&session);
    }
    // A device that is off keeps this one in its list until the user removes it there.
    let _ = tokio::time::timeout(LEAVE_LIMIT, sync::tell_all(&session.app)).await;
    forget(app, false).await
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl App {
    /// The name of this device in its records and claims.
    pub(crate) fn device_id(&self) -> Result<String> {
        match self.state() {
            AppState::Open { device_id, .. } => Ok(device_id),
            AppState::Closed => Err(Error::new("closed", "the library is not open")),
        }
    }
}

/// Opens a library with a fixed ID and without the books of the packs, so a test starts with an empty shelf.
pub fn open_for_test(app: &App) -> Result<()> {
    let directory: PathBuf = app.config().data.join(DIRECTORY).join("test");
    std::fs::create_dir_all(&directory)?;
    let stand_ins = app.stand_ins();
    app.use_stand_ins(crate::StandIns {
        packs: stand_ins.packs.clone().or(Some(PathBuf::new())),
        ..(*stand_ins).clone()
    });
    let state = AppState::Open {
        library_id: "test".into(),
        device_id: "test".into(),
        first_run: false,
        removed: false,
    };
    app.open(state, Some(Arc::new(Store::open(&directory.join(DATABASE), "test")?)));
    Ok(())
}
