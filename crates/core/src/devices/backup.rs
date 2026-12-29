//! The backup relay: a relay of Syncthing for the time when the devices do not reach each other in the usual ways.
//!
//! The user sets it on a computer, and the computer waits there. A record tells the other devices where this is, so they
//! need no setting. The record can have the password of a private relay.

use std::sync::{Arc, Mutex};

use iroh_base::CustomAddr;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use super::{Session, session_of};
use crate::devices::lock;
use crate::sync::syncthing::{self, Relay, Syncthing};
use crate::{App, Error, Result};

/// The kind of the records. The ID is the public key of the computer.
pub const RELAY: &str = "deviceRelay";

#[derive(Serialize, Deserialize)]
struct RelayRecord {
    /// The text of `syncthing::address`.
    address: String,
}

#[derive(Deserialize)]
pub struct Choice {
    /// `None` turns the backup relay off.
    pub address: Option<String>,
}

/// The same shape as `RelayState` in src/commands.ts.
#[derive(Debug, PartialEq, Serialize)]
pub struct State {
    #[serde(skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    status: Status,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Off,
    #[default]
    Connecting,
    Ready,
    Failed,
}

/// What the session knows about its place at the relay.
#[derive(Default)]
pub struct Waiting {
    status: Mutex<Status>,
    changed: Notify,
}

impl Waiting {
    /// Waits until the user chooses another relay.
    pub async fn changed(&self) {
        self.changed.notified().await;
    }
}

fn read(app: &App, id: &str) -> Option<RelayRecord> {
    app.store().ok()?.get(RELAY, id).ok()?
}

/// Where another device waits, if it does.
pub fn address(app: &App, id: &str) -> Option<CustomAddr> {
    syncthing::to_custom(&read(app, id)?.address)
}

/// The relay that the user chose for this computer.
fn own(session: &Session) -> Option<String> {
    let record = read(&session.app, &session.key.public().to_string())?;
    Some(record.address.split_once(' ')?.1.into())
}

/// Each device can call others at their relay. Only a computer waits at one.
pub fn transport(session: &Arc<Session>) -> Option<Syncthing> {
    let home = own(session).filter(|_| session.app.config().computer);
    *lock(&session.relay.status) = Status::Connecting;
    let weak = Arc::downgrade(session);
    let report = move |result: std::result::Result<(), String>| {
        let Some(session) = weak.upgrade() else { return };
        let new = if result.is_ok() { Status::Ready } else { Status::Failed };
        let old = std::mem::replace(&mut *lock(&session.relay.status), new);
        if old != new {
            match result {
                Ok(()) => session.app.log().info("backup relay ready"),
                Err(error) => session.app.log().info(&format!("backup relay failed: {error}")),
            }
            session.app.emit("devices.changed", ());
        }
    };
    let home = home.as_deref().and_then(Relay::parse);
    match Syncthing::new(&session.key, home, Arc::new(report)) {
        Ok(transport) => Some(transport),
        Err(error) => {
            session.app.log().info(&format!("backup relay failed: {error}"));
            None
        }
    }
}

pub fn state(app: &App) -> Result<State> {
    app.store()?;
    let session = session_of(app);
    let address = session.as_ref().and_then(|session| own(session));
    let status = match (&session, &address) {
        (Some(session), Some(_)) => *lock(&session.relay.status),
        _ => Status::Off,
    };
    Ok(State { address, status })
}

pub fn set(app: &App, address: Option<&str>) -> Result<State> {
    if !app.config().computer {
        return Err(Error::new("notComputer", "only a computer waits at a relay"));
    }
    let session = session_of(app).ok_or_else(|| Error::new("noDevices", "no other device is connected"))?;
    let id = session.key.public().to_string();
    match address.map(str::trim).filter(|address| !address.is_empty()) {
        Some(relay) => {
            let address = syncthing::address(relay, &session.key)
                .filter(|address| syncthing::to_custom(address).is_some())
                .ok_or_else(|| Error::new("badRelay", "this is not the address of a relay"))?;
            session.app.put(RELAY, &id, &RelayRecord { address })?;
        }
        None => session.app.delete(RELAY, &id)?,
    }
    *lock(&session.relay.status) = Status::Connecting;
    session.relay.changed.notify_one();
    state(app)
}
