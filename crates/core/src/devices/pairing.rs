//! Connects two devices with a code of 8 digits, without a server of our own.
//!
//! Both devices make the same key pair and the same proof from the code. The device that shows the code listens with this
//! key for a few minutes. The other device finds it by the public key, and TLS proves that the listener knows the code.
//! Then the proof shows that the caller knows it too. The lookup service sees only the public key.
//!
//! The code is short, so the way from the code to the key is slow and needs much memory, and it changes with the time.
//! To find a code, the operator of the lookup service must try up to 100 million of them for one step of time, and it
//! must do this before the code ends. A code works one time.

use std::path::PathBuf;
use std::time::Duration;

use argon2::{Algorithm, Argon2, Params, Version};
use iroh::endpoint::{Connection, Incoming};
use iroh::{Endpoint, PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::{Instant, sleep, timeout, timeout_at};

use super::{DeviceInfo, add, connect, forget, is_removed, lock, own_info, own_key};
use crate::store::now_ms;
use crate::sync::{network, protocol};
use crate::{App, Error, Result};

pub const ALPN: &[u8] = b"paige-pair/1";
const DIGITS: usize = 8;
const LIFE_MS: u64 = 5 * 60 * 1000;
/// The key also depends on the time in steps of this length.
const STEP_MS: u64 = 10 * 60 * 1000;
/// The clocks of two devices can differ by this time.
const CLOCK_MS: u64 = 2 * 60 * 1000;
const MEMORY_KB: u32 = 64 * 1024;
/// The lookup service needs a moment before it knows a new code.
const FIND_LIMIT: Duration = Duration::from_secs(15);
const STEP_LIMIT: Duration = Duration::from_secs(10);
const MAX_NAME: usize = 200;

/// The code that this device shows now.
pub struct Offer {
    code: String,
    ends_at: u64,
    task: AbortHandle,
    end: watch::Receiver<Option<std::result::Result<String, &'static str>>>,
}

#[cfg(test)]
impl Offer {
    pub fn is_done(&self) -> bool {
        self.task.is_finished()
    }
}

impl Drop for Offer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    code: String,
    ends_at: u64,
}

/// The other device of a new connection.
#[derive(Serialize)]
pub struct Joined {
    name: String,
}

#[derive(Serialize, Deserialize)]
struct Hello {
    proof: [u8; 32],
    device: DeviceInfo,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Answer {
    Welcome { device: DeviceInfo },
    Failed { code: String },
}

struct Keys {
    key: SecretKey,
    proof: [u8; 32],
}

/// This takes about a tenth of a second on a computer, and one second on a slow phone.
fn keys(code: &str, step: u64) -> Result<Keys> {
    let failed = |_| Error::new("storage", "the key of the code was not made");
    let params = Params::new(MEMORY_KB, 3, 1, Some(64)).map_err(failed)?;
    let mut output = [0; 64];
    let salt = format!("paige pairing v1 {step}");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(code.as_bytes(), salt.as_bytes(), &mut output)
        .map_err(failed)?;
    let (mut key, mut proof) = ([0; 32], [0; 32]);
    key.copy_from_slice(&output[..32]);
    proof.copy_from_slice(&output[32..]);
    Ok(Keys {
        key: SecretKey::from_bytes(&key),
        proof,
    })
}

async fn slow_keys(code: String, step: u64) -> Result<Keys> {
    tokio::task::spawn_blocking(move || keys(&code, step))
        .await
        .map_err(|_| Error::new("storage", "the key of the code was not made"))?
}

fn new_code() -> Result<String> {
    let mut bytes = [0; 8];
    getrandom::fill(&mut bytes).map_err(|_| Error::new("storage", "the system has no random numbers"))?;
    Ok(format!(
        "{:0DIGITS$}",
        u64::from_ne_bytes(bytes) % 10u64.pow(DIGITS as u32)
    ))
}

// ---- The device that shows the code ----

/// Shows a code and waits for one device in the background. A second call returns the same code.
pub async fn show(app: &App) -> Result<Shown> {
    app.store()?;
    {
        // A locked key store is a problem of this device, so the user must see it here.
        let _gate = app.devices().gate.lock().await;
        own_key(app).await?;
    }
    let mut offer = lock(&app.devices().offer);
    let good = offer
        .as_ref()
        .filter(|offer| offer.ends_at > now_ms() && !offer.task.is_finished());
    if let Some(good) = good {
        return Ok(Shown {
            code: good.code.clone(),
            ends_at: good.ends_at,
        });
    }
    let code = new_code()?;
    let now = now_ms();
    let shown = Shown {
        code: code.clone(),
        ends_at: now + LIFE_MS,
    };
    let (sender, end) = watch::channel(None);
    let task = tokio::spawn({
        let (app, code) = (app.clone(), code.clone());
        async move {
            let waiting = wait(&app, code, now / STEP_MS);
            match timeout(Duration::from_millis(LIFE_MS), waiting).await {
                Ok(Ok(name)) => {
                    let _ = sender.send(Some(Ok(name)));
                }
                Ok(Err(error)) => {
                    app.log().failure("the code for a new device", &error);
                    let _ = sender.send(Some(Err(error.code)));
                }
                Err(_) => {}
            }
        }
    });
    *offer = Some(Offer {
        code,
        ends_at: shown.ends_at,
        task: task.abort_handle(),
        end,
    });
    Ok(shown)
}

/// Waits until a device used the code. The code `codeEnded` means that the time is over or that the page closed.
pub async fn wait_for_device(app: &App) -> Result<Joined> {
    let ended = || Error::new("codeEnded", "no code is on the screen");
    let end = lock(&app.devices().offer).as_ref().map(|offer| offer.end.clone());
    let result = end
        .ok_or_else(ended)?
        .wait_for(Option::is_some)
        .await
        .map_err(|_| ended())?
        .clone();
    match result.ok_or_else(ended)? {
        Ok(name) => Ok(Joined { name }),
        Err(code) => Err(Error::new(code, "the code stopped")),
    }
}

pub fn hide(app: &App) {
    lock(&app.devices().offer).take();
}

/// Returns the name of the device that connected.
async fn wait(app: &App, code: String, step: u64) -> Result<String> {
    let keys = slow_keys(code, step).await?;
    let local = app.stand_ins().network.clone();
    let endpoint = network::open(keys.key.clone(), ALPN, local.as_deref(), None).await?;
    let mut calls = JoinSet::new();
    let name = loop {
        tokio::select! {
            incoming = endpoint.accept() => match incoming {
                // Several devices can call at the same time, and one of them can be silent.
                Some(incoming) => {
                    calls.spawn(welcome(app.clone(), incoming, keys.proof));
                }
                None => return Err(Error::new("network", "the connection for the new device ended")),
            },
            Some(result) = calls.join_next() => match result {
                Ok(Ok(name)) => break name,
                Ok(Err(error)) => app.log().failure("a new device", &error),
                Err(_) => {}
            },
        }
    };
    let _ = timeout(Duration::from_secs(3), endpoint.close()).await;
    Ok(name)
}

async fn welcome(app: App, incoming: Incoming, proof: [u8; 32]) -> Result<String> {
    let handshake = async { incoming.accept().map_err(protocol::gone)?.await.map_err(protocol::gone) };
    let connection = protocol::quiet(STEP_LIMIT, handshake).await??;
    let (mut send, mut receive) = protocol::quiet(STEP_LIMIT, connection.accept_bi())
        .await?
        .map_err(protocol::gone)?;
    let hello: Hello = protocol::quiet(STEP_LIMIT, protocol::read(&mut receive)).await??;
    let result = if same(&hello.proof, &proof) {
        accept(&app, hello.device).await
    } else {
        Err(Error::new("wrongCode", "the other device does not know the code"))
    };
    let answer = match &result {
        Ok((device, _)) => Answer::Welcome { device: device.clone() },
        Err(error) => Answer::Failed {
            code: error.code.into(),
        },
    };
    protocol::write(&mut send, &answer).await?;
    let _ = send.finish();
    // The other device closes the connection after it has the answer.
    let _ = timeout(STEP_LIMIT, connection.closed()).await;
    result.map(|(_, name)| name)
}

/// Takes the same time for each wrong proof.
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0, |all, (a, b)| all | (a ^ b)) == 0
}

/// Adds the new device to the group. Returns this device and the name of the new one.
async fn accept(app: &App, mut device: DeviceInfo) -> Result<(DeviceInfo, String)> {
    let _gate = app.devices().gate.lock().await;
    check(&mut device)?;
    if is_removed(app, &device.id) {
        return Err(Error::new(
            "deviceRemoved",
            "the device was removed and needs a new key",
        ));
    }
    let key = own_key(app).await?;
    let own = own_info(app, &key);
    if own.id == device.id {
        return Err(Error::new("sameDevice", "this is the same device"));
    }
    add(app, &device)?;
    connect(app, key)?;
    accepted(app);
    Ok((own, device.name))
}

fn check(device: &mut DeviceInfo) -> Result<()> {
    let key: PublicKey = device
        .id
        .parse()
        .map_err(|_| Error::new("badMessage", "the key of the other device is wrong"))?;
    device.id = key.to_string();
    device.name = device.name.chars().filter(|c| !c.is_control()).take(MAX_NAME).collect();
    Ok(())
}

/// The note about the removal has no use any more.
fn accepted(app: &App) {
    app.update_state(|state| {
        if let super::AppState::Open { removed, .. } = state {
            *removed = false;
        }
    });
}

// ---- The device where the user types the code ----

/// Connects to the device that shows this code.
pub async fn join(app: &App, code: &str) -> Result<Joined> {
    let code: String = code.chars().filter(char::is_ascii_digit).collect();
    if code.len() != DIGITS {
        return Err(Error::new("wrongCode", "a code has 8 digits"));
    }
    if lock(&app.devices().offer)
        .as_ref()
        .is_some_and(|offer| offer.code == code)
    {
        return Err(Error::new("sameDevice", "this device shows this code"));
    }
    app.store()?;
    let host = match meet(app, &code).await {
        // The others removed this device, and it did not hear about it yet. It needs a new key.
        Err(error) if error.code == "deviceRemoved" => {
            let gate = app.devices().gate.lock().await;
            forget(app, false).await?;
            drop(gate);
            meet(app, &code).await?
        }
        result => result?,
    };
    let _gate = app.devices().gate.lock().await;
    if is_removed(app, &host.id) {
        // The other device did not hear yet that the group of this one removed it.
        return Err(Error::new(
            "otherRemoved",
            "the other device was removed and needs a new key",
        ));
    }
    let key = own_key(app).await?;
    add(app, &host)?;
    connect(app, key)?;
    accepted(app);
    hide(app);
    Ok(Joined { name: host.name })
}

/// Finds the device that shows the code, and tells it about this one. Returns the other device.
async fn meet(app: &App, code: &str) -> Result<DeviceInfo> {
    let own = {
        let _gate = app.devices().gate.lock().await;
        own_info(app, &own_key(app).await?)
    };
    let local = app.stand_ins().network.clone();
    // This key only makes the connection. The name and the real key go to a device that knows the code.
    let endpoint = network::open(SecretKey::generate(), ALPN, local.as_deref(), None).await?;
    let result = async {
        let (connection, proof) = find(&endpoint, code, local).await?;
        let (mut send, mut receive) = connection.open_bi().await.map_err(protocol::gone)?;
        protocol::write(&mut send, &Hello { proof, device: own }).await?;
        let _ = send.finish();
        // The key store of the other device can ask the user first.
        let mut host = match protocol::quiet(FIND_LIMIT, protocol::read(&mut receive)).await?? {
            Answer::Welcome { device } => device,
            Answer::Failed { code } => return Err(Error::remote(&code)),
        };
        connection.close(0u32.into(), b"done");
        check(&mut host)?;
        Ok(host)
    }
    .await;
    let _ = timeout(Duration::from_secs(3), endpoint.close()).await;
    result
}

/// Tries all keys that the code can stand for now, until one device answers.
async fn find(endpoint: &Endpoint, code: &str, local: Option<PathBuf>) -> Result<(Connection, [u8; 32])> {
    let now = now_ms();
    let first = now.saturating_sub(LIFE_MS + CLOCK_MS) / STEP_MS;
    let last = (now + CLOCK_MS) / STEP_MS;
    let end = Instant::now() + FIND_LIMIT;
    let mut tries = JoinSet::new();
    for step in first..=last {
        let (endpoint, code, local) = (endpoint.clone(), code.to_string(), local.clone());
        tries.spawn(async move {
            let keys = slow_keys(code, step).await?;
            loop {
                // The key comes from the code, so a device that answers with this key knows the code.
                match network::connect(&endpoint, keys.key.public(), ALPN, local.as_deref(), None).await {
                    Ok(connection) => return Ok((connection, keys.proof)),
                    Err(_) => sleep(Duration::from_secs(1)).await,
                }
            }
        });
    }
    let none = || Error::new("noDevice", "no device shows this code");
    let found = async {
        while let Some(result) = tries.join_next().await {
            if let Ok(result) = result {
                return result;
            }
        }
        Err(none())
    };
    timeout_at(end, found).await.map_err(|_| none())?
}
