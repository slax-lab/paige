use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::runtime::Handle;
use tokio::sync::broadcast;
use tokio::task::AbortHandle;

use crate::account::AccountState;
use crate::store::now_ms;
use crate::{Error, Record, Result, StandIns, Store, account, ai, book, learn, library, notes, sources, sync};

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
    /// The address of the account server.
    pub server: String,
    /// A name for the device list, for example "MacBook Pro".
    pub device_name: String,
    /// `true` for a computer. A computer can run AI programs and approve devices.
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
#[derive(Clone)]
pub struct App(Arc<Inner>);

struct Inner {
    config: Config,
    http: reqwest::Client,
    events: broadcast::Sender<Event>,
    store: RwLock<Option<Arc<Store>>>,
    account: RwLock<AccountState>,
    ai: ai::State,
    learn: learn::State,
    sources: sources::State,
    background: Mutex<Option<Background>>,
    stand_ins: RwLock<Arc<StandIns>>,
}

/// The work that runs while the data of one account is open.
struct Background {
    store: Arc<Store>,
    tasks: Vec<AbortHandle>,
}

impl App {
    pub fn new(config: Config) -> Result<Self> {
        std::fs::create_dir_all(&config.data)?;
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()?;
        Ok(Self(Arc::new(Inner {
            config,
            http,
            events: broadcast::channel(256).0,
            store: RwLock::default(),
            account: RwLock::default(),
            ai: ai::State::default(),
            learn: learn::State::default(),
            sources: sources::State::default(),
            background: Mutex::default(),
            stand_ins: RwLock::default(),
        })))
    }

    /// Runs one command. The name has the format `module.action`.
    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        let (module, action) = name.split_once('.').unwrap_or((name, ""));
        match module {
            "account" => account::call(self, action, args).await,
            "ai" => ai::call(self, action, args).await,
            "book" => book::call(self, action, args).await,
            "learn" => learn::call(self, action, args).await,
            "library" => library::call(self, action, args).await,
            "notes" => notes::call(self, action, args).await,
            "sources" => sources::call(self, action, args).await,
            "sync" => sync::call(self, action, args).await,
            _ => Err(unknown(name)),
        }
    }

    /// Adds an EPUB file to the library. Returns the new book, or the existing one for the same file.
    pub async fn import(&self, file_name: &str, bytes: Vec<u8>) -> Result<Value> {
        library::import(self, file_name, bytes).await
    }

    /// Reads an image or a font of a book. Returns the media type and the content.
    pub async fn resource(&self, book_id: &str, path: &str) -> Result<(String, Vec<u8>)> {
        if path.starts_with(library::ONLINE_COVER) {
            return library::online_cover(self, book_id);
        }
        book::resource(self, book_id, path).await
    }

    pub fn config(&self) -> &Config {
        &self.0.config
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.0.http
    }

    pub(crate) fn ai(&self) -> &ai::State {
        &self.0.ai
    }

    pub(crate) fn learn(&self) -> &learn::State {
        &self.0.learn
    }

    pub(crate) fn sources(&self) -> &sources::State {
        &self.0.sources
    }

    /// The time in milliseconds for the review schedule. Tests can move it.
    pub(crate) fn now(&self) -> u64 {
        now_ms() + self.stand_ins().clock_ahead.as_millis() as u64
    }

    /// The replacements for outside services in tests.
    pub fn stand_ins(&self) -> Arc<StandIns> {
        let stand_ins = self.0.stand_ins.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        stand_ins.clone()
    }

    pub fn use_stand_ins(&self, stand_ins: StandIns) {
        *self
            .0
            .stand_ins
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(stand_ins);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.events.subscribe()
    }

    pub fn emit(&self, name: &str, data: impl Serialize) {
        let data = serde_json::to_value(data).unwrap_or(Value::Null);
        // An error only means that no interface listens.
        let _ = self.0.events.send(Event {
            name: name.into(),
            data,
        });
    }

    /// Returns the database of the current account.
    pub fn store(&self) -> Result<Arc<Store>> {
        let store = self.0.store.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        store
            .clone()
            .ok_or_else(|| Error::new("signedOut", "no account is open"))
    }

    /// Opens or closes the database of an account. The account module calls this.
    pub fn set_store(&self, store: Option<Arc<Store>>) {
        *self.0.store.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = store;
        self.update_background();
    }

    pub fn account(&self) -> AccountState {
        self.0
            .account
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn set_account(&self, state: AccountState) {
        *self.0.account.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = state.clone();
        self.emit("account.changed", state);
        self.update_background();
    }

    /// Starts the background work when an account opens, and stops it when the account closes or changes.
    /// It needs the store and the state of the account, and the account module sets them in any order.
    fn update_background(&self) {
        let signed_in = self.account() != AccountState::SignedOut;
        let store = self.store().ok().filter(|_| signed_in);
        let mut background = self
            .0
            .background
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let same = match (&*background, &store) {
            (Some(old), Some(new)) => Arc::ptr_eq(&old.store, new),
            (old, new) => old.is_none() && new.is_none(),
        };
        if same {
            return;
        }
        if let Some(old) = background.take() {
            old.tasks.iter().for_each(AbortHandle::abort);
            self.ai().stop_all();
        }
        if let (Some(store), Ok(runtime)) = (store, Handle::try_current()) {
            // A storage problem shows again at the next command.
            let _ = ai::recover(self, &store);
            let tasks = vec![
                runtime.spawn(ai::watch(self.clone(), store.clone())).abort_handle(),
                runtime
                    .spawn(learn::install(self.clone(), store.clone()))
                    .abort_handle(),
            ];
            *background = Some(Background { store, tasks });
        }
    }

    /// The private directory of the current account, for books and rebuildable data.
    pub fn account_directory(&self) -> Result<PathBuf> {
        match self.account() {
            AccountState::SignedIn { account_id, .. } => Ok(self.0.config.data.join("accounts").join(account_id)),
            AccountState::SignedOut => Err(Error::new("signedOut", "no account is open")),
        }
    }

    /// Writes a record and tells the interface and the sync module.
    pub fn put(&self, kind: &str, id: &str, data: &impl Serialize) -> Result<()> {
        self.store()?.put(kind, id, data)?;
        self.changed(&[kind], false);
        Ok(())
    }

    /// Writes a record of the account that a task started with. The user can change the account during the task.
    pub(crate) fn put_in(&self, store: &Arc<Store>, kind: &str, id: &str, data: &impl Serialize) -> Result<()> {
        store.put(kind, id, data)?;
        if self.store().is_ok_and(|current| Arc::ptr_eq(&current, store)) {
            self.changed(&[kind], false);
        }
        Ok(())
    }

    pub fn delete(&self, kind: &str, id: &str) -> Result<()> {
        self.store()?.delete(kind, id)?;
        self.changed(&[kind], false);
        Ok(())
    }

    /// Merges records from another device and tells the interface.
    pub fn merge(&self, records: Vec<Record>) -> Result<Vec<Record>> {
        let changed = self.store()?.merge(records)?;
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
    Error::new("unknownCommand", format!("{name} is not a command"))
}

/// Reads the arguments of a command.
pub fn args<T: DeserializeOwned>(value: Value) -> Result<T> {
    Ok(serde_json::from_value(value)?)
}

/// Turns the result of a command into JSON.
pub fn reply(value: impl Serialize) -> Result<Value> {
    Ok(serde_json::to_value(value)?)
}
