use std::path::Path;
use std::time::Duration;

use super::*;
use crate::{Config, StandIns};

/// A private network for the devices of one test.
pub struct World {
    pub directory: tempfile::TempDir,
}

pub struct Device {
    pub app: App,
    pub data: PathBuf,
    computer: bool,
}

impl World {
    pub fn new() -> Self {
        Self {
            directory: tempfile::tempdir().unwrap(),
        }
    }

    pub fn device(&self, name: &str, computer: bool) -> Device {
        let data = self.directory.path().join(name);
        Device {
            app: self.start(&data, name, computer),
            data,
            computer,
        }
    }

    fn start(&self, data: &Path, name: &str, computer: bool) -> App {
        let app = App::new(Config {
            data: data.into(),
            device_name: name.into(),
            computer,
            ..Default::default()
        })
        .unwrap();
        app.use_stand_ins(StandIns {
            network: Some(self.directory.path().join("network")),
            packs: Some(PathBuf::new()),
            ..StandIns::default()
        });
        app
    }

    /// Closes the app and starts it again with the same data.
    pub async fn restart(&self, device: &mut Device) {
        device.app.close().await;
        self.start_again(device).await;
    }

    pub async fn start_again(&self, device: &mut Device) {
        let name = device.data.file_name().unwrap().to_str().unwrap().to_string();
        device.app = self.start(&device.data, &name, device.computer);
        device.call("devices.state", json!({})).await.unwrap();
    }

    /// Types the code of `host` on `device`.
    pub async fn join(&self, device: &Device, host: &Device) {
        let code = host.code().await;
        let joined = device.call("devices.join", json!({ "code": code })).await.unwrap();
        assert_eq!(joined["name"], host.app.config().device_name);
    }
}

impl Device {
    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.app.call(name, args).await
    }

    pub async fn error(&self, name: &str, args: Value) -> &'static str {
        self.call(name, args).await.unwrap_err().code
    }

    pub async fn code(&self) -> String {
        let shown = self.call("devices.showCode", json!({})).await.unwrap();
        shown["code"].as_str().unwrap().into()
    }

    /// The public key. The device is connected to others.
    pub fn id(&self) -> String {
        current(&self.app).unwrap().key.public().to_string()
    }

    pub fn is_alone(&self) -> bool {
        current(&self.app).is_none()
    }

    /// The names in the list of the interface.
    pub fn names(&self) -> Vec<String> {
        list(&self.app).unwrap().into_iter().map(|device| device.name).collect()
    }

    fn says_removed(&self) -> bool {
        matches!(self.app.state(), AppState::Open { removed: true, .. })
    }

    pub fn notes(&self) -> Vec<String> {
        let notes = self.app.store().unwrap().list::<Value>("note").unwrap();
        notes.into_iter().map(|(id, _)| id).collect()
    }
}

/// Waits for a result of background work.
pub async fn until(what: &str, mut check: impl FnMut() -> bool) {
    for _ in 0..1000 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what} did not happen in 10 seconds");
}

fn note(device: &Device, id: &str) {
    device.app.put("note", id, &json!(1)).unwrap();
}

#[tokio::test]
async fn the_app_opens_at_once_and_keeps_its_library() {
    let world = World::new();
    let mut a = world.device("a", true);
    let state = a.call("devices.state", json!({})).await.unwrap();
    assert_eq!((&state["status"], &state["firstRun"]), (&json!("open"), &json!(true)));
    assert_eq!(a.names(), ["a"]);
    note(&a, "1");

    world.restart(&mut a).await;
    let again = a.call("devices.state", json!({})).await.unwrap();
    assert_eq!(
        (&again["libraryId"], &again["deviceId"]),
        (&state["libraryId"], &state["deviceId"])
    );
    assert_eq!(again["firstRun"], false);
    assert_eq!(a.notes(), ["1"]);
    // Without another device, there is no network, no key and no question for the key store.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(a.is_alone());
    assert_eq!(a.app.secrets().unwrap().get(SESSION).await.unwrap(), None);
}

#[tokio::test]
async fn a_code_connects_two_devices_and_both_keep_their_notes() {
    let world = World::new();
    let (mut a, mut b) = (world.device("a", true), world.device("b", false));
    note(&a, "a");
    note(&b, "b");
    world.join(&b, &a).await;
    // The answer stays for a page that asks late.
    assert_eq!(a.call("devices.waitForDevice", json!({})).await.unwrap()["name"], "b");
    until("the notes", || a.notes() == ["a", "b"] && b.notes() == ["a", "b"]).await;
    assert_eq!(
        (a.names(), b.names()),
        (vec!["a".into(), "b".into()], vec!["b".into(), "a".into()])
    );
    world.restart(&mut a).await;
    world.restart(&mut b).await;
    note(&a, "c");
    until("the sync after a restart", || b.notes() == ["a", "b", "c"]).await;
}

#[tokio::test]
async fn a_code_can_have_spaces_and_works_one_time() {
    let world = World::new();
    let (a, b, c) = (
        world.device("a", true),
        world.device("b", false),
        world.device("c", false),
    );
    let code = a.code().await;
    assert!(code.len() == 8 && code.bytes().all(|byte| byte.is_ascii_digit()));
    // The page can open again. The code on the other screen stays good.
    assert_eq!(a.code().await, code);
    let spaces = json!({ "code": format!(" {} {}", &code[..4], &code[4..]) });
    b.call("devices.join", spaces).await.unwrap();
    until("the end of the code", || {
        lock(&a.app.devices().offer).as_ref().unwrap().is_done()
    })
    .await;
    assert_ne!(a.code().await, code);
    assert_eq!(c.error("devices.join", json!({ "code": code })).await, "noDevice");
    assert!(c.is_alone());
}

#[tokio::test]
async fn a_wrong_or_hidden_code_connects_nothing() {
    let world = World::new();
    let (a, b) = (world.device("a", true), world.device("b", false));
    let code = a.code().await;
    assert_eq!(a.error("devices.join", json!({ "code": code })).await, "sameDevice");
    for wrong in ["", "1234567", "123456789", "abcdefgh"] {
        assert_eq!(b.error("devices.join", json!({ "code": wrong })).await, "wrongCode");
    }
    let (end, _) = tokio::join!(
        a.error("devices.waitForDevice", json!({})),
        a.call("devices.hideCode", json!({}))
    );
    assert_eq!(end, "codeEnded");
    assert_eq!(b.error("devices.join", json!({ "code": code })).await, "noDevice");
    assert!(a.is_alone() && b.is_alone());
}

/// The lookup service sees the public key of the code, so the key alone must not be enough.
#[tokio::test]
async fn a_caller_without_the_proof_gets_no_name_and_no_place_in_the_list() {
    let world = World::new();
    let (a, b) = (world.device("a", true), world.device("b", false));
    let code = a.code().await;
    let network = world.directory.path().join("network");
    until("the endpoint", || {
        network.exists() && std::fs::read_dir(&network).unwrap().count() == 1
    })
    .await;
    let entry = std::fs::read_dir(&network).unwrap().next().unwrap().unwrap();
    let key: PublicKey = entry.file_name().to_str().unwrap().parse().unwrap();
    let endpoint = sync::network::open(SecretKey::generate(), pairing::ALPN, Some(&network), None)
        .await
        .unwrap();
    let connection = sync::network::connect(&endpoint, key, pairing::ALPN, Some(&network), None)
        .await
        .unwrap();
    let (mut send, mut receive) = connection.open_bi().await.unwrap();
    let stranger = SecretKey::generate().public().to_string();
    let hello = json!({ "proof": vec![0; 32], "device": { "id": stranger, "name": "x", "computer": true } });
    sync::protocol::write(&mut send, &hello).await.unwrap();
    let answer: Value = sync::protocol::read(&mut receive).await.unwrap();
    assert_eq!(answer, json!({ "type": "failed", "code": "wrongCode" }));
    assert!(a.is_alone());
    connection.close(0u32.into(), b"");
    // The attempt does not use up the code.
    b.call("devices.join", json!({ "code": code })).await.unwrap();
    assert_eq!(a.names(), ["a", "b"]);
}

#[tokio::test]
async fn all_devices_hear_about_a_new_one() {
    let world = World::new();
    let (a, b, c) = (
        world.device("a", true),
        world.device("b", false),
        world.device("c", false),
    );
    world.join(&b, &a).await;
    // The phone brings the third device, so no computer is necessary for this.
    world.join(&c, &b).await;
    until("the lists", || {
        [&a, &b, &c].iter().all(|device| device.names().len() == 3)
    })
    .await;
    let engine = |device: &Device| lock(&current(&device.app).unwrap().engine).clone();
    until("the direct connection", || {
        engine(&a).is_some_and(|engine| engine.is_connected(&c.id()))
            && engine(&c).is_some_and(|engine| engine.is_connected(&a.id()))
    })
    .await;
}

#[tokio::test]
async fn two_groups_become_one() {
    let world = World::new();
    let (a, b) = (world.device("a", true), world.device("b", false));
    let (c, d) = (world.device("c", true), world.device("d", false));
    world.join(&b, &a).await;
    world.join(&d, &c).await;
    note(&b, "1");
    world.join(&c, &a).await;
    until("one group", || {
        [&a, &b, &c, &d]
            .iter()
            .all(|device| device.names().len() == 4 && device.notes() == ["1"])
    })
    .await;
}

#[tokio::test]
async fn a_removed_device_keeps_its_notes_and_can_come_back() {
    let world = World::new();
    let (a, b, c) = (
        world.device("a", true),
        world.device("b", false),
        world.device("c", false),
    );
    world.join(&b, &a).await;
    world.join(&c, &a).await;
    note(&a, "1");
    until("the note", || b.notes() == ["1"] && c.names().len() == 3).await;
    let id = b.id();
    // The phone can remove a device too.
    until("the list", || b.names().len() == 3).await;
    c.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    until("the removal", || b.is_alone() && b.says_removed()).await;
    until("the lists", || a.names() == ["a", "c"] && c.names() == ["c", "a"]).await;
    // Twice is no error.
    a.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    assert_eq!(b.names(), ["b"]);
    note(&a, "2");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(b.notes(), ["1"]);

    world.join(&b, &c).await;
    assert!(!b.says_removed());
    assert_ne!(b.id(), id);
    until("the new connection", || b.notes() == ["1", "2"] && a.names().len() == 3).await;
}

#[tokio::test]
async fn a_device_that_was_off_hears_about_its_removal() {
    let world = World::new();
    let (a, mut b) = (world.device("a", true), world.device("b", false));
    world.join(&b, &a).await;
    note(&b, "1");
    until("the note", || a.notes() == ["1"]).await;
    let id = b.id();
    b.app.close().await;
    a.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    world.start_again(&mut b).await;
    until("the removal", || b.is_alone() && b.says_removed()).await;
    let _gate = b.app.devices().gate.lock().await;
    assert_eq!(b.app.secrets().unwrap().get(SESSION).await.unwrap(), None);
    assert_eq!(b.notes(), ["1"]);
}

/// The user types a code at once, before the device hears that it was removed.
#[tokio::test]
async fn a_removed_device_gets_a_new_key_during_the_pairing() {
    let world = World::new();
    let (a, b) = (world.device("a", true), world.device("b", false));
    world.join(&b, &a).await;
    let id = b.id();
    // The removal reaches `a` only.
    disconnect(&b.app, true).await;
    a.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    world.join(&b, &a).await;
    assert_ne!(b.id(), id);
    until("the lists", || a.names() == ["a", "b"] && b.names() == ["b", "a"]).await;
}

#[tokio::test]
async fn a_device_leaves_and_the_others_forget_it() {
    let world = World::new();
    let (a, b, c) = (
        world.device("a", true),
        world.device("b", false),
        world.device("c", false),
    );
    world.join(&b, &a).await;
    world.join(&c, &a).await;
    note(&a, "1");
    until("the notes", || b.notes() == ["1"] && c.names().len() == 3).await;
    b.call("devices.remove", json!({ "deviceId": b.id() })).await.unwrap();
    assert!(b.is_alone() && !b.says_removed());
    assert_eq!(b.notes(), ["1"]);
    until("the lists", || a.names() == ["a", "c"] && c.names() == ["c", "a"]).await;
    assert_eq!(a.error("devices.remove", json!({ "deviceId": "x" })).await, "notFound");
}

/// The files of an app that still had accounts.
/// `paige-host` runs one command and ends, so the first command cannot come too early.
#[tokio::test]
async fn the_first_command_after_a_start_knows_the_devices() {
    let world = World::new();
    let (mut a, b) = (world.device("a", true), world.device("b", false));
    world.join(&a, &b).await;
    for _ in 0..5 {
        a.app.close().await;
        a.app = world.start(&a.data, "a", true);
        let list = a.call("devices.list", json!({})).await.unwrap();
        assert_eq!(list.as_array().unwrap().len(), 2, "{list}");
    }
    a.app.close().await;
    a.app = world.start(&a.data, "a", true);
    a.call("devices.remove", json!({ "deviceId": b.id() })).await.unwrap();
    assert_eq!(a.names(), ["a"]);
}

#[tokio::test]
async fn devices_of_an_old_account_stay_connected() {
    let world = World::new();
    let old = "a".repeat(32);
    let keys = [SecretKey::generate(), SecretKey::generate()];
    let list: Vec<Value> = ["a", "b", "waiting"]
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let key = keys.get(index).cloned().unwrap_or_else(SecretKey::generate);
            json!({ "id": format!("{index}"), "name": name, "computer": index == 0, "approved": index < 2,
                "key": key.public().to_string(), "createdAt": 1, "lastSeenAt": 1 })
        })
        .collect();
    let mut devices = Vec::new();
    for (index, name) in ["a", "b"].iter().enumerate() {
        let data = world.directory.path().join(name);
        let directory = data.join(DIRECTORY).join(&old);
        std::fs::create_dir_all(&directory).unwrap();
        let store = Store::open(&directory.join(DATABASE), &format!("{index}")).unwrap();
        store.put("note", name, &json!(1)).unwrap();
        store.set_local(OPENED, &true).unwrap();
        store
            .set_local(OLD_DEVICES, &json!({ "approved": true, "devices": list }))
            .unwrap();
        drop(store);
        let saved = json!({ "server": null, "remove": [], "account": { "accountId": old, "email": "reader@example.com",
            "deviceId": format!("{index}"), "approved": true, "trialLeft": 3, "deleting": false } });
        std::fs::write(data.join("account.json"), saved.to_string()).unwrap();
        let session = json!({ "token": "t", "key": hex(&keys[index].to_bytes()) });
        let secrets = json!({ "session": session.to_string() });
        std::fs::write(directory.join("secrets.json"), secrets.to_string()).unwrap();
        devices.push(world.device(name, index == 0));
    }
    for device in &devices {
        let state = device.call("devices.state", json!({})).await.unwrap();
        assert_eq!((&state["libraryId"], &state["firstRun"]), (&json!(old), &json!(false)));
    }
    until("the notes", || {
        devices.iter().all(|device| device.notes() == ["a", "b"])
    })
    .await;
    assert_eq!(devices[0].names(), ["a", "b"]);
    let file = std::fs::read_to_string(devices[0].data.join("account.json")).unwrap();
    assert!(!file.contains("example.com"), "{file}");
}

#[tokio::test]
async fn the_books_of_a_signed_out_account_open_again() {
    let world = World::new();
    let data = world.directory.path().join("a");
    let (books, deleted) = ("b".repeat(32), "d".repeat(32));
    for id in [&books, &deleted] {
        let directory = data.join(DIRECTORY).join(id);
        std::fs::create_dir_all(&directory).unwrap();
        let store = Store::open(&directory.join(DATABASE), "x").unwrap();
        store.put("note", id, &json!(1)).unwrap();
    }
    let saved = json!({ "server": null, "account": null, "remove": [deleted, "../a"] });
    std::fs::write(data.join("account.json"), saved.to_string()).unwrap();
    let a = world.device("a", true);
    assert_eq!(a.notes(), [books]);
    assert!(!data.join(DIRECTORY).join(deleted).exists());
}

#[tokio::test]
async fn a_late_task_of_a_closed_library_reaches_nothing() {
    let world = World::new();
    let a = world.device("a", true);
    let late = a.app.bound();
    let (store, mut events) = (a.app.store().unwrap(), a.app.subscribe());
    let task = a.app.spawn(std::future::pending::<()>());
    a.app.close().await;
    assert_eq!(task.await.unwrap(), None);
    while events.try_recv().is_ok() {}
    assert!(late.put("note", "late", &json!(1)).is_err());
    assert!(store.put("note", "late", &json!(1)).is_err());
    assert!(late.secrets().is_err() && late.library_directory().is_err());
    assert_eq!(late.state(), AppState::Closed);
    late.emit("ai.answer", json!({}));
    assert!(events.try_recv().is_err());
    assert_eq!(a.error("devices.showCode", json!({})).await, "closed");
}
