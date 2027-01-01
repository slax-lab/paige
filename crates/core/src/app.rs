use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Instant;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use crate::devices::AppState;
use crate::store::now_ms;
use crate::{
    Error, Log, Record, Result, StandIns, Store, ai, book, devices, dictionary, learn, library, log, notes, plugins,
    reading, sources, sync, translation,
};

/// Project Gutenberg wants a contact page in each request. This page is public and has no personal data.
pub const USER_AGENT: &str = concat!(
    "Paige/",
    env!("CARGO_PKG_VERSION"),
    " (+https://github.com/slax-lab/paige)"
);

#[derive(Clone, Debug, Default)]
pub struct Config {
    /// The private data directory of the app.
    pub data: PathBuf,
    /// A name for the device list, for example "MacBook Pro".
    pub device_name: String,
    /// `true` for a computer. A computer can run AI programs.
    pub computer: bool,
    /// `true` keeps secrets in the key store of the system. Tests use `false`, which keeps them in a file.
    pub key_store: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub name: String,
    pub data: Value,
}

/// The core of one running app. Clones share the same state.
///
/// Each command gets a handle that is bound to the open library. After the library closes, this handle cannot read,
/// write or send events. So a late result of one library never reaches another library.
#[derive(Clone)]
pub struct App {
    inner: Arc<Inner>,
    /// The number of the opening that this handle belongs to. `None` follows the current library.
    opening: Option<u64>,
}

/// The library that is open now. One lock holds all parts, so they always belong together.
#[derive(Default)]
struct Opening {
    number: u64,
    state: AppState,
    store: Option<Arc<Store>>,
    /// `true` after the start of the background work.
    working: bool,
}

struct Inner {
    config: Config,
    log: Arc<Log>,
    http: reqwest::Client,
    events: broadcast::Sender<Event>,
    opening: RwLock<Opening>,
    /// The number of `opening`, for tasks that wait for the end of an library.
    openings: watch::Sender<u64>,
    devices: devices::Devices,
    ai: ai::State,
    learn: learn::State,
    sources: sources::State,
    translation: translation::State,
    plugins: plugins::State,
    books: Mutex<()>,
    stand_ins: RwLock<Arc<StandIns>>,
}

impl App {
    pub fn new(config: Config) -> Result<Self> {
        std::fs::create_dir_all(&config.data)?;
        let log = Arc::new(Log::new(config.data.join("logs")));
        log.info(&format!(
            "start {} {} {}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        ));
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()?;
        let app = Self {
            inner: Arc::new(Inner {
                config,
                log,
                http,
                events: broadcast::channel(256).0,
                opening: RwLock::default(),
                openings: watch::channel(0).0,
                devices: devices::Devices::default(),
                ai: ai::State::default(),
                learn: learn::State::default(),
                sources: sources::State::default(),
                translation: translation::State::default(),
                plugins: plugins::State::default(),
                books: Mutex::default(),
                stand_ins: RwLock::default(),
            }),
            opening: None,
        };
        devices::restore(&app);
        Ok(app)
    }

    /// Runs one command. The name has the format `module.action`.
    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        if let Some(action) = name.strip_prefix("log.") {
            return log::call(self, action, args).await;
        }
        let start = Instant::now();
        let result = self.run(name, args).await;
        self.log().result(name, start, &result);
        result
    }

    async fn run(&self, name: &str, args: Value) -> Result<Value> {
        let (module, action) = name.split_once('.').unwrap_or((name, ""));
        devices::start(self);
        if module == "devices" {
            return devices::call(self, action, args).await;
        }
        let app = &self.bound();
        match module {
            "ai" => ai::call(app, action, args).await,
            "book" => book::call(app, action, args).await,
            "dictionary" => dictionary::call(app, action, args).await,
            "learn" => learn::call(app, action, args).await,
            "library" => library::call(app, action, args).await,
            "notes" => notes::call(app, action, args).await,
            "reading" => reading::call(app, action, args).await,
            "sources" => sources::call(app, action, args).await,
            "sync" => sync::call(app, action, args).await,
            "plugins" => plugins::call(app, action, args).await,
            "translation" => translation::call(app, action, args).await,
            _ => Err(unknown(name)),
        }
    }

    /// Adds an EPUB file to the library. Returns the new book, or the existing one for the same file.
    pub async fn import(&self, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
        let start = Instant::now();
        self.log().info(&format!("import {} bytes", bytes.len()));
        let result = library::import(&self.bound(), file_name, bytes).await;
        self.log().result("import", start, &result);
        result
    }

    /// Reads an image or a font of a book. Returns the media type and the content.
    pub async fn resource(&self, book_id: &str, path: &str) -> Result<(String, Vec<u8>)> {
        let app = self.bound();
        let result = match path.strip_prefix(library::SMALL_COVER) {
            Some(cover) => library::small_cover(&app, book_id, cover).await,
            None => app.full_resource(book_id, path).await,
        };
        // A page has many images, so only a problem gets a line.
        if let Err(error) = &result {
            self.log().failure("resource", error);
        }
        result
    }

    pub(crate) async fn full_resource(&self, book_id: &str, path: &str) -> Result<(String, Vec<u8>)> {
        if path.starts_with(library::ONLINE_COVER) {
            return library::online_cover(self, book_id);
        }
        match library::kept_cover(self, book_id, path)? {
            Some(cover) => Ok(cover),
            None => book::resource(self, book_id, path).await,
        }
    }

    pub fn config(&self) -> &Config {
        &self.inner.config
    }

    pub fn log(&self) -> &Arc<Log> {
        &self.inner.log
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.inner.http
    }

    pub(crate) fn ai(&self) -> &ai::State {
        &self.inner.ai
    }

    pub(crate) fn devices(&self) -> &devices::Devices {
        &self.inner.devices
    }

    pub(crate) fn learn(&self) -> &learn::State {
        &self.inner.learn
    }

    /// Hold this during each change of a book record together with its file.
    /// Otherwise an import and a delete at the same time leave a book without a file.
    pub(crate) fn lock_books(&self) -> MutexGuard<'_, ()> {
        self.inner.books.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn sources(&self) -> &sources::State {
        &self.inner.sources
    }

    pub(crate) fn plugins(&self) -> &plugins::State {
        &self.inner.plugins
    }

    pub(crate) fn translation(&self) -> &translation::State {
        &self.inner.translation
    }

    /// The time in milliseconds for the review schedule. Tests can move it.
    pub(crate) fn now(&self) -> u64 {
        now_ms() + self.stand_ins().clock_ahead.as_millis() as u64
    }

    /// The replacements for outside services in tests.
    pub fn stand_ins(&self) -> Arc<StandIns> {
        let stand_ins = self
            .inner
            .stand_ins
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        stand_ins.clone()
    }

    pub fn use_stand_ins(&self, stand_ins: StandIns) {
        *self
            .inner
            .stand_ins
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(stand_ins);
    }

    /// The shell of a phone calls this in the runtime. The sync closes its network in the background. See `sync::rest`.
    pub fn set_foreground(&self, is_foreground: bool) {
        let place = if is_foreground { "foreground" } else { "background" };
        self.log().info(&format!("app in the {place}"));
        sync::set_background(self, !is_foreground);
    }

    /// The shell of an Android device calls this in the runtime. Only the last changes still use the network.
    pub fn set_screen_off(&self, is_off: bool) {
        sync::set_screen_off(self, is_off);
    }

    /// Waits until the answers end and the network is closed, or the app is in the foreground again. The shell keeps a
    /// phone awake until then.
    pub async fn background_work(&self) {
        if devices::session_of(self).is_some() {
            self.devices().rest.until_closed().await;
        } else {
            self.devices().rest.until_free().await;
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.inner.events.subscribe()
    }

    pub fn emit(&self, name: &str, data: impl Serialize) {
        let data = serde_json::to_value(data).unwrap_or(Value::Null);
        // The lock stays during the send, so no event of an library can follow the end of this library.
        let opening = self.opening();
        if self.owns(&opening) {
            // An error only means that no interface listens.
            let _ = self.inner.events.send(Event {
                name: name.into(),
                data,
            });
        }
    }

    fn opening(&self) -> RwLockReadGuard<'_, Opening> {
        self.inner
            .opening
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn opening_mut(&self) -> RwLockWriteGuard<'_, Opening> {
        self.inner
            .opening
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn owns(&self, opening: &Opening) -> bool {
        self.opening.is_none_or(|number| number == opening.number)
    }

    /// A handle for the library that is open now. A handle that is already bound stays the same.
    pub fn bound(&self) -> Self {
        Self {
            inner: self.inner.clone(),
            opening: Some(self.opening.unwrap_or_else(|| self.opening().number)),
        }
    }

    /// A handle that follows the current library. Only the devices module needs it.
    pub(crate) fn unbound(&self) -> Self {
        Self {
            inner: self.inner.clone(),
            opening: None,
        }
    }

    /// Runs a long task of the current library. The task stops when the library closes.
    pub fn spawn<T: Send + 'static>(&self, task: impl Future<Output = T> + Send + 'static) -> JoinHandle<Option<T>> {
        let app = self.bound();
        tokio::spawn(async move {
            tokio::select! {
                result = task => Some(result),
                () = app.closed() => None,
            }
        })
    }

    /// Waits until the library of this handle closes.
    pub async fn closed(&self) {
        let mut openings = self.inner.openings.subscribe();
        let number = self.bound().opening;
        // The sender lives as long as this handle, so there is no other result.
        let _ = openings.wait_for(|current| Some(*current) != number).await;
    }

    /// Returns the database of the current library.
    pub fn store(&self) -> Result<Arc<Store>> {
        let opening = self.opening();
        let store = opening.store.clone().filter(|_| self.owns(&opening));
        store.ok_or_else(|| Error::new("closed", "the library is not open"))
    }

    /// Replaces the open library and closes the old one. Returns a handle that is bound to the new library.
    /// All work of the old library stops, and the work of the new library starts.
    pub(crate) fn open(&self, state: AppState, store: Option<Arc<Store>>) -> Self {
        if let (AppState::Open { device_id, .. }, Some(store)) = (&state, &store) {
            // No command can reach this library yet. A storage problem shows again at the next command.
            if let Err(error) = ai::recover(store, device_id) {
                self.log().failure("questions of the last run", &error);
            }
        }
        self.log().info(match &state {
            AppState::Open { .. } => "library opened",
            AppState::Closed => "library closed",
        });
        let mut opening = self.opening_mut();
        let number = opening.number + 1;
        let old = std::mem::replace(
            &mut *opening,
            Opening {
                number,
                state: state.clone(),
                store,
                working: false,
            },
        );
        // The lock stays until here, so this cannot stop a question of the new library.
        self.ai().stop_all();
        drop(opening);
        if let Some(store) = old.store {
            store.close();
        }
        self.inner.openings.send_replace(number);
        let app = Self {
            inner: self.inner.clone(),
            opening: Some(number),
        };
        app.emit("app.changed", state);
        if self.devices().is_started() {
            app.start_work();
        }
        app
    }

    /// Starts the work that runs while an library is open. A second call does nothing.
    pub(crate) fn start_work(&self) {
        let mut opening = self.opening_mut();
        let Some(store) = opening
            .store
            .clone()
            .filter(|_| self.owns(&opening) && !opening.working)
        else {
            return;
        };
        opening.working = true;
        let app = Self {
            inner: self.inner.clone(),
            opening: Some(opening.number),
        };
        drop(opening);
        app.spawn(ai::watch(app.clone()));
        app.spawn(translation::watch(app.clone()));
        app.spawn(plugins::watch(app.clone()));
        let install = learn::install(app.clone(), store);
        app.spawn({
            let app = app.clone();
            async move {
                if let Err(error) = install.await {
                    app.log().failure("books of the app", &error);
                }
            }
        });
    }

    pub fn state(&self) -> AppState {
        let opening = self.opening();
        if self.owns(&opening) {
            opening.state.clone()
        } else {
            AppState::Closed
        }
    }

    /// Changes the state of the open library, and tells the interface if it is different.
    pub fn update_state(&self, change: impl FnOnce(&mut AppState)) -> Option<AppState> {
        let mut opening = self.opening_mut();
        if !self.owns(&opening) {
            return None;
        }
        let before = opening.state.clone();
        change(&mut opening.state);
        let state = opening.state.clone();
        drop(opening);
        if state == before {
            return None;
        }
        self.emit("app.changed", &state);
        Some(state)
    }

    /// The private directory of the current library, for books and rebuildable data.
    pub fn library_directory(&self) -> Result<PathBuf> {
        match self.state() {
            AppState::Open { library_id, .. } => Ok(self.inner.config.data.join(devices::DIRECTORY).join(library_id)),
            AppState::Closed => Err(Error::new("closed", "the library is not open")),
        }
    }

    /// Writes a record and tells the interface and the sync module.
    pub fn put(&self, kind: &str, id: &str, data: &impl Serialize) -> Result<()> {
        self.store()?.put(kind, id, data)?;
        self.changed(&[kind], false);
        Ok(())
    }

    pub fn delete(&self, kind: &str, id: &str) -> Result<()> {
        self.store()?.delete(kind, id)?;
        self.changed(&[kind], false);
        Ok(())
    }

    /// Merges records from another device and tells the interface.
    pub fn merge(&self, records: Vec<Record>) -> Result<Vec<Record>> {
        let changed = {
            let _change = self.ai().change_questions();
            let changed = self.store()?.merge(records)?;
            ai::after_merge(self, &changed)?;
            changed
        };
        let mut kinds: Vec<&str> = changed.iter().map(|record| record.kind.as_str()).collect();
        kinds.sort_unstable();
        kinds.dedup();
        if !kinds.is_empty() {
            self.changed(&kinds, true);
        }
        library::after_merge(self, &changed)?;
        Ok(changed)
    }

    /// Tells the interface and the sync module about writes that did not use `put` or `delete`.
    pub fn changed(&self, kinds: &[&str], remote: bool) {
        self.emit(
            "records.changed",
            serde_json::json!({ "kinds": kinds, "remote": remote }),
        );
    }
}

pub fn unknown(name: &str) -> Error {
    Error::new("unknownCommand", format!("\"{name}\" is not a command"))
}

/// Reads the arguments of a command.
pub fn args<T: DeserializeOwned>(value: Value) -> Result<T> {
    Ok(serde_json::from_value(value)?)
}

/// Turns the result of a command into JSON.
pub fn reply(value: impl Serialize) -> Result<Value> {
    Ok(serde_json::to_value(value)?)
}
