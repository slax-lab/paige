//! The API services and the speech keys that all devices of the user share. See docs/spec.md section 7.
//!
//! A record of a service has the address, the model and a stamp of the key. A record of a speech key has only the stamp. The key itself is never in a record, because it belongs
//! in the key store. A device that misses the key of a stamp asks the other devices for it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::questions::random;
use super::source::{self, AiSource};
use super::voice;
use crate::store::now_ms;
use crate::{App, Result, Store};

/// The ID of a record is the name of its key in the key store.
const KIND: &str = "aiService";
/// The same for a speech service. An older app does not read this kind.
const VOICE: &str = "voiceKey";
/// The stamps of the shared keys that this device has. Only these keys can go to another device.
const STAMPS: &str = "ai.shared";

type Stamps = BTreeMap<String, String>;

/// Starts with the time, so the last key has the largest stamp. The clock of a record cannot decide that, because a
/// device can save a new model while it still has an old key.
fn new_stamp(last: Option<&String>) -> String {
    let last = last.and_then(|last| u64::from_str_radix(last.get(..12)?, 16).ok());
    format!(
        "{:012x}{:016x}",
        now_ms().max(last.map_or(0, |last| last + 1)),
        random()
    )
}

#[derive(Serialize, Deserialize)]
struct Service {
    source: AiSource,
    /// A new key gets a new stamp. Not set for a server that needs no key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct VoiceKey {
    key: String,
}

/// A key that another device has.
#[derive(Clone, Debug)]
pub struct Missing {
    pub id: String,
    pub stamp: String,
}

fn stamps(store: &Store) -> Result<Stamps> {
    Ok(store.local(STAMPS)?.unwrap_or_default())
}

/// The records come from other devices, so a wrong one does nothing.
fn service(id: &str, data: Value) -> Option<Service> {
    let service: Service = serde_json::from_value(data).ok()?;
    let good = service.source.can_share() && service.source.key_name().as_deref() == Some(id);
    (good && service.source.check().is_ok()).then_some(service)
}

fn voice_stamp(id: &str, data: Value) -> Option<String> {
    let VoiceKey { key } = serde_json::from_value(data).ok()?;
    voice::is_key(id).then_some(key)
}

fn kind(id: &str) -> &'static str {
    if voice::is_key(id) { VOICE } else { KIND }
}

/// The stamp in the record of this key.
fn wanted(store: &Store, id: &str) -> Result<Option<String>> {
    let Some(data) = store.get::<Value>(kind(id), id)? else {
        return Ok(None);
    };
    Ok(if voice::is_key(id) {
        voice_stamp(id, data)
    } else {
        service(id, data).and_then(|service| service.key)
    })
}

/// Saves a new key without a stamp. A stop before `publish` then leaves no wrong stamp, and the devices still agree.
pub async fn replace_key(app: &App, id: &str, key: &str) -> Result<()> {
    let store = app.store()?;
    let mut stamps = stamps(&store)?;
    let old = stamps.remove(id);
    store.set_local(STAMPS, &stamps)?;
    let result = app.secrets()?.set(id, key).await;
    if let (Err(_), Some(old)) = (&result, old) {
        stamps.insert(id.into(), old);
        store.set_local(STAMPS, &stamps)?;
    }
    result
}

/// Shares the service with all devices. The caller holds the lock of the sources and saved a new key already.
pub async fn publish(app: &App, source: &AiSource) -> Result<()> {
    let Some(id) = source.key_name().filter(|_| source.can_share()) else {
        return Ok(());
    };
    let store = app.store()?;
    let (key, new) = stamp(app, &store, &id).await?;
    if let Some(stamps) = new {
        store.set_local(STAMPS, &stamps)?;
    }
    let source = source.clone();
    app.put(KIND, &id, &Service { source, key })
}

/// Shares a saved speech key with all devices. The caller holds the lock of the sources.
pub async fn publish_voice(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    let (Some(key), new) = stamp(app, &store, id).await? else {
        return Ok(());
    };
    // The record comes first. After a stop, the key has no stamp: `apply` keeps it, and the user can share it again.
    app.put(VOICE, id, &VoiceKey { key })?;
    if let Some(stamps) = new {
        store.set_local(STAMPS, &stamps)?;
    }
    Ok(())
}

/// The newest stamp of a key. A key of this device without a stamp gets a new one. The caller then saves these stamps.
async fn stamp(app: &App, store: &Store, id: &str) -> Result<(Option<String>, Option<Stamps>)> {
    let mut stamps = stamps(store)?;
    let last = wanted(store, id)?.max(stamps.get(id).cloned());
    // The user saved this key now, or in an older app that did not share it.
    if !stamps.contains_key(id) && app.secrets()?.names().await?.iter().any(|name| name == id) {
        let stamp = new_stamp(last.as_ref());
        stamps.insert(id.into(), stamp.clone());
        return Ok((Some(stamp), Some(stamps)));
    }
    Ok((last, None))
}

/// `true` if the other devices of the user can get this key.
pub fn is_shared(store: &Store, id: &str) -> Result<bool> {
    Ok(stamps(store)?.contains_key(id))
}

/// The name of the shared speech key that the user saved last.
pub fn newest_voice(store: &Store) -> Result<Option<String>> {
    let voices = stamps(store)?.into_iter().filter(|(id, _)| voice::is_key(id));
    Ok(voices.max_by(|a, b| a.1.cmp(&b.1)).map(|(id, _)| id))
}

/// Deletes a key on all devices. The caller holds the lock of the sources, and calls `forget` after its own work.
pub async fn delete_key(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    // The record comes first. After a stop, `apply` still deletes the key, and does not get it from another device.
    let kind = kind(id);
    if let Some(data) = store.get::<Value>(kind, id)? {
        match service(id, data) {
            // A server that works without a key stays.
            Some(Service { source, .. }) if !source.needs_key() => app.put(KIND, id, &Service { source, key: None })?,
            _ => app.delete(kind, id)?,
        }
    }
    app.secrets()?.delete(id).await
}

/// Ends a deletion. Until then, `apply` completes it after a stop.
pub fn forget(app: &App, id: &str) -> Result<()> {
    let store = app.store()?;
    let mut stamps = stamps(&store)?;
    if stamps.remove(id).is_some() {
        store.set_local(STAMPS, &stamps)?;
    }
    Ok(())
}

/// Brings the sources and the keys of this device in line with the records. Returns the keys that it must get first.
/// It never selects a source: only the user decides where the questions of a device go.
pub async fn apply(app: &App) -> Result<Vec<Missing>> {
    let _one = app.ai().sources.lock().await;
    let store = app.store()?;
    let mut stamps = stamps(&store)?;
    let names = app.secrets()?.names().await?;
    let mut recent = source::recent(app)?;
    let mut selected = source::selected(app)?;
    let mut received: Vec<String> = store.local(source::RECEIVED)?.unwrap_or_default();
    let before = (recent.clone(), selected.clone(), stamps.clone());

    // Another device deleted these keys. A key that this device never shared stays.
    let mut gone = Vec::new();
    for id in stamps.keys() {
        if store.is_known(kind(id), id)? && store.get::<Value>(kind(id), id)?.is_none() {
            gone.push(id.clone());
        }
    }
    for id in &gone {
        app.secrets()?.delete(id).await?;
        stamps.remove(id);
    }
    let is_gone = |source: &AiSource| source.key_name().is_some_and(|id| gone.contains(&id));
    recent.retain(|source| !is_gone(source));
    selected = selected.filter(|source| !is_gone(source));

    let mut missing = Vec::new();
    for (id, data) in store.list::<Value>(KIND)? {
        let Some(Service { source, key }) = service(&id, data) else {
            continue;
        };
        let has_key = names.contains(&id);
        match key {
            // Another device saved a new model before it heard about the new key of this one.
            Some(stamp) if has_key && stamps.get(&id).is_some_and(|own| *own > stamp) => {
                let (source, key) = (source.clone(), stamps.get(&id).cloned());
                app.put(KIND, &id, &Service { source, key })?;
            }
            Some(stamp) if !has_key || stamps.get(&id) != Some(&stamp) => {
                missing.push(Missing { id: id.clone(), stamp });
                // Without any key, the service cannot answer yet.
                if !has_key && source.needs_key() {
                    continue;
                }
            }
            Some(_) => {}
            // Another device deleted the key of a server that works without one.
            None => {
                if stamps.remove(&id).is_some() {
                    app.secrets()?.delete(&id).await?;
                }
            }
        }
        if let Some(selected) = selected.as_mut().filter(|selected| selected.is_same(&source)) {
            *selected = source.clone();
        }
        match recent.iter_mut().find(|old| old.is_same(&source)) {
            Some(old) => *old = source,
            // The end of the list is for the last choice on this device.
            None => {
                recent.insert(0, source);
                if !received.contains(&id) {
                    received.push(id);
                }
            }
        }
    }

    for (id, data) in store.list::<Value>(VOICE)? {
        let Some(stamp) = voice_stamp(&id, data) else {
            continue;
        };
        match stamps.get(&id).filter(|_| names.contains(&id)) {
            Some(own) if *own == stamp => {}
            // The clock of another device was wrong, so its older key replaced the record.
            Some(own) if *own > stamp => app.put(VOICE, &id, &VoiceKey { key: own.clone() })?,
            _ => missing.push(Missing { id, stamp }),
        }
    }

    if before != (recent.clone(), selected.clone(), stamps.clone()) {
        // This comes before the list, so that a phone never takes a new service for a choice of the user.
        store.set_local(source::RECEIVED, &received)?;
        if before.1.as_ref().is_some_and(is_gone) {
            // Another saved service can follow, but the user did not choose that one.
            store.set_local(source::PHONE_FIRST, &false)?;
        }
        source::write(app, &recent, &selected)?;
        // The stamps come last. After a stop, they still show which deleted keys to remove from the lists.
        store.set_local(STAMPS, &stamps)?;
    }
    // The record changed before the key, so the interface must look again.
    if gone.iter().any(|id| voice::is_key(id)) {
        app.changed(&[VOICE], true);
    }
    Ok(missing)
}

/// Saves a key from another device, if the user did not change it in the meantime.
pub async fn save_key(app: &App, missing: &Missing, key: &str) -> Result<()> {
    let Missing { id, stamp } = missing;
    let _one = app.ai().sources.lock().await;
    let store = app.store()?;
    if key.trim().is_empty() || wanted(&store, id)?.as_ref() != Some(stamp) {
        return Ok(());
    }
    app.secrets()?.set(id, key).await?;
    let mut stamps = stamps(&store)?;
    stamps.insert(id.clone(), stamp.clone());
    store.set_local(STAMPS, &stamps)?;
    if voice::is_key(id) {
        app.changed(&[VOICE], true);
    } else {
        source::announce(app);
    }
    Ok(())
}

/// The key for another device of the user. `None` if this device does not have exactly this one.
pub async fn key(app: &App, id: &str, stamp: &str) -> Result<Option<String>> {
    let _one = app.ai().sources.lock().await;
    if stamps(&*app.store()?)?.get(id).is_none_or(|own| own != stamp) {
        return Ok(None);
    }
    app.secrets()?.get(id).await
}
