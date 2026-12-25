use std::path::Path;
use std::time::Duration;

use paige_server::{Kind, Mail, Options, Server, Upstream};
use tokio::sync::mpsc::UnboundedReceiver;

use super::*;
use crate::{Config, StandIns};

pub const EMAIL: &str = "reader@example.com";

/// An account server and a private network for the devices of one test.
pub struct World {
    pub directory: tempfile::TempDir,
    pub url: String,
    codes: tokio::sync::Mutex<UnboundedReceiver<(String, String)>>,
    server: Server,
    task: Mutex<Option<JoinHandle<()>>>,
}

pub struct Device {
    pub app: App,
    pub data: PathBuf,
    computer: bool,
}

impl World {
    pub async fn new() -> Self {
        Self::with_model(None).await
    }

    pub async fn with_model(upstream: Option<Upstream>) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let (sender, codes) = mpsc::unbounded_channel();
        let options = Options {
            mail: Mail::Channel(sender),
            upstream,
            behind_proxy: false,
            code_pause_ms: 0,
        };
        let server = Server::open(&directory.path().join("server.db"), options).unwrap();
        let world = Self {
            directory,
            url: String::new(),
            codes: tokio::sync::Mutex::new(codes),
            server,
            task: Mutex::default(),
        };
        let url = world.serve("127.0.0.1:0").await;
        Self { url, ..world }
    }

    async fn serve(&self, address: &str) -> String {
        let listener = tokio::net::TcpListener::bind(address).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = self.server.clone();
        let task = tokio::spawn(async move { server.serve(listener).await.unwrap() });
        *lock(&self.task) = Some(task);
        url
    }

    /// Ends the server and its connections. The devices then have no contact.
    pub async fn stop_server(&self) {
        let task = lock(&self.task).take().unwrap();
        task.abort();
        let _ = task.await;
    }

    pub async fn start_server(&self) {
        self.serve(self.url.trim_start_matches("http://")).await;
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
            server: self.url.clone(),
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
        let name = device.data.file_name().unwrap().to_str().unwrap().to_string();
        device.app = self.start(&device.data, &name, device.computer);
        device.call("account.state", json!({})).await.unwrap();
    }

    pub async fn code(&self, email: &str) -> String {
        let (address, code) = self.codes.lock().await.recv().await.unwrap();
        assert_eq!(address, email);
        code
    }

    pub async fn sign_in(&self, device: &Device, email: &str) -> Value {
        device
            .call("account.requestCode", json!({ "email": email }))
            .await
            .unwrap();
        let code = self.code(email).await;
        let args = json!({ "email": email, "code": code });
        device.call("account.signIn", args).await.unwrap()
    }

    /// Signs in and approves on `computer`.
    pub async fn join(&self, device: &Device, computer: &Device) {
        self.sign_in(device, EMAIL).await;
        let id = device.id();
        computer
            .call("account.approve", json!({ "deviceId": id }))
            .await
            .unwrap();
        until("the approval", || device.approved()).await;
    }
}

impl Device {
    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.app.call(name, args).await
    }

    pub async fn error(&self, name: &str, args: Value) -> &'static str {
        self.call(name, args).await.unwrap_err().code
    }

    pub fn id(&self) -> String {
        match self.app.account() {
            AccountState::SignedIn { device_id, .. } => device_id,
            AccountState::SignedOut => panic!("no account is open"),
        }
    }

    pub fn account_id(&self) -> String {
        match self.app.account() {
            AccountState::SignedIn { account_id, .. } => account_id,
            AccountState::SignedOut => panic!("no account is open"),
        }
    }

    pub fn approved(&self) -> bool {
        matches!(self.app.account(), AccountState::SignedIn { approved: true, .. })
    }

    pub fn is_offline(&self) -> bool {
        matches!(self.app.account(), AccountState::SignedIn { offline: true, .. })
    }

    pub fn signed_out(&self) -> bool {
        self.app.account() == AccountState::SignedOut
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

#[tokio::test]
async fn a_new_user_signs_in_and_stays_signed_in() {
    let world = World::new().await;
    let mut a = world.device("a", true);
    assert_eq!(a.call("account.state", json!({})).await.unwrap()["status"], "signedOut");
    let state = world.sign_in(&a, EMAIL).await;
    assert_eq!((&state["approved"], &state["firstRun"]), (&json!(true), &json!(true)));
    assert_eq!(state["email"], EMAIL);
    a.app.put("note", "1", &json!(1)).unwrap();

    world.restart(&mut a).await;
    let state = a.call("account.state", json!({})).await.unwrap();
    assert_eq!(
        (&state["status"], &state["firstRun"]),
        (&json!("signedIn"), &json!(false))
    );
    assert_eq!(a.notes(), ["1"]);
}

#[tokio::test]
async fn the_app_opens_without_a_network_and_recovers() {
    let world = World::new().await;
    let mut a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    a.app.put("note", "1", &json!(1)).unwrap();
    a.app.close().await;
    world.stop_server().await;

    world.restart(&mut a).await;
    assert_eq!(a.notes(), ["1"]);
    until("the offline state", || a.is_offline()).await;
    assert_eq!(a.call("account.devices", json!({})).await.unwrap()[0]["current"], true);

    world.start_server().await;
    until("the contact", || !a.is_offline()).await;
}

#[tokio::test]
async fn a_wrong_code_leaves_the_device_signed_out() {
    let world = World::new().await;
    let a = world.device("a", true);
    a.call("account.requestCode", json!({ "email": EMAIL })).await.unwrap();
    let code = world.code(EMAIL).await;
    let wrong = if code == "111111" { "222222" } else { "111111" };
    let sign_in = |code: &str| json!({ "email": EMAIL, "code": code });
    assert_eq!(a.error("account.signIn", sign_in(wrong)).await, "wrongCode");
    assert!(a.signed_out());
    a.call("account.signIn", sign_in(&code)).await.unwrap();
    assert_eq!(a.error("account.signIn", sign_in(&code)).await, "signedIn");
}

#[tokio::test]
async fn the_second_device_waits_and_a_rejection_signs_it_out() {
    let world = World::new().await;
    let (a, b, c) = (
        world.device("a", true),
        world.device("b", false),
        world.device("c", false),
    );
    world.sign_in(&a, EMAIL).await;
    let state = world.sign_in(&b, EMAIL).await;
    assert_eq!(state["approved"], false);
    assert_eq!(b.call("sync.state", json!({})).await.unwrap()["status"], "pending");

    let devices = b.call("account.devices", json!({})).await.unwrap();
    assert_eq!(devices.as_array().unwrap().len(), 2);
    assert_eq!(
        b.error("account.approve", json!({ "deviceId": b.id() })).await,
        "notApproved"
    );

    // The approval arrives without a request from the interface.
    a.call("account.approve", json!({ "deviceId": b.id() })).await.unwrap();
    until("the approval", || b.approved()).await;

    world.sign_in(&c, EMAIL).await;
    a.call("account.removeDevice", json!({ "deviceId": c.id() }))
        .await
        .unwrap();
    until("the rejection", || c.signed_out()).await;
    assert!(b.approved());
}

#[tokio::test]
async fn another_account_does_not_see_the_data() {
    let world = World::new().await;
    let a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    let first = a.account_id();
    a.app.put("note", "secret", &json!(1)).unwrap();
    let late = a.app.bound();
    let (store, mut events) = (a.app.store().unwrap(), a.app.subscribe());
    let task = a.app.spawn(std::future::pending::<()>());
    a.call("account.signOut", json!({})).await.unwrap();
    assert_eq!(a.app.store().err().unwrap().code, "signedOut");
    assert_eq!(a.error("account.devices", json!({})).await, "signedOut");

    let state = world.sign_in(&a, "other@example.com").await;
    assert_eq!((&state["firstRun"], &state["approved"]), (&json!(true), &json!(true)));
    assert!(a.notes().is_empty());

    // A late task of the first account reaches neither the database nor the interface.
    assert_eq!(task.await.unwrap(), None);
    while events.try_recv().is_ok() {}
    assert!(late.put("note", "late", &json!(1)).is_err());
    assert!(store.put("note", "late", &json!(1)).is_err());
    assert!(late.secrets().is_err() && late.account_directory().is_err());
    assert_eq!(late.account(), AccountState::SignedOut);
    late.emit("ai.answer", json!({}));
    assert!(events.try_recv().is_err());
    assert!(a.notes().is_empty());

    a.call("account.signOut", json!({})).await.unwrap();
    let state = world.sign_in(&a, EMAIL).await;
    assert_eq!((a.account_id(), &state["firstRun"]), (first, &json!(false)));
    assert_eq!(a.notes(), ["secret"]);
}

#[tokio::test]
async fn a_sign_out_without_a_network_does_not_block_the_next_sign_in() {
    let world = World::new().await;
    let a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    world.stop_server().await;
    a.call("account.signOut", json!({})).await.unwrap();
    assert!(a.signed_out());
    world.start_server().await;
    // The old session of this computer would make the new one wait.
    let state = world.sign_in(&a, EMAIL).await;
    assert_eq!(state["approved"], true);
    let devices = a.call("account.devices", json!({})).await.unwrap();
    assert_eq!(devices.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_removed_device_signs_out_at_the_next_contact() {
    let world = World::new().await;
    let (a, mut b) = (world.device("a", true), world.device("b", false));
    world.sign_in(&a, EMAIL).await;
    world.join(&b, &a).await;
    let id = b.id();
    b.app.close().await;
    a.call("account.removeDevice", json!({ "deviceId": id })).await.unwrap();
    // Twice is no error.
    a.call("account.removeDevice", json!({ "deviceId": id })).await.unwrap();
    world.restart(&mut b).await;
    until("the sign-out", || b.signed_out()).await;
    // The gate opens after the end of the sign-out.
    let _gate = b.app.accounts().gate.lock().await;
    let secrets = b.app.secrets_of(&a.account_id());
    assert_eq!(secrets.get(SESSION).await.unwrap(), None);
}

#[tokio::test]
async fn deletion_removes_the_directory_and_signs_out_the_other_devices() {
    let world = World::new().await;
    let (mut a, b) = (world.device("a", true), world.device("b", true));
    world.sign_in(&a, EMAIL).await;
    world.join(&b, &a).await;
    let directory = a.app.account_directory().unwrap();
    std::fs::create_dir_all(directory.join("books")).unwrap();
    a.app.secrets().unwrap().set("api", "secret").await.unwrap();

    assert_eq!(
        a.error("account.delete", json!({ "code": "000000" })).await,
        "codeExpired"
    );
    assert!(directory.exists() && !a.signed_out());
    a.call("account.requestCode", json!({ "email": "" })).await.unwrap();
    let code = world.code(EMAIL).await;
    a.call("account.delete", json!({ "code": code })).await.unwrap();
    assert!(a.signed_out() && !directory.exists());
    until("the sign-out of the other device", || b.signed_out()).await;

    // A late write made the directory again. The next start removes it.
    std::fs::create_dir_all(directory.join("books")).unwrap();
    world.restart(&mut a).await;
    assert!(!directory.exists());
    let state = world.sign_in(&a, EMAIL).await;
    assert_eq!((&state["approved"], &state["firstRun"]), (&json!(true), &json!(true)));
}

#[tokio::test]
async fn a_deletion_with_a_lost_answer_still_removes_the_directory() {
    let world = World::new().await;
    let mut a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    let directory = a.app.account_directory().unwrap();
    // The server deletes the account, but this device does not know the result.
    let client = current(&a.app).unwrap().client.clone();
    a.app.close().await;
    save(&a.app, |saved| saved.account.as_mut().unwrap().deleting = true)
        .await
        .unwrap();
    client.post::<()>("/v1/account/code", json!({})).await.unwrap();
    let code = world.code(EMAIL).await;
    client
        .post::<()>("/v1/account/delete", json!({ "code": code }))
        .await
        .unwrap();
    world.restart(&mut a).await;
    until("the end of the account", || a.signed_out() && !directory.exists()).await;
}

#[tokio::test]
async fn an_old_answer_does_not_end_a_running_deletion() {
    let world = World::new().await;
    let a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    let session = current(&a.app).unwrap();
    // `delete` holds the gate from its first step to its last one.
    let gate = a.app.accounts().gate.lock().await;
    save(&a.app, |saved| saved.account.as_mut().unwrap().deleting = true)
        .await
        .unwrap();
    refresh(&session).await.unwrap();
    assert!(is_deleting(&a.app));
    drop(gate);
    refresh(&session).await.unwrap();
    assert!(!is_deleting(&a.app));
}

#[tokio::test]
async fn a_lost_answer_to_the_sign_in_does_not_make_a_second_device() {
    let world = World::new().await;
    let a = world.device("a", true);
    let state = world.sign_in(&a, EMAIL).await;
    // Put the device back to the moment before the answer: the server knows the key, and the device only has the key.
    let session = current(&a.app).unwrap();
    let new = NewKey {
        email: EMAIL.into(),
        key: hex(&session.key.to_bytes()),
    };
    drop(session);
    forget(&a.app, &a.account_id()).await.unwrap();
    let spare = a.app.secrets_of(NO_ACCOUNT);
    spare.set(NEW_KEY, &serde_json::to_string(&new).unwrap()).await.unwrap();

    let again = world.sign_in(&a, EMAIL).await;
    assert_eq!(
        (&again["deviceId"], &again["approved"]),
        (&state["deviceId"], &json!(true))
    );
    assert_eq!(spare.get(NEW_KEY).await.unwrap(), None);
}

#[tokio::test]
async fn the_server_address_changes_only_without_an_account() {
    let world = World::new().await;
    let a = world.device("a", true);
    let server = |url: Value| json!({ "url": url });
    assert_eq!(a.call("account.server", json!({})).await.unwrap()["url"], world.url);
    assert_eq!(
        a.error("account.server", server(json!("http://example.com"))).await,
        "badAddress"
    );
    let other = server(json!("http://127.0.0.1:9/"));
    assert_eq!(
        a.call("account.server", other).await.unwrap()["url"],
        "http://127.0.0.1:9"
    );
    assert_eq!(
        a.error("account.requestCode", json!({ "email": EMAIL })).await,
        "network"
    );
    a.call("account.server", server(json!(""))).await.unwrap();
    world.sign_in(&a, EMAIL).await;
    assert_eq!(
        a.error("account.server", server(json!("http://127.0.0.1:9"))).await,
        "signedIn"
    );
}

#[tokio::test]
async fn a_wrong_server_cannot_open_the_data_of_another_account() {
    let world = World::new().await;
    let a = world.device("a", true);
    world.sign_in(&a, EMAIL).await;
    let id = a.account_id();
    a.call("account.signOut", json!({})).await.unwrap();
    // This server gives the ID of the first account to another address.
    let reply = move |axum::Json(request): axum::Json<Value>| async move {
        axum::Json(json!({ "token": "t", "state": {
            "accountId": id, "email": request["email"], "deviceId": "d".repeat(32), "approved": true,
            "trialLeft": 20, "version": 1, "now": 1, "devices": [],
        }}))
    };
    let router = axum::Router::new()
        .route(
            "/v1/challenge",
            axum::routing::post(|| async { axum::Json(json!({ "challenge": "c" })) }),
        )
        .route("/v1/sign-in", axum::routing::post(reply));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    a.call("account.server", json!({ "url": url })).await.unwrap();
    let args = json!({ "email": "other@example.com", "code": "1" });
    assert_eq!(a.error("account.signIn", args).await, "wrongAccount");
    assert!(a.signed_out());
}

#[tokio::test]
async fn asks_with_the_trial_quota() {
    let body = "data: {\"choices\":[{\"delta\":{\"content\":\"慢慢\"}}]}\n\ndata: [DONE]\n\n";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = axum::Router::new().fallback(move || async move { body });
    tokio::spawn(async move { axum::serve(listener, router).await });
    let world = World::with_model(Some(Upstream {
        kind: Kind::OpenAi,
        url,
        key: "k".into(),
        model: "m".into(),
        name: "Trial".into(),
    }))
    .await;
    let (a, b) = (world.device("a", true), world.device("b", false));
    world.sign_in(&a, EMAIL).await;
    world.sign_in(&b, EMAIL).await;
    let prompt = || Prompt {
        system: "s".into(),
        user: "u".into(),
    };
    let (send, mut pieces) = mpsc::channel(10);
    assert_eq!(ask_trial(&a.app, prompt(), send).await.unwrap(), "Trial");
    assert_eq!(pieces.recv().await.unwrap(), "慢慢");
    assert!(matches!(a.app.account(), AccountState::SignedIn { trial_left: 19, .. }));

    let (send, _pieces) = mpsc::channel(10);
    assert_eq!(ask_trial(&b.app, prompt(), send).await.unwrap_err().code, "notApproved");
}

#[tokio::test]
async fn a_removal_after_a_failed_deletion_keeps_the_data() {
    let world = World::new().await;
    let mut a = world.device("a", true);
    let b = world.device("b", true);
    world.sign_in(&a, EMAIL).await;
    world.join(&b, &a).await;
    let directory = a.app.account_directory().unwrap();
    let id = a.id();
    // The request never arrives, so the account stays.
    world.stop_server().await;
    assert_eq!(a.error("account.delete", json!({ "code": "123456" })).await, "network");
    a.app.close().await;
    world.start_server().await;
    b.call("account.removeDevice", json!({ "deviceId": id })).await.unwrap();
    world.restart(&mut a).await;
    until("the sign-out", || a.signed_out()).await;
    // The app shows the sign-out before it would delete the files.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(directory.exists(), "a removed device lost its books and notes");
}
