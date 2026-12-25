use std::sync::atomic::{AtomicUsize, Ordering};

use iroh_base::SecretKey;
use serde_json::{Value, json};

use super::*;

const EMAIL: &str = "reader@example.com";

struct Test {
    server: Server,
    url: String,
    http: reqwest::Client,
    _data: tempfile::TempDir,
}

#[derive(Clone)]
struct Signed {
    token: String,
    id: String,
    state: AccountInfo,
}

async fn listen(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

async fn start(upstream: Option<Upstream>) -> Test {
    let data = tempfile::tempdir().unwrap();
    let options = Options {
        mail: Mail::Terminal,
        upstream,
        behind_proxy: true,
        code_pause_ms: CODE_PAUSE_MS,
    };
    let server = Server::open(&data.path().join("test.db"), options).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(server.clone().serve(listener));
    Test {
        server,
        url,
        http: reqwest::Client::new(),
        _data: data,
    }
}

impl Test {
    async fn post(&self, path: &str, token: &str, body: Value) -> Result<Value, String> {
        let request = self.http.post(format!("{}{path}", self.url)).bearer_auth(token);
        read(request.json(&body).send().await.unwrap()).await
    }

    async fn state(&self, token: &str, version: Option<u64>) -> Result<AccountInfo, String> {
        let query = version.map(|version| format!("?version={version}")).unwrap_or_default();
        let request = self
            .http
            .get(format!("{}/v1/state{query}", self.url))
            .bearer_auth(token);
        let value = read(request.send().await.unwrap()).await?;
        Ok(serde_json::from_value(value).unwrap())
    }

    /// Makes a code without the mail and without the pause. `device` is a public key or a device ID.
    fn code(&self, email: &str, device: &str) -> String {
        let mut codes = lock(&self.server.0.codes);
        codes.forget(email, device);
        codes.create(email, device, 0, now_ms()).unwrap()
    }

    async fn request(&self, email: &str, code: &str, computer: bool, key: &SecretKey) -> SignInRequest {
        let reply = self.post("/v1/challenge", "", json!({})).await.unwrap();
        let challenge = reply["challenge"].as_str().unwrap().to_string();
        SignInRequest {
            email: email.into(),
            code: code.into(),
            name: "Device".into(),
            computer,
            key: key.public().to_string(),
            signature: key.sign(&proof(&challenge, &normal_email(email))).to_string(),
            challenge,
        }
    }

    async fn send(&self, request: &SignInRequest) -> Result<Signed, String> {
        let value = self
            .post("/v1/sign-in", "", serde_json::to_value(request).unwrap())
            .await?;
        let reply: SignInReply = serde_json::from_value(value).unwrap();
        Ok(Signed {
            token: reply.token,
            id: reply.state.device_id.clone(),
            state: reply.state,
        })
    }

    async fn sign_in(&self, email: &str, computer: bool) -> Signed {
        let key = SecretKey::generate();
        let code = self.code(email, &public(&key));
        let request = self.request(email, &code, computer, &key).await;
        self.send(&request).await.unwrap()
    }

    async fn ask(&self, token: &str) -> Result<Vec<TrialLine>, String> {
        let request = self.http.post(format!("{}/v1/trial", self.url)).bearer_auth(token);
        let response = request
            .json(&json!({ "system": "s", "user": "u" }))
            .send()
            .await
            .unwrap();
        if !response.status().is_success() {
            return Err(response.json::<Failure>().await.unwrap().code);
        }
        let text = response.text().await.unwrap();
        Ok(text.lines().map(|line| serde_json::from_str(line).unwrap()).collect())
    }
}

fn public(key: &SecretKey) -> String {
    key.public().to_string()
}

async fn read(response: reqwest::Response) -> Result<Value, String> {
    if response.status().is_success() {
        Ok(response.json().await.unwrap())
    } else {
        Err(response.json::<Failure>().await.unwrap().code)
    }
}

fn code_error<T>(result: Result<T, String>) -> String {
    result.err().expect("the request must fail")
}

/// A model service that sends `answer` as the body.
async fn model(kind: Kind, answer: &'static str) -> (Upstream, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = count.clone();
    let url = listen(Router::new().fallback(move || {
        counter.fetch_add(1, Ordering::SeqCst);
        async move { answer }
    }))
    .await;
    let upstream = Upstream {
        kind,
        url,
        key: "test-key".into(),
        model: "test-model".into(),
        name: "Test model".into(),
    };
    (upstream, count)
}

const GOOD: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"慢慢\"}}]}\n\n\
    data: {\"choices\":[{\"delta\":{\"content\":\"走\"}}]}\n\ndata: [DONE]\n\n";
const BROKEN: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"慢慢\"}}]}\n\n";

#[test]
fn the_app_knows_every_code() {
    assert_eq!(ALL_CODES, paige_wire::CODES);
}

#[tokio::test]
async fn the_first_device_is_approved_and_the_next_one_waits_for_a_computer() {
    let test = start(None).await;
    let computer = test.sign_in(EMAIL, true).await;
    assert!(computer.state.approved);
    let phone = test.sign_in(EMAIL, false).await;
    assert!(!phone.state.approved);
    assert_eq!(phone.state.account_id, computer.state.account_id);

    // A pending device learns where to approve it, and no keys.
    assert_eq!(phone.state.devices.len(), 2);
    assert!(phone.state.devices.iter().all(|device| device.key.is_empty()));

    test.post(&format!("/v1/devices/{}/approve", phone.id), &computer.token, json!({}))
        .await
        .unwrap();
    let state = test.state(&phone.token, None).await.unwrap();
    assert!(state.approved && state.devices.iter().all(|device| device.key.len() == 64));
}

#[tokio::test]
async fn without_a_computer_every_device_is_approved() {
    let test = start(None).await;
    assert!(test.sign_in(EMAIL, false).await.state.approved);
    assert!(test.sign_in(EMAIL, false).await.state.approved);
    assert!(test.sign_in(EMAIL, true).await.state.approved);
    assert!(!test.sign_in(EMAIL, true).await.state.approved);
}

#[tokio::test]
async fn two_first_computers_at_the_same_time_give_one_approved_computer() {
    let test = start(None).await;
    let mut requests = Vec::new();
    for _ in 0..8 {
        // The race is in the database, so the code check is not a part of it.
        let request = test.request(EMAIL, "", true, &SecretKey::generate()).await;
        requests.push(request);
    }
    let tasks = requests.into_iter().map(|request| {
        let server = test.server.clone();
        tokio::spawn(async move {
            let token = random_id();
            server
                .db(move |db| db.sign_in(&request, &token, 1))
                .await
                .unwrap()
                .approved
        })
    });
    let mut approved = 0;
    for task in tasks.collect::<Vec<_>>() {
        approved += usize::from(task.await.unwrap());
    }
    assert_eq!(approved, 1);
}

#[tokio::test]
async fn one_code_works_once_even_at_the_same_time() {
    let test = Arc::new(start(None).await);
    let key = SecretKey::generate();
    let code = test.code(EMAIL, &public(&key));
    let mut tasks = Vec::new();
    for _ in 0..6 {
        let request = test.request(EMAIL, &code, true, &key).await;
        let test = test.clone();
        tasks.push(tokio::spawn(async move { test.send(&request).await.is_ok() }));
    }
    let mut count = 0;
    for task in tasks {
        count += usize::from(task.await.unwrap());
    }
    assert_eq!(count, 1);
}

#[tokio::test]
async fn a_device_must_own_its_key() {
    let test = start(None).await;
    let (key, other) = (SecretKey::generate(), SecretKey::generate());
    let code = test.code(EMAIL, &public(&key));

    let good = test.request(EMAIL, &code, true, &key).await;
    let stolen = SignInRequest {
        key: other.public().to_string(),
        ..good.clone()
    };
    assert_eq!(code_error(test.send(&stolen).await), "badDevice");
    // The first try used the challenge.
    assert_eq!(code_error(test.send(&good).await), "badDevice");

    let mut invented = test.request(EMAIL, &code, true, &key).await;
    invented.challenge = random_id();
    invented.signature = key.sign(&proof(&invented.challenge, EMAIL)).to_string();
    assert_eq!(code_error(test.send(&invented).await), "badDevice");

    // None of these used the code.
    let good = test.request(EMAIL, &code, true, &key).await;
    assert!(test.send(&good).await.is_ok());
}

#[tokio::test]
async fn a_repeated_sign_in_with_the_same_key_stays_one_device() {
    let test = start(None).await;
    let key = SecretKey::generate();
    let code = test.code(EMAIL, &public(&key));
    let first = test.send(&test.request(EMAIL, &code, true, &key).await).await.unwrap();
    let code = test.code(EMAIL, &public(&key));
    let second = test.send(&test.request(EMAIL, &code, true, &key).await).await.unwrap();
    assert_eq!((first.id, true), (second.id.clone(), second.state.approved));
    assert_eq!(second.state.devices.len(), 1);
    assert_eq!(code_error(test.state(&first.token, None).await), "signedOut");

    // Another account cannot take the key.
    let code = test.code("other@example.com", &public(&key));
    let request = test.request("other@example.com", &code, true, &key).await;
    assert_eq!(code_error(test.send(&request).await), "badDevice");
}

#[tokio::test]
async fn the_address_can_have_spaces_and_capitals() {
    let test = start(None).await;
    let first = test.sign_in(EMAIL, true).await;
    let key = SecretKey::generate();
    let code = test.code(EMAIL, &public(&key));
    let request = test.request(" Reader@Example.com ", &code, true, &key).await;
    assert_eq!(
        test.send(&request).await.unwrap().state.account_id,
        first.state.account_id
    );
    for wrong in ["", "a", "a@", "a@b\r\nBcc: c@d.com", "读者@example.com"] {
        let body = json!({ "email": wrong, "key": public(&key) });
        assert_eq!(code_error(test.post("/v1/code", "", body).await), "badEmail", "{wrong}");
    }
    let result = test.post("/v1/code", "", json!({ "email": EMAIL, "key": "x" })).await;
    assert_eq!(code_error(result), "badDevice");
}

#[tokio::test]
async fn only_an_approved_computer_approves() {
    let test = start(None).await;
    let phone = test.sign_in(EMAIL, false).await;
    let computer = test.sign_in(EMAIL, true).await;
    let pending = test.sign_in(EMAIL, true).await;
    let path = format!("/v1/devices/{}/approve", pending.id);
    assert_eq!(
        code_error(test.post(&path, &phone.token, json!({})).await),
        "notApproved"
    );
    assert_eq!(
        code_error(test.post(&path, &pending.token, json!({})).await),
        "notApproved"
    );
    assert_eq!(code_error(test.post(&path, "wrong", json!({})).await), "signedOut");

    let stranger = test.sign_in("other@example.com", true).await;
    assert_eq!(
        code_error(test.post(&path, &stranger.token, json!({})).await),
        "notFound"
    );
    assert!(test.post(&path, &computer.token, json!({})).await.is_ok());
}

#[tokio::test]
async fn a_removed_device_loses_its_session_at_once() {
    let test = start(None).await;
    let computer = test.sign_in(EMAIL, true).await;
    let phone = test.sign_in(EMAIL, false).await;
    let path = |id: &str| format!("/v1/devices/{id}/remove");
    assert_eq!(
        code_error(test.post(&path(&computer.id), &phone.token, json!({})).await),
        "notApproved"
    );

    let stranger = test.sign_in("other@example.com", true).await;
    assert_eq!(
        code_error(test.post(&path(&phone.id), &stranger.token, json!({})).await),
        "notFound"
    );

    // The phone waits for a change, and the removal ends the wait.
    let version = test.state(&phone.token, None).await.unwrap().version;
    let wait = test.state(&phone.token, Some(version));
    let remove = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        test.post(&path(&phone.id), &computer.token, json!({})).await.unwrap();
    };
    let (waited, ()) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(wait, remove) })
        .await
        .expect("the wait ends");
    assert_eq!(code_error(waited), "signedOut");
}

#[tokio::test]
async fn a_signed_out_computer_does_not_block_the_next_device() {
    let test = start(None).await;
    let computer = test.sign_in(EMAIL, true).await;
    test.post("/v1/sign-out", &computer.token, json!({})).await.unwrap();
    assert_eq!(code_error(test.state(&computer.token, None).await), "signedOut");
    assert!(test.sign_in(EMAIL, true).await.state.approved);
}

#[tokio::test]
async fn deletion_needs_its_own_code_and_removes_everything() {
    let test = start(None).await;
    let computer = test.sign_in(EMAIL, true).await;
    let phone = test.sign_in(EMAIL, false).await;
    let other = test.sign_in("other@example.com", true).await;

    let sign_in_code = test.code(EMAIL, &public(&SecretKey::generate()));
    let result = test
        .post("/v1/account/delete", &computer.token, json!({ "code": sign_in_code }))
        .await;
    assert_eq!(code_error(result), "codeExpired");
    let code = test.code(EMAIL, &computer.id);
    let result = test
        .post("/v1/account/delete", &other.token, json!({ "code": code }))
        .await;
    assert_eq!(code_error(result), "codeExpired");

    test.post("/v1/account/delete", &computer.token, json!({ "code": code }))
        .await
        .unwrap();
    // Only the device that asked for the deletion learns about it. The others can also be removed devices.
    for (token, error) in [(&computer.token, "accountDeleted"), (&phone.token, "signedOut")] {
        assert_eq!(code_error(test.state(token, None).await), error);
    }
    assert!(test.state(&other.token, None).await.is_ok());

    for entry in std::fs::read_dir(test._data.path()).unwrap() {
        let bytes = std::fs::read(entry.unwrap().path()).unwrap();
        assert!(!bytes.windows(EMAIL.len()).any(|part| part == EMAIL.as_bytes()));
    }
    let again = test.sign_in(EMAIL, true).await;
    assert!(again.state.approved && again.state.account_id != computer.state.account_id);
}

#[tokio::test]
async fn one_network_gets_a_limited_number_of_codes() {
    let test = start(None).await;
    let send = |number: usize, from: &'static str| {
        // Each request comes from another device.
        let key = public(&SecretKey::generate());
        let body = json!({ "email": format!("u{number}@example.com"), "key": key });
        let request = test
            .http
            .post(format!("{}/v1/code", test.url))
            .header("x-forwarded-for", from);
        async move { read(request.json(&body).send().await.unwrap()).await }
    };
    for number in 0..30 {
        // The client can invent the first entry. The proxy writes the last one.
        send(number, if number % 2 == 0 { "1.1.1.1, 5.5.5.5" } else { "5.5.5.5" })
            .await
            .unwrap();
    }
    assert_eq!(code_error(send(30, "2.2.2.2, 5.5.5.5").await), "tooMany");
    assert!(send(31, "6.6.6.6").await.is_ok());
    // One address again within 60 seconds.
    assert_eq!(code_error(send(31, "7.7.7.7").await), "notYet");
}

#[tokio::test]
async fn an_account_has_a_limited_number_of_devices() {
    let test = start(None).await;
    let first = test.sign_in(EMAIL, true).await;
    for _ in 0..19 {
        test.sign_in(EMAIL, false).await;
    }
    let key = SecretKey::generate();
    let code = test.code(EMAIL, &public(&key));
    let request = test.request(EMAIL, &code, false, &key).await;
    assert_eq!(code_error(test.send(&request).await), "tooManyDevices");
    assert_eq!(test.state(&first.token, None).await.unwrap().devices.len(), 20);
}

#[tokio::test]
async fn a_trial_answer_arrives_in_pieces_and_uses_one_question() {
    let (upstream, _) = model(Kind::OpenAi, GOOD).await;
    let test = start(Some(upstream)).await;
    let device = test.sign_in(EMAIL, true).await;
    assert_eq!(device.state.trial_left, 20);
    let lines = test.ask(&device.token).await.unwrap();
    let text = |text: &str| TrialLine::Text { text: text.into() };
    let done = TrialLine::Done {
        name: "Test model".into(),
        trial_left: 19,
    };
    assert_eq!(lines, [text("慢慢"), text("走"), done]);
    assert_eq!(test.state(&device.token, None).await.unwrap().trial_left, 19);
}

#[tokio::test]
async fn reads_the_messages_format() {
    let (upstream, _) = model(
        Kind::Anthropic,
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{}}\n\n\
         event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"好\"}}\n\n\
         event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    )
    .await;
    let test = start(Some(upstream)).await;
    let device = test.sign_in(EMAIL, true).await;
    let lines = test.ask(&device.token).await.unwrap();
    assert!(matches!(&lines[..], [TrialLine::Text { text }, TrialLine::Done { .. }] if text == "好"));
}

#[tokio::test]
async fn a_failed_answer_gives_the_question_back() {
    for body in [
        BROKEN,
        "",
        "data: [DONE]\n\n",
        "data: {\"error\":{\"message\":\"x\"}}\n\n",
        "data: wrong\n\n",
    ] {
        let (upstream, count) = model(Kind::OpenAi, body).await;
        let test = start(Some(upstream)).await;
        let device = test.sign_in(EMAIL, true).await;
        let lines = test.ask(&device.token).await.unwrap();
        let failed = TrialLine::Failed {
            code: "trialFailed".into(),
            trial_left: 20,
        };
        assert_eq!(lines.last(), Some(&failed), "{body}");
        assert_eq!(test.state(&device.token, None).await.unwrap().trial_left, 20);
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn questions_at_the_same_time_do_not_exceed_the_quota() {
    let (upstream, count) = model(Kind::OpenAi, GOOD).await;
    let test = Arc::new(start(Some(upstream)).await);
    let device = test.sign_in(EMAIL, true).await;
    let token = device.token.clone();
    test.server
        .db(move |db| {
            for _ in 0..17 {
                db.take_question(&token)?;
            }
            Ok(())
        })
        .await
        .unwrap();
    let tasks: Vec<_> = (0..8)
        .map(|_| {
            let (test, token) = (test.clone(), device.token.clone());
            tokio::spawn(async move { test.ask(&token).await.is_ok() })
        })
        .collect();
    let mut answered = 0;
    for task in tasks {
        answered += usize::from(task.await.unwrap());
    }
    assert_eq!((answered, count.load(Ordering::SeqCst)), (3, 3));
    assert_eq!(code_error(test.ask(&device.token).await), "noTrial");
}

#[tokio::test]
async fn a_pending_device_and_a_long_question_get_no_answer() {
    let (upstream, count) = model(Kind::OpenAi, GOOD).await;
    let test = start(Some(upstream)).await;
    let computer = test.sign_in(EMAIL, true).await;
    let pending = test.sign_in(EMAIL, false).await;
    assert_eq!(code_error(test.ask(&pending.token).await), "notApproved");
    for size in [MAX_PROMPT_BYTES + 1, 4 * MAX_PROMPT_BYTES] {
        let body = json!({ "system": "", "user": "a".repeat(size) });
        assert_eq!(
            code_error(test.post("/v1/trial", &computer.token, body).await),
            "tooLarge"
        );
    }
    assert_eq!(count.load(Ordering::SeqCst), 0);
    assert_eq!(test.state(&computer.token, None).await.unwrap().trial_left, 20);
}

#[tokio::test]
async fn a_stopped_answer_counts_and_stops_the_model_service() {
    // This model service sends one piece and then waits.
    let (gone, mut is_gone) = mpsc::channel::<()>(1);
    let url = listen(Router::new().fallback(move || {
        let gone = gone.clone();
        async move {
            let (sender, receiver) = mpsc::channel(4);
            sender.send(Ok::<_, Infallible>(BROKEN.to_string())).await.unwrap();
            tokio::spawn(async move {
                sender.closed().await;
                gone.send(()).await.unwrap();
            });
            Body::from_stream(ReceiverStream::new(receiver))
        }
    }))
    .await;
    let test = start(Some(Upstream {
        kind: Kind::OpenAi,
        url,
        key: "k".into(),
        model: "m".into(),
        name: "n".into(),
    }))
    .await;
    let device = test.sign_in(EMAIL, true).await;
    let request = test
        .http
        .post(format!("{}/v1/trial", test.url))
        .bearer_auth(&device.token);
    let mut response = request
        .json(&json!({ "system": "s", "user": "u" }))
        .send()
        .await
        .unwrap();
    assert!(response.chunk().await.unwrap().is_some());
    drop(response);
    tokio::time::timeout(Duration::from_secs(5), is_gone.recv())
        .await
        .expect("the connection to the model service closes");
    assert_eq!(test.state(&device.token, None).await.unwrap().trial_left, 19);
}

#[tokio::test]
async fn without_a_model_service_there_is_no_trial() {
    let test = start(None).await;
    let device = test.sign_in(EMAIL, true).await;
    assert_eq!(device.state.trial_left, 0);
    assert_eq!(code_error(test.ask(&device.token).await), "noTrial");
}

#[tokio::test]
async fn a_stranger_cannot_use_up_the_code_of_the_owner() {
    let test = start(None).await;
    let (owner, stranger) = (SecretKey::generate(), SecretKey::generate());
    let code = test.code(EMAIL, &public(&owner));
    let strange = test.code(EMAIL, &public(&stranger));
    let wrong = if strange == "000000" { "000001" } else { "000000" };
    for _ in 0..6 {
        let request = test.request(EMAIL, wrong, true, &stranger).await;
        assert!(test.send(&request).await.is_err());
    }
    // The code of the owner does not work for the stranger either.
    let request = test.request(EMAIL, &code, true, &stranger).await;
    assert_eq!(code_error(test.send(&request).await), "codeExpired");
    let request = test.request(EMAIL, &code, true, &owner).await;
    assert!(test.send(&request).await.is_ok());
}

/// The waiting device can belong to an attacker who saw one old mail. The end of the last computer must not let it in.
/// A new sign-in needs a new code, which shows that the user has the mailbox now.
#[tokio::test]
async fn a_waiting_device_needs_a_new_code_when_the_last_computer_leaves() {
    let test = start(None).await;
    let computer = test.sign_in(EMAIL, true).await;
    let waiting = test.sign_in(EMAIL, true).await;
    test.post("/v1/sign-out", &computer.token, json!({})).await.unwrap();
    let state = test.state(&waiting.token, None).await.unwrap();
    assert!(!state.approved);
    // The device learns that no computer can approve it.
    assert!(state.devices.iter().all(|device| device.id == waiting.id));
    test.post("/v1/sign-out", &waiting.token, json!({})).await.unwrap();
    assert!(test.sign_in(EMAIL, true).await.state.approved);
}
