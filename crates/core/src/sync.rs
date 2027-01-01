//! Sync between the devices of the user. See docs/spec.md section 6.
//!
//! Each device reads the new records of the other devices and merges them. It keeps a cursor per device.

mod books;
pub mod network;
pub mod protocol;
pub mod rest;
pub mod syncthing;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh::endpoint::{Connection, ConnectionError, Incoming, RecvStream, SendStream};
use iroh::{Endpoint, PublicKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep, sleep_until, timeout, timeout_at};

use crate::ai::{AiSource, Offer, Prompt};
use crate::app::{args, reply, unknown};
use crate::devices::{self, DeviceInfo, Session, lock, session_of};
use crate::log::short;
use crate::store::{Cursor, now_ms};
use crate::{App, Error, Result, ai, plugins, translation};
use books::{BookProgress, Download};
use protocol::{REPLY_LIMIT, Reply, Request, ask, gone, quiet, read, read_reply, unexpected, write};
use rest::{LONG, Rest, SHORT, Screen};

const INTERVAL: Duration = Duration::from_secs(30);
const AFTER_WRITE: Duration = Duration::from_secs(2);
/// The same while the screen is off.
const AFTER_LAST_WRITE: Duration = Duration::from_millis(200);
/// The pauses in seconds before the tries of one exchange.
const PAUSES: [u64; 5] = [0, 1, 2, 4, 8];
/// The other device reads all new records before it answers.
const CHANGED_LIMIT: Duration = Duration::from_secs(60);
/// How long a question waits for the computers before it uses another way.
const FIND_LIMIT: Duration = Duration::from_secs(4);
/// A device that did not answer now does not get another try from a question in this time.
const UNREACHABLE: Duration = Duration::from_secs(5);
/// A device that does not have a book gets the same question again only after this time.
const NO_BOOK: Duration = Duration::from_secs(5 * 60);
/// How often the interface gets the progress of a download.
const SHOW_INTERVAL: Duration = Duration::from_secs(2);
const LAST_SYNC: &str = "lastSyncAt";
/// The starts of the names of all local values of this module.
pub const LOCAL: &[&str] = &[LAST_SYNC, "cursor ", "seen "];
/// Two clocks that differ by less than this agree.
const SAME_TIME_MS: u64 = 2 * 60 * 1000;

/// The name of the local value with the time when another device was last online.
pub fn seen(device_id: &str) -> String {
    format!("seen {device_id}")
}

/// The same shape as `SyncState` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_sync_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    #[default]
    Idle,
    Syncing,
    Offline,
    Failed,
}

/// The connections to the other devices.
pub struct Engine {
    app: App,
    endpoint: Endpoint,
    local: Option<PathBuf>,
    peers: Mutex<Vec<Arc<Peer>>>,
    preferred_computer: Mutex<Option<PublicKey>>,
    tasks: Mutex<JoinSet<()>>,
    books: Notify,
    /// The connection and the book that is not there, with the time of the answer.
    without_book: Mutex<HashMap<(usize, String), Instant>>,
    /// The last time when the user opened a book that is on another device.
    wanted_at: Mutex<Option<Instant>>,
    covers: Notify,
    keys: Notify,
    progress: Mutex<Progress>,
    book_progress: Mutex<BookProgress>,
}

#[derive(Default)]
struct Progress {
    busy: usize,
    last_sync_at: Option<u64>,
    /// A problem with the files of the books, for example a full disk.
    book_error: Option<&'static str>,
    sent: Option<SyncState>,
}

/// Another device of the user.
struct Peer {
    info: DeviceInfo,
    key: PublicKey,
    /// Both devices can connect at the same time, so there can be more than one. The last one is the newest.
    connections: Mutex<Vec<Connection>>,
    /// Holds the time of the last failure. The lock keeps two tasks from connecting at the same time.
    dial: tokio::sync::Mutex<Option<Instant>>,
    pull: tokio::sync::Mutex<()>,
    exchange: tokio::sync::Mutex<()>,
    check: Mutex<Option<Check>>,
    catch_up: tokio::sync::Mutex<()>,
    /// The result of the last exchange. `None` before the first one.
    result: Mutex<Option<std::result::Result<(), &'static str>>>,
}

#[derive(Clone)]
struct ComputerStatus {
    connection: Connection,
    answers: bool,
    offers: bool,
}

/// The answer of a computer to the question if it can answer. All callers share one check and its start, because the
/// interface asks again at each event. Otherwise each of them waits again for a computer that stopped.
#[derive(Clone)]
struct Check {
    start: Instant,
    /// `None` while the check runs. `Some(None)` means that the computer is not reachable.
    result: watch::Receiver<Option<Option<ComputerStatus>>>,
}

/// Who can answer a question of this device now.
#[derive(Debug, PartialEq)]
pub enum Computer {
    /// This computer answers.
    Answers(String),
    /// This computer is online, but it has no AI source.
    NoSource(String),
    /// No computer is online.
    Offline,
}

#[derive(Deserialize)]
struct Show {
    screen: Screen,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "screen" => {
            let Show { screen } = args(value)?;
            send_last(app, |rest| rest.show(screen));
            reply(())
        }
        "state" => reply(state(app)),
        "progress" => {
            let books = engine(app).map(|engine| lock(&engine.book_progress).clone());
            reply(books.unwrap_or_default())
        }
        "now" => {
            if let Some(engine) = awake(app, SHORT).await {
                engine.endpoint.network_change().await;
                let _busy = engine.busy();
                engine.exchange_all(false).await;
            }
            reply(state(app))
        }
        _ => Err(unknown(action)),
    }
}

/// The system tells the shell of a phone when the app leaves the screen. The interface can hear about it later.
pub fn set_background(app: &App, is_background: bool) {
    send_last(app, |rest| rest.set_background(is_background));
}

/// The screen of the phone is off or on. See `Rest::set_off`.
pub fn set_screen_off(app: &App, is_off: bool) {
    send_last(app, |rest| rest.set_off(is_off));
}

/// Changes what the user sees, and sends the last changes if the app is hidden now.
fn send_last(app: &App, change: impl FnOnce(&Rest) -> bool) {
    // The other devices need the computer when nobody looks at it.
    if app.config().computer {
        return;
    }
    let rest = &app.devices().rest;
    let was_unseen = rest.is_unseen();
    if change(rest)
        && let Some(engine) = engine(app)
    {
        engine.start_exchange(false);
    }
    if was_unseen && !rest.is_unseen() {
        let after = app.clone();
        app.spawn(async move {
            sleep(rest::BACK).await;
            after.ai().look_at_queue();
        });
    }
}

fn engine(app: &App) -> Option<Arc<Engine>> {
    lock(&session_of(app)?.engine).clone()
}

/// Opens the network if it rests, and keeps it open for this time.
async fn awake(app: &App, time: Duration) -> Option<Arc<Engine>> {
    app.store().ok()?;
    if session_of(app).is_none() {
        let _ = devices::resume(app).await;
    }
    session_of(app)?;
    if !app.config().computer {
        app.devices().rest.stay(time);
        if engine(app).is_none() {
            app.devices().rest.open().await;
        }
    }
    engine(app)
}

/// Tells the other devices to read the new records now, also if the network rests.
pub async fn tell_all(app: &App) {
    let is_open = engine(app).is_some();
    if let Some(engine) = awake(app, SHORT).await {
        match is_open {
            true => engine.tell_all().await,
            false => engine.exchange_all(false).await,
        }
    }
}

/// The changes that another device must see now, because it works on them. The others can wait.
fn is_urgent(kinds: &Value) -> bool {
    let mut kinds = kinds.as_array().into_iter().flatten().filter_map(Value::as_str);
    devices::is_about_devices(&Value::from_iter(kinds.clone()))
        || kinds.any(|kind| [ai::QUESTION, translation::JOB, plugins::JOB].contains(&kind))
}

/// The user opened a book that is on another device.
pub fn look_for_books(app: &App) {
    app.devices().rest.stay(LONG);
    if let Some(engine) = engine(app) {
        *lock(&engine.wanted_at) = Some(Instant::now());
        engine.look_for_books();
        // The other device is possibly there again since the last regular exchange.
        engine.start_exchange(false);
    }
}

fn state(app: &App) -> SyncState {
    if let Some(engine) = engine(app) {
        return engine.state(&lock(&engine.progress));
    }
    SyncState {
        status: Status::Idle,
        last_sync_at: app.store().ok().and_then(|store| store.local(LAST_SYNC).ok().flatten()),
        error_code: None,
    }
}

/// Looks for a computer that is online and has an AI source.
pub async fn computer_online(app: &App) -> Computer {
    let Some(engine) = awake(app, LONG).await else {
        return Computer::Offline;
    };
    match engine.find_computer().await {
        Some((peer, _, true)) => Computer::Answers(peer.info.name.clone()),
        Some((peer, _, false)) => Computer::NoSource(peer.info.name.clone()),
        None => Computer::Offline,
    }
}

/// Asks a computer of the user. It runs `ai::Work` there. The same contract as `Work::follow`.
/// The name is the name of the service. The code `noComputer` means that no computer got the question.
pub async fn ask_computer(app: &App, prompt: Prompt, text: mpsc::Sender<String>) -> Result<String> {
    let none = || Error::new("noComputer", "no computer is online");
    let engine = awake(app, LONG).await.ok_or_else(none)?;
    let _hold = app.devices().rest.hold();
    let Some((_, connection, true)) = engine.find_computer().await else {
        return Err(none());
    };
    let question = Request::Ask { prompt };
    let mut receive = protocol::send(&connection, &question).await.map_err(|_| none())?;
    // The end of this future drops `receive`. The computer sees this and stops the answer.
    loop {
        match read_reply(&mut receive).await? {
            Reply::Text { text: piece } => {
                if text.send(piece).await.is_err() {
                    return Err(Error::new("stopped", "nobody waits for the answer"));
                }
            }
            Reply::Done { name } => return Ok(name),
            _ => return Err(unexpected()),
        }
    }
}

/// The first question to a program for its models can take the shell lookup plus the program timeout.
const OFFER_LIMIT: Duration = Duration::from_secs(30);

/// Sends one request to the computer that answers the questions. This does not close a connection that is slow.
async fn request_computer(app: &App, request: &Request) -> Result<Reply> {
    let none = || Error::new("noComputer", "no computer is online");
    let engine = awake(app, LONG).await.ok_or_else(none)?;
    let _hold = app.devices().rest.hold();
    let (_, connection, _) = engine.find_computer().await.ok_or_else(none)?;
    let answer = async {
        let mut receive = protocol::send(&connection, request).await?;
        read_reply(&mut receive).await
    };
    timeout(OFFER_LIMIT, answer).await.map_err(gone)?
}

/// The models of the computer that answers the questions of this device. `None` if no computer is there, or if its app
/// is older.
pub async fn remote_offer(app: &App) -> Option<Offer> {
    match request_computer(app, &Request::Offer).await {
        Ok(Reply::Offer { offer }) => Some(offer),
        Ok(_) => None,
        // A phone with its own AI also asks, and often no computer is on.
        Err(error) if error.code == "noComputer" => None,
        Err(error) => {
            app.log().failure("models of the computer", &error);
            None
        }
    }
}

pub async fn select_remote(app: &App, source: AiSource) -> Result<()> {
    match request_computer(app, &Request::Select { source }).await? {
        Reply::Done { .. } => Ok(()),
        _ => Err(unexpected()),
    }
}

/// Runs the sync until this device leaves the group or the app ends.
pub async fn run(session: &Arc<Session>) {
    let rest = session.app.devices().rest.clone();
    rest.set_open(false);
    let mut events = session.app.subscribe();
    let writes = async {
        loop {
            match events.recv().await {
                Ok(event) if event.name == "records.changed" && event.data["remote"] == false => {
                    rest.wrote(is_urgent(&event.data["kinds"]));
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => rest.wrote(false),
                Err(RecvError::Closed) => return,
            }
        }
    };
    let work = async {
        loop {
            rest.until_awake().await;
            let _running = rest.run();
            let engine = open(session).await;
            let mut known = session.devices.subscribe();
            let own_id = session.key.public().to_string();
            // Load the peers before callers wake up, so `find_computer` never sees an empty list.
            let has_peers = engine.load_devices(known.borrow_and_update().clone(), &own_id);
            *lock(&session.engine) = Some(engine.clone());
            rest.set_open(true);
            engine.update(|_| {});
            if has_peers {
                // The other device gets the same list at almost the same time, so the first try can be too early.
                // Electronic paper and a hidden app try only one time. A computer that is off costs energy.
                engine.start_exchange(rest.is_normal());
            }
            tokio::select! {
                _ = async { tokio::join!(engine.schedule(session, known), engine.get_books(), engine.get_covers(), engine.get_keys()) } => {}
                () = rest.until_rest() => {}
                () = session.relay.changed() => {}
            }
            // The interface gets no event. It would ask for the state again, and that opens the network.
            *lock(&session.engine) = None;
            rest.set_open(false);
            engine.close(true).await;
            if rest.is_hidden() {
                session.app.log().info("sync paused");
            }
        }
    };
    tokio::join!(writes, work);
}

async fn open(session: &Arc<Session>) -> Arc<Engine> {
    let local = session.app.stand_ins().network.clone();
    let endpoint = loop {
        let backup = devices::backup_transport(session);
        match network::open(session.key.clone(), protocol::ALPN, local.as_deref(), backup).await {
            Ok(endpoint) => break endpoint,
            Err(error) => {
                session.app.log().failure("sync network", &error);
                sleep(INTERVAL).await;
            }
        }
    };
    let last_sync_at = session.app.store().and_then(|store| store.local(LAST_SYNC));
    Arc::new(Engine {
        app: session.app.clone(),
        endpoint,
        local,
        peers: Mutex::default(),
        preferred_computer: Mutex::default(),
        tasks: Mutex::default(),
        books: Notify::new(),
        without_book: Mutex::default(),
        wanted_at: Mutex::default(),
        covers: Notify::new(),
        keys: Notify::new(),
        progress: Mutex::new(Progress {
            last_sync_at: last_sync_at.ok().flatten(),
            ..Progress::default()
        }),
        book_progress: Mutex::default(),
    })
}

impl Engine {
    fn rest(&self) -> &Rest {
        &self.app.devices().rest
    }

    async fn schedule(self: &Arc<Self>, session: &Arc<Session>, mut known: watch::Receiver<Vec<DeviceInfo>>) {
        let mut events = self.app.subscribe();
        let mut tick = tokio::time::interval(INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut write_at = None;
        let own_id = session.key.public().to_string();
        loop {
            tokio::select! {
                incoming = self.endpoint.accept() => match incoming {
                    Some(incoming) => {
                        let engine = self.clone();
                        self.spawn(async move { engine.accept(incoming).await });
                    }
                    None => return,
                },
                event = events.recv() => {
                    // The lost events can contain a write and a new device.
                    let (local, group) = match event {
                        Ok(event) if event.name == "records.changed" => {
                            let kinds = &event.data["kinds"];
                            let is_now = self.rest().sends_all() || is_urgent(kinds);
                            (event.data["remote"] == false && is_now, devices::is_about_devices(kinds))
                        }
                        Ok(_) => (false, false),
                        Err(_) => (true, true),
                    };
                    if group && let Err(error) = devices::refresh(session) {
                        self.app.log().failure("the list of devices", &error);
                    }
                    if local {
                        let pause = if self.rest().is_off() { AFTER_LAST_WRITE } else { AFTER_WRITE };
                        write_at.get_or_insert_with(|| Instant::now() + pause);
                    }
                }
                () = sleep_until(write_at.unwrap_or_else(Instant::now)), if write_at.is_some() => {
                    write_at = None;
                    self.start_exchange(false);
                }
                _ = tick.tick() => if self.rest().is_normal() {
                    self.start_exchange(false);
                },
                changed = known.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    let devices = known.borrow_and_update().clone();
                    if self.use_devices(devices, &own_id) {
                        // The other device gets the same list at almost the same time, so the first try can be too early.
                        // Electronic paper and a hidden app try only one time. A computer that is off costs energy.
                        self.start_exchange(self.rest().is_normal());
                    }
                }
            }
        }
    }

    /// Runs a task that ends with this engine.
    fn spawn(&self, task: impl Future<Output = ()> + Send + 'static) {
        let mut tasks = lock(&self.tasks);
        while tasks.try_join_next().is_some() {}
        tasks.spawn(task);
    }

    /// Stops all work. `wait` waits until the other devices know about it.
    pub async fn close(&self, wait: bool) {
        lock(&self.tasks).abort_all();
        let endpoint = self.endpoint.clone();
        let close = tokio::spawn(async move {
            let _ = timeout(Duration::from_secs(3), endpoint.close()).await;
        });
        if wait {
            let _ = close.await;
        }
    }

    // ---- The other devices ----

    /// Keeps the connections of devices that are still in the list, and closes the others. Returns `true` for a new device.
    fn use_devices(&self, devices: Vec<DeviceInfo>, own_id: &str) -> bool {
        let is_new = self.load_devices(devices, own_id);
        self.update(|_| {});
        is_new
    }

    fn load_devices(&self, devices: Vec<DeviceInfo>, own_id: &str) -> bool {
        let mut peers = lock(&self.peers);
        let old = std::mem::take(&mut *peers);
        let mut is_new = false;
        for info in devices.into_iter().filter(|info| info.id != own_id) {
            let Ok(key) = info.id.parse::<PublicKey>() else {
                continue;
            };
            match old.iter().find(|peer| peer.key == key && peer.info == info) {
                Some(peer) => peers.push(peer.clone()),
                None => {
                    is_new = true;
                    peers.push(Arc::new(Peer {
                        info,
                        key,
                        connections: Mutex::default(),
                        dial: tokio::sync::Mutex::default(),
                        pull: tokio::sync::Mutex::default(),
                        exchange: tokio::sync::Mutex::default(),
                        check: Mutex::default(),
                        catch_up: tokio::sync::Mutex::default(),
                        result: Mutex::default(),
                    }));
                }
            }
        }
        for peer in old {
            if !peers.iter().any(|kept| Arc::ptr_eq(kept, &peer)) {
                lock(&peer.connections)
                    .drain(..)
                    .for_each(|connection| self.refuse(&connection));
            }
        }
        is_new
    }

    fn all(&self) -> Vec<Arc<Peer>> {
        lock(&self.peers).clone()
    }

    fn is_member(&self, peer: &Arc<Peer>) -> bool {
        lock(&self.peers).iter().any(|known| Arc::ptr_eq(known, peer))
    }

    pub fn is_connected(&self, device_id: &str) -> bool {
        self.all()
            .iter()
            .any(|peer| peer.info.id == device_id && peer.live().is_some())
    }

    /// Uses a connection only while the device is in the list. Both sides call this, so both sides check.
    fn adopt(self: &Arc<Self>, peer: &Arc<Peer>, connection: Connection) -> Result<()> {
        // The lock of the list stays until the end, so a removal at the same time finds the connection.
        let peers = lock(&self.peers);
        if connection.remote_id() != peer.key || !peers.iter().any(|known| Arc::ptr_eq(known, peer)) {
            self.refuse(&connection);
            return Err(gone(()));
        }
        let mut connections = lock(&peer.connections);
        connections.retain(|old| old.close_reason().is_none());
        connections.push(connection.clone());
        drop(connections);
        self.app.log().info(&format!("sync {} connected", short(&peer.info.id)));
        // A check that waits for an older connection says nothing about this one.
        *lock(&peer.check) = None;
        // A download can still wait for the old connection of a device that stopped. It then tries again at once.
        self.look_for_books();
        let (engine, peer) = (self.clone(), peer.clone());
        self.spawn(async move { engine.serve(peer, connection).await });
        drop(peers);
        self.update(|_| {});
        Ok(())
    }

    async fn accept(self: Arc<Self>, incoming: Incoming) {
        let handshake = async { incoming.accept().ok()?.await.ok() };
        let Ok(Some(connection)) = timeout(REPLY_LIMIT, handshake).await else {
            return;
        };
        let peer = self.all().into_iter().find(|peer| peer.key == connection.remote_id());
        match peer {
            Some(peer) => {
                let old = lock(&peer.connections).clone();
                if self.adopt(&peer, connection).is_err() {
                    return;
                }
                self.catch_up(&peer);
                // The app of the other device possibly started again, and then the old connections are dead. `ask` closes a
                // silent connection, so nothing waits for it any longer.
                for connection in old {
                    let _ = ask(&connection, &Request::Status, FIND_LIMIT).await;
                }
            }
            None => self.refuse(&connection),
        }
    }

    /// Repeats an exchange that failed because the device was away. Other errors, for example a wrong clock, come again at
    /// once, so they wait for the regular exchange. Only one repetition runs at a time.
    fn catch_up(self: &Arc<Self>, peer: &Arc<Peer>) {
        if *lock(&peer.result) == Some(Err(gone(()).code)) {
            let (engine, peer) = (self.clone(), peer.clone());
            self.spawn(async move {
                if let Ok(_one) = peer.catch_up.try_lock() {
                    engine.exchange(&peer, false).await;
                }
            });
        }
    }

    async fn connect(self: &Arc<Self>, peer: &Arc<Peer>) -> Result<Connection> {
        // Do not wait here for a try to connect while the other device connected already.
        if let Some(connection) = peer.live() {
            return Ok(connection);
        }
        let mut failed_at = peer.dial.lock().await;
        if let Some(connection) = peer.live() {
            return Ok(connection);
        }
        let backup = devices::backup_address(&self.app, &peer.info.id);
        match network::connect(&self.endpoint, peer.key, protocol::ALPN, self.local.as_deref(), backup).await {
            Ok(connection) => {
                self.adopt(peer, connection.clone())?;
                *failed_at = None;
                Ok(connection)
            }
            Err(error) => {
                *failed_at = Some(Instant::now());
                Err(error)
            }
        }
    }

    // ---- Sync ----

    fn start_exchange(self: &Arc<Self>, patient: bool) {
        let engine = self.clone();
        self.spawn(async move { engine.exchange_all(patient).await });
    }

    /// Reads and sends the new records of all devices.
    async fn exchange_all(self: &Arc<Self>, patient: bool) {
        let _sending = self.rest().sends();
        let mut tasks = JoinSet::new();
        for peer in self.all() {
            let engine = self.clone();
            tasks.spawn(async move { engine.exchange(&peer, patient).await });
        }
        while tasks.join_next().await.is_some() {}
    }

    /// Tries again soon while the other device is there. A device that is not reachable gets another try only if the
    /// exchange is `patient`, because each try costs energy. The regular exchange and `accept` come back to it later.
    async fn exchange(self: &Arc<Self>, peer: &Arc<Peer>, patient: bool) {
        let _hold = self.rest().hold();
        let mut was_there = true;
        for pause in PAUSES {
            tokio::select! {
                () = sleep(Duration::from_secs(pause)) => {}
                // Nobody waits for a device that is off. The next look at the app tries again.
                () = self.rest().until_hidden(), if !was_there => return,
            }
            let _one = peer.exchange.lock().await;
            let connection = self.connect(peer).await;
            let result = async {
                let connection = connection.as_ref().map_err(gone)?;
                let (pulled, mut pushed) = tokio::join!(self.pull(peer, connection), push(connection));
                if matches!(&pushed, Err(error) if error.code == "clockAhead") && self.repair_clocks(connection).await?
                {
                    pushed = push(connection).await;
                }
                pulled.and(pushed)
            }
            .await;
            if connection.as_ref().is_ok_and(says_removed) {
                return devices::was_removed(&self.app, self.endpoint.id());
            }
            was_there = connection.is_ok_and(|connection| !is_refused(&connection));
            let again = matches!(&result, Err(error) if error.code == "deviceOffline") && (was_there || patient);
            self.finish_exchange(peer, result);
            if !again {
                return;
            }
        }
    }

    /// Repairs the records of this device after its clock was wrong for some time. The clock is good again only if the
    /// other device has the same time. Otherwise the user must correct one of them.
    async fn repair_clocks(&self, connection: &Connection) -> Result<bool> {
        let (Reply::Status { time: Some(time), .. }, _) = ask(connection, &Request::Status, REPLY_LIMIT).await? else {
            return Ok(false);
        };
        if time.abs_diff(now_ms()) > SAME_TIME_MS {
            return Ok(false);
        }
        self.app.log().info("records with a wrong time get the time of now");
        self.app.store()?.repair_clocks()?;
        Ok(true)
    }

    /// Tells the devices that are online to read the new records now.
    async fn tell_all(&self) {
        let mut tasks = JoinSet::new();
        for connection in self.all().iter().filter_map(|peer| peer.live()) {
            tasks.spawn(async move { push(&connection).await });
        }
        while tasks.join_next().await.is_some() {}
    }

    fn finish_exchange(&self, peer: &Peer, result: Result<()>) {
        if result.is_ok() {
            self.rest().sent();
            let now = now_ms();
            if let Ok(store) = self.app.store() {
                let _ = store.set_local(LAST_SYNC, &now);
                let _ = store.set_local(&seen(&peer.info.id), &now);
            }
            self.update(|progress| progress.last_sync_at = Some(now));
        }
        let new = result.as_ref().map(|_| ()).map_err(|error| error.code);
        let old = lock(&peer.result).replace(new);
        // An exchange runs every 30 seconds, so only a change gets a line.
        if old != Some(new) {
            let name = format!("sync {}", short(&peer.info.id));
            match &result {
                Ok(()) => self.app.log().info(&format!("{name} ok")),
                // The other device is not on. This is not a problem.
                Err(error) if error.code == "deviceOffline" => self.app.log().info(&format!("{name} offline")),
                Err(error) => self.app.log().failure(&name, error),
            }
        }
        self.update(|_| {});
        // The other device can have a file that was missing before.
        self.look_for_books();
    }

    /// Reads the new records of another device.
    async fn pull(self: &Arc<Self>, peer: &Arc<Peer>, connection: &Connection) -> Result<()> {
        let _one = peer.pull.lock().await;
        let store = self.app.store()?;
        let name = format!("cursor {}", peer.info.id);
        let after = store.local::<Cursor>(&name)?;
        let (mut reply, mut stream) = ask(connection, &Request::Records { after }, REPLY_LIMIT).await?;
        let mut changed = false;
        let mut busy = None;
        loop {
            let Reply::Records { page } = reply else {
                return Err(unexpected());
            };
            if !page.records.is_empty() {
                busy.get_or_insert_with(|| self.busy());
                let count = page.records.len();
                let from = short(&peer.info.id);
                self.app.log().info(&format!("sync {from} sent {count} records"));
                let (app, store, name) = (self.app.clone(), store.clone(), name.clone());
                let merge = move || {
                    let merged = app.merge(page.records)?;
                    // The cursor comes after the records. After a crash between them, the same records come again.
                    store.set_local(&name, &page.cursor)?;
                    Ok::<_, Error>(!merged.is_empty())
                };
                changed |= tokio::task::spawn_blocking(merge).await.map_err(|_| stopped())??;
            }
            if !page.more {
                break;
            }
            reply = quiet(REPLY_LIMIT, read_reply(&mut stream)).await??;
        }
        if changed {
            // A computer that changes something all the time must not keep a hidden app awake.
            if !self.rest().is_hidden() {
                self.look_for_books();
            }
            // The third device can be connected to this device only.
            for other in self.all() {
                let Some(connection) = other.live().filter(|_| !Arc::ptr_eq(&other, peer)) else {
                    continue;
                };
                self.spawn(async move {
                    let _ = push(&connection).await;
                });
            }
        }
        Ok(())
    }

    /// Looks for the files, the covers and the keys that this device needs.
    fn look_for_books(&self) {
        self.books.notify_one();
        self.covers.notify_one();
        self.keys.notify_one();
    }

    /// Gets missing books one after the other. The records do not wait for them.
    async fn get_books(self: &Arc<Self>) {
        loop {
            self.books.notified().await;
            let _hold = self.rest().hold();
            let mut error = None;
            let mut tried = HashSet::new();
            // The list is new for each book, so a book that the user opens now is the next one.
            while let Some(file) = self
                .missing_books()
                .await
                .into_iter()
                .find(|file| !tried.contains(file))
            {
                for peer in self.all() {
                    let Some(connection) = peer.live() else {
                        continue;
                    };
                    let id = (connection.stable_id(), file.clone());
                    let asked_at = lock(&self.without_book).get(&id).copied();
                    // The computer possibly gets the book of the user just now.
                    let is_wanted = lock(&self.wanted_at).is_some_and(|at| at.elapsed() < LONG);
                    if !is_wanted && asked_at.is_some_and(|at| at.elapsed() < NO_BOOK) {
                        continue;
                    }
                    let _busy = self.busy();
                    match self.get_book(&peer, &connection, &file).await {
                        Ok(()) => break,
                        Err(problem) if problem.code == "deviceOffline" => {}
                        Err(problem) if problem.code == "noBook" => {
                            lock(&self.without_book).insert(id, Instant::now());
                        }
                        Err(problem) => error = Some(problem.code),
                    }
                }
                tried.insert(file);
            }
            self.update(|progress| progress.book_error = error);
        }
    }

    async fn missing_books(&self) -> Vec<String> {
        let app = self.app.clone();
        let list = tokio::task::spawn_blocking(move || books::missing(&app)).await;
        let missing = list.ok().and_then(Result::ok).unwrap_or_default();
        self.show_books(|books| {
            books.missing = missing.len();
            // The user can delete a book after its download stopped.
            let is_missing = |download: &Download| missing.iter().any(|file| file.starts_with(&download.book_id));
            books.download = books.download.take().filter(is_missing);
        });
        missing
    }

    /// Gets the covers of the books that stay on the other devices.
    async fn get_covers(self: &Arc<Self>) {
        // The connections that have no such cover, or that lead to an older app. `None` stands for all covers.
        let mut without: HashSet<(usize, Option<String>)> = HashSet::new();
        loop {
            self.covers.notified().await;
            let _hold = self.rest().hold();
            let app = self.app.clone();
            let list = tokio::task::spawn_blocking(move || crate::library::missing_covers(&app)).await;
            let mut fresh = 0;
            for file in list.ok().and_then(Result::ok).unwrap_or_default() {
                for connection in self.all().iter().filter_map(|peer| peer.live()) {
                    let id = connection.stable_id();
                    if without.contains(&(id, None)) || without.contains(&(id, Some(file.clone()))) {
                        continue;
                    }
                    match books::get_cover(&self.app, &connection, &file).await {
                        Ok(()) => {
                            fresh += 1;
                            break;
                        }
                        Err(error) if error.code == "deviceOffline" => {}
                        Err(error) => {
                            let is_old = error.code == "badMessage";
                            without.insert((id, (!is_old).then(|| file.clone())));
                        }
                    }
                }
                // The shelf loads again at each event, so many covers share one.
                if fresh == 12 {
                    fresh = 0;
                    self.app.changed(&["cover"], true);
                }
            }
            if fresh > 0 {
                self.app.changed(&["cover"], true);
            }
        }
    }

    /// Uses the shared API services, and gets their keys from the other devices.
    async fn get_keys(self: &Arc<Self>) {
        // The connections that lead to an older app.
        let mut old = HashSet::new();
        loop {
            self.keys.notified().await;
            let _hold = self.rest().hold();
            if let Err(error) = self.get_missing_keys(&mut old).await {
                self.app.log().failure("the shared API services", &error);
            }
        }
    }

    async fn get_missing_keys(&self, old: &mut HashSet<usize>) -> Result<()> {
        let mut is_new = false;
        for missing in ai::shared::apply(&self.app).await? {
            let (id, stamp) = (missing.id.clone(), missing.stamp.clone());
            let request = Request::Key { id, stamp };
            for connection in self.all().iter().filter_map(|peer| peer.live()) {
                if old.contains(&connection.stable_id()) {
                    continue;
                }
                // The key store of the other device can wait for its user, so a slow answer does not close the connection.
                let answer = async { read_reply(&mut protocol::send(&connection, &request).await?).await };
                match timeout(OFFER_LIMIT, answer).await.map_err(gone).flatten() {
                    Ok(Reply::Key { key: Some(key) }) => {
                        ai::shared::save_key(&self.app, &missing, &key).await?;
                        is_new = true;
                        break;
                    }
                    Err(error) if error.code == "badMessage" => {
                        old.insert(connection.stable_id());
                    }
                    // The next exchange tries again.
                    _ => {}
                }
            }
        }
        if is_new {
            ai::shared::apply(&self.app).await?;
        }
        Ok(())
    }

    /// Gets one book from one device, shows the progress and logs the end.
    async fn get_book(&self, peer: &Peer, connection: &Connection, file: &str) -> Result<()> {
        let start = Instant::now();
        // The bytes at the start, the received bytes and the size.
        let mut bytes = None;
        let mut shown = (start, 0);
        let result = books::download(&self.app, connection, file, |done, size| {
            let first = bytes.map_or(done, |(first, _, _)| first);
            let is_start = bytes.replace((first, done, size)).is_none();
            let time = shown.0.elapsed();
            if !is_start && time < SHOW_INTERVAL {
                return;
            }
            let speed = if is_start {
                0.0
            } else {
                (done - shown.1) as f64 / time.as_secs_f64()
            };
            shown = (Instant::now(), done);
            let download = Download {
                book_id: file[..32].into(),
                from: peer.info.name.clone(),
                done,
                size,
                speed: speed as u64,
                active: true,
            };
            self.show_books(|books| books.download = Some(download));
        })
        .await;

        let log = self.app.log();
        let name = format!("sync book from {}", short(&peer.info.id));
        let Some((first, done, size)) = bytes else {
            match &result {
                Err(error) if error.code == "noBook" => {}
                Err(error) if error.code == "deviceOffline" => log.info(&format!("{name} did not start: offline")),
                Err(error) => log.failure(&name, error),
                Ok(()) => {}
            }
            return result;
        };
        // A closed connection can have no path any more.
        let way = match connection.paths().iter().find(|path| path.is_selected()) {
            Some(path) if path.is_relay() => "relay",
            Some(path) if path.remote_addr().is_custom() => "backup relay",
            Some(_) => "direct",
            None => "unknown path",
        };
        let received = done - first;
        let time = start.elapsed().as_secs();
        let about = format!("{done} of {size} bytes, {received} new in {time} s, {way}");
        match &result {
            Ok(()) => log.info(&format!("{name} done: {about}")),
            Err(error) if error.code == "deviceOffline" => log.info(&format!("{name} stopped, offline: {about}")),
            Err(error) => log.failure(&format!("{name}: {about}"), error),
        }
        self.show_books(|books| match &result {
            Ok(()) => {
                books.missing = books.missing.saturating_sub(1);
                books.download = None;
            }
            Err(error) if error.code == "deviceOffline" => {
                if let Some(download) = &mut books.download {
                    (download.done, download.speed, download.active) = (done, 0, false);
                }
            }
            Err(_) => books.download = None,
        });
        result
    }

    /// Changes the progress of the books and tells the interface. This is not `sync.changed`, because that event makes
    /// the interface ask the other devices again.
    fn show_books(&self, change: impl FnOnce(&mut BookProgress)) {
        let mut books = lock(&self.book_progress);
        let before = books.clone();
        change(&mut books);
        if *books != before {
            self.app.emit("sync.progress", books.clone());
        }
    }

    // ---- State ----

    fn state(&self, progress: &Progress) -> SyncState {
        let peers = self.all();
        let results: Vec<_> = peers.iter().filter_map(|peer| *lock(&peer.result)).collect();
        // After a failed exchange, a device can be connected again before the next exchange ends.
        let connected = peers.iter().any(|peer| peer.live().is_some());
        let failed = results
            .iter()
            .filter_map(|result| result.err())
            .find(|code| *code != "deviceOffline")
            .or(progress.book_error);
        let status = if progress.busy > 0 {
            Status::Syncing
        } else if failed.is_some() {
            Status::Failed
        } else if !connected && !results.is_empty() && results.iter().all(|result| result.is_err()) {
            Status::Offline
        } else {
            Status::Idle
        };
        SyncState {
            status,
            last_sync_at: progress.last_sync_at,
            error_code: failed.filter(|_| status == Status::Failed),
        }
    }

    fn update(&self, change: impl FnOnce(&mut Progress)) {
        let mut progress = lock(&self.progress);
        change(&mut progress);
        let state = self.state(&progress);
        if progress.sent.as_ref() != Some(&state) {
            progress.sent = Some(state.clone());
            self.app.emit("sync.changed", state);
        }
    }

    /// Shows the state "syncing" until the result drops.
    fn busy(self: &Arc<Self>) -> Busy {
        self.update(|progress| progress.busy += 1);
        Busy(self.clone())
    }

    /// Closes a connection to a device that is not in the list, and says if the user removed it.
    fn refuse(&self, connection: &Connection) {
        if devices::is_removed(&self.app, &connection.remote_id().to_string()) {
            connection.close(REMOVED.into(), b"removed");
        } else {
            connection.close(UNKNOWN.into(), b"unknown");
        }
    }

    // ---- Answers to other devices ----

    async fn serve(self: Arc<Self>, peer: Arc<Peer>, connection: Connection) {
        // The requests end with the connection, so a removed device gets nothing more.
        let mut requests = JoinSet::new();
        loop {
            tokio::select! {
                stream = connection.accept_bi() => match stream {
                    Ok((send, receive)) => {
                        let (engine, peer, connection) = (self.clone(), peer.clone(), connection.clone());
                        requests.spawn(async move { engine.answer(&peer, &connection, send, receive).await });
                    }
                    Err(_) => break,
                },
                Some(_) = requests.join_next() => {}
            }
        }
        if peer.live().is_none() {
            let name = short(&peer.info.id);
            self.app.log().info(&format!("sync {name} disconnected"));
            *lock(&peer.result) = Some(Err(gone(()).code));
            if let Ok(store) = self.app.store() {
                let _ = store.set_local(&seen(&peer.info.id), &now_ms());
            }
            self.update(|_| {});
            if says_removed(&connection) {
                devices::was_removed(&self.app, self.endpoint.id());
            }
        }
    }

    async fn answer(self: Arc<Self>, peer: &Arc<Peer>, connection: &Connection, send: SendStream, receive: RecvStream) {
        let _hold = self.rest().hold_for_other();
        let (mut send, mut receive) = (send, receive);
        let request = timeout(REPLY_LIMIT, read(&mut receive)).await;
        // The removal closes the connections. This check does not depend on that.
        if !self.is_member(peer) {
            return self.refuse(connection);
        }
        let result = match request {
            Ok(Ok(request)) => self.handle(peer, connection, request, &mut send).await,
            Ok(Err(error)) => Err(error),
            Err(_) => return,
        };
        if let Err(error) = result {
            let name = short(&peer.info.id);
            self.app.log().failure(&format!("request of {name}"), &error);
            let failed = Reply::Failed {
                code: error.code.into(),
            };
            let _ = write(&mut send, &failed).await;
        }
        let _ = send.finish();
    }

    async fn handle(
        self: &Arc<Self>,
        peer: &Arc<Peer>,
        connection: &Connection,
        request: Request,
        send: &mut SendStream,
    ) -> Result<()> {
        match request {
            Request::Records { mut after } => loop {
                let store = self.app.store()?;
                let read = move || store.page(after.as_ref());
                let page = tokio::task::spawn_blocking(read).await.map_err(|_| stopped())??;
                let more = page.more;
                after = page.cursor.clone();
                write(send, &Reply::Records { page }).await?;
                if !more {
                    return Ok(());
                }
            },
            Request::Changed => {
                self.pull(peer, connection).await?;
                write(send, &Reply::Done { name: String::new() }).await
            }
            Request::Book { file, offset } => {
                books::send(&self.app, send, &file, offset).await?;
                // The other device possibly needs more books. Each one arrives only once, so this comes to an end.
                self.rest().stay(SHORT);
                Ok(())
            }
            Request::Cover { file } => books::send_cover(&self.app, send, &file).await,
            Request::Status => {
                let answers = ai::has_source(&self.app);
                let time = Some(now_ms());
                let offers = self.app.config().computer;
                write(send, &Reply::Status { answers, time, offers }).await
            }
            Request::Offer => {
                let offer = ai::offer(&self.app).await?;
                write(send, &Reply::Offer { offer }).await
            }
            Request::Select { source } => {
                ai::select_offered(&self.app, source).await?;
                write(send, &Reply::Done { name: String::new() }).await
            }
            Request::Key { id, stamp } => {
                let key = ai::shared::key(&self.app, &id, &stamp).await?;
                write(send, &Reply::Key { key }).await
            }
            Request::Ask { prompt } => self.answer_question(prompt, send).await,
        }
    }

    async fn answer_question(&self, prompt: Prompt, send: &mut SendStream) -> Result<()> {
        if !self.app.config().computer {
            return Err(Error::new("noSource", "only a computer answers"));
        }
        let answer = ai::Work::start(&self.app, prompt)?;
        // It ends when the other device has everything or does not wait any more. With the connection, it is an error.
        let stop = send.stopped();
        tokio::pin!(stop);
        let (text, mut pieces) = mpsc::channel(16);
        let work = async {
            // A failed write also ends `stop`.
            let forward = async {
                while let Some(text) = pieces.recv().await {
                    if write(send, &Reply::Text { text }).await.is_err() {
                        return;
                    }
                }
            };
            let (name, ()) = tokio::join!(answer.follow(text), forward);
            let _ = write(send, &Reply::Done { name: name? }).await;
            let _ = send.finish();
            Ok::<_, Error>(())
        };
        let end = tokio::select! {
            result = work => {
                result?;
                stop.await
            }
            end = &mut stop => end,
        };
        // A phone that went away still wants the answer. See `ai::Work`.
        if end.is_ok() {
            answer.end();
        }
        Ok(())
    }

    /// Finds a computer that answers now. Prefers a computer that also supports model selection, and keeps the last
    /// chosen computer while it still qualifies so route, offer, select and ask use the same peer.
    async fn find_computer(self: &Arc<Self>) -> Option<(Arc<Peer>, Connection, bool)> {
        let computers: Vec<Arc<Peer>> = self.all().into_iter().filter(|peer| peer.info.computer).collect();
        let preferred = *lock(&self.preferred_computer);
        if let Some(preferred) = preferred
            && let Some(peer) = computers.iter().find(|peer| peer.key == preferred && peer.live().is_some())
        {
            let mut check = self.check(peer);
            let result = timeout_at(check.start + FIND_LIMIT, check.result.wait_for(Option::is_some)).await;
            if let Ok(Ok(value)) = result
                && let Some(status) = value.clone().flatten()
                && status.answers
                && status.offers
            {
                return Some((peer.clone(), status.connection, true));
            }
        }
        let mut tasks = JoinSet::new();
        for peer in computers {
            let mut check = self.check(&peer);
            tasks.spawn(async move {
                let result = timeout_at(check.start + FIND_LIMIT, check.result.wait_for(Option::is_some)).await;
                let status = result.ok()?.ok()?.clone()??;
                Some((peer, status))
            });
        }
        let mut best: Option<(Arc<Peer>, ComputerStatus)> = None;
        while let Some(result) = tasks.join_next().await {
            let Ok(Some((peer, status))) = result else {
                continue;
            };
            if status.answers && status.offers {
                *lock(&self.preferred_computer) = Some(peer.key);
                return Some((peer, status.connection, true));
            }
            let rank = |status: &ComputerStatus| (status.answers, status.offers);
            if best.as_ref().is_none_or(|(_, current)| rank(&status) > rank(current)) {
                best = Some((peer, status));
            }
        }
        if let Some((peer, status)) = best {
            *lock(&self.preferred_computer) = Some(peer.key);
            return Some((peer, status.connection, status.answers));
        }
        None
    }

    /// Asks a computer if it can answer, or joins the check that already runs.
    fn check(self: &Arc<Self>, peer: &Arc<Peer>) -> Check {
        let mut current = lock(&peer.check);
        let running = |check: &&Check| check.result.borrow().is_none() && check.result.has_changed().is_ok();
        if let Some(check) = current.as_ref().filter(running) {
            return check.clone();
        }
        let (send, result) = watch::channel(None);
        let start = Instant::now();
        let check = Check { start, result };
        *current = Some(check.clone());
        let (engine, peer) = (self.clone(), peer.clone());
        self.spawn(async move {
            let found = engine.ask_status(&peer).await;
            let is_there = found.is_some();
            let _ = send.send(Some(found));
            if is_there {
                engine.catch_up(&peer);
                if start.elapsed() > FIND_LIMIT {
                    // The callers did not wait for this answer. The interface asks again after this event.
                    engine.app.emit("sync.changed", engine.state(&lock(&engine.progress)));
                }
            }
        });
        check
    }

    async fn ask_status(self: &Arc<Self>, peer: &Arc<Peer>) -> Option<ComputerStatus> {
        if peer.live().is_none() {
            // A user waits, so do not wait for a device that was unreachable a moment ago.
            let failed_at = *peer.dial.lock().await;
            if peer.live().is_none() && failed_at.is_some_and(|time| time.elapsed() < UNREACHABLE) {
                return None;
            }
        }
        let connection = self.connect(peer).await.ok()?;
        match ask(&connection, &Request::Status, REPLY_LIMIT).await.ok()? {
            (Reply::Status { answers, offers, .. }, _) => Some(ComputerStatus {
                connection,
                answers,
                offers,
            }),
            _ => None,
        }
    }
}

struct Busy(Arc<Engine>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.update(|progress| progress.busy -= 1);
    }
}

impl Peer {
    fn live(&self) -> Option<Connection> {
        // Older connections stay in the list only for the removal. When a device stops, all of them are dead.
        let newest = lock(&self.connections).last().cloned();
        newest.filter(|connection| connection.close_reason().is_none())
    }
}

/// Tells another device to read the new records of this one, and waits until it has them.
async fn push(connection: &Connection) -> Result<()> {
    let mut receive = protocol::send(connection, &Request::Changed).await?;
    match quiet(CHANGED_LIMIT, read_reply(&mut receive)).await?? {
        Reply::Done { .. } => Ok(()),
        _ => Err(unexpected()),
    }
}

/// The device is not in the list. It can be new, and then this device hears about it soon.
const UNKNOWN: u32 = 403;
/// The user removed the device.
const REMOVED: u32 = 410;

fn closed_with(connection: &Connection, code: u32) -> bool {
    matches!(connection.close_reason(), Some(ConnectionError::ApplicationClosed(close)) if close.error_code == code.into())
}

fn is_refused(connection: &Connection) -> bool {
    closed_with(connection, UNKNOWN)
}

/// Only a device of the group can say this, because the connection proves its key.
fn says_removed(connection: &Connection) -> bool {
    closed_with(connection, REMOVED)
}

fn stopped() -> Error {
    Error::new("storage", "the work on the records stopped")
}
