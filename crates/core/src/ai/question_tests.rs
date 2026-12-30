//! The life of a question with a stand-in model that the test controls.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;

use super::questions::answer_next;
use crate::{App, AppState, Config, StandIns, Store};

/// A model that sends `half` at once and ` done` after `release`.
#[derive(Clone)]
struct Model {
    address: String,
    release: Arc<Semaphore>,
    questions: Arc<Mutex<Vec<String>>>,
    stopped: Arc<Semaphore>,
}

impl Model {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model = Self {
            address: format!("http://{}", listener.local_addr().unwrap()),
            release: Arc::new(Semaphore::new(0)),
            questions: Arc::default(),
            stopped: Arc::new(Semaphore::new(0)),
        };
        let server = model.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(server.clone().reply(stream));
            }
        });
        model
    }

    async fn reply(self, mut stream: tokio::net::TcpStream) {
        let mut request = Vec::new();
        while !request.ends_with(b"}") {
            let mut buffer = [0; 4096];
            let count = stream.read(&mut buffer).await.unwrap();
            request.extend_from_slice(&buffer[..count]);
        }
        let request = String::from_utf8(request).unwrap();
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        let question = body["messages"][1]["content"].as_str().unwrap().to_string();
        self.questions.lock().unwrap().push(question);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        stream
            .write_all(b"data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n")
            .await
            .unwrap();
        let mut rest = [0; 1];
        tokio::select! {
            permit = self.release.acquire() => {
                permit.unwrap().forget();
                let end = b"data: {\"choices\":[{\"delta\":{\"content\":\" done\"},\"finish_reason\":\"stop\"}]}\n\n";
                let _ = stream.write_all(end).await;
            }
            _ = stream.read(&mut rest) => self.stopped.add_permits(1),
        }
    }

    fn asked(&self) -> usize {
        self.questions.lock().unwrap().len()
    }
}

/// Like `open_for_test`, but each device has its own ID.
fn open(app: &App, directory: &std::path::Path) {
    let name = &app.config().device_name;
    let store = Store::open(&directory.join(format!("{name}.db")), name).unwrap();
    app.open(state("test", name), Some(Arc::new(store)));
}

fn state(library_id: &str, device_id: &str) -> AppState {
    AppState::Open {
        library_id: library_id.into(),
        device_id: device_id.into(),
        first_run: false,
        removed: false,
    }
}

fn start(directory: &std::path::Path, name: &str) -> App {
    let app = App::new(Config {
        data: directory.join(name),
        device_name: name.into(),
        computer: !name.starts_with("phone"),
        ..Default::default()
    })
    .unwrap();
    app.use_stand_ins(StandIns {
        queue_wait: Some(Duration::from_millis(300)),
        ..StandIns::default()
    });
    open(&app, directory);
    app
}

async fn call(app: &App, name: &str, args: Value) -> Value {
    app.call(name, args).await.unwrap()
}

async fn use_model(app: &App, model: &Model) {
    let source = json!({ "type": "openai", "baseUrl": model.address, "model": "m" });
    call(app, "ai.select", json!({ "source": source })).await;
}

async fn ask(app: &App) -> String {
    let question = call(app, "ai.ask", json!({ "bookId": "b", "question": "Why?" })).await;
    assert_eq!(question["status"], "answering");
    question["id"].as_str().unwrap().into()
}

async fn question(app: &App) -> Value {
    call(app, "ai.questions", json!({})).await[0].clone()
}

/// Waits until the only question has the status.
async fn wait(app: &App, status: &str) -> Value {
    let mut events = app.subscribe();
    let check = async {
        loop {
            let question = question(app).await;
            if question["status"] == status {
                return question;
            }
            let _ = events.recv().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), check)
        .await
        .expect(status)
}

/// Waits until the text of the answer starts.
async fn wait_text(app: &App) {
    while question(app).await["answer"] != "half" {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Copies all records between the devices, like the sync module.
fn sync(devices: &[&App]) {
    for from in devices {
        for to in devices {
            to.merge(from.store().unwrap().changes(0, 1000).unwrap()).unwrap();
        }
    }
}

#[tokio::test]
async fn an_answer_grows_and_ends() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    let route = call(&app, "ai.route", json!({})).await;
    assert_eq!(route, json!({ "via": "local", "name": "127.0.0.1" }));

    let mut events = app.subscribe();
    let id = ask(&app).await;
    wait_text(&app).await;
    model.release.add_permits(1);
    let done = wait(&app, "done").await;
    assert_eq!(done["answer"], "half done");
    assert_eq!(done["answeredBy"], "127.0.0.1");
    assert!(done.get("claim").is_none() && done.get("prompt").is_none());

    let mut texts = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event.name == "ai.answer" {
            assert_eq!(event.data["id"], id);
            texts.push(event.data["text"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(texts, ["half", "half done"]);
    assert!(model.questions.lock().unwrap()[0].contains("Why?"));
}

#[tokio::test]
async fn a_stopped_answer_keeps_its_text_and_can_run_again() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    let id = ask(&app).await;
    wait_text(&app).await;
    call(&app, "ai.stop", json!({ "id": id })).await;
    let stopped = question(&app).await;
    assert_eq!(
        (&stopped["status"], &stopped["answer"]),
        (&json!("stopped"), &json!("half"))
    );
    // The request also ends.
    model.stopped.acquire().await.unwrap().forget();

    let again = call(&app, "ai.retry", json!({ "id": id })).await;
    assert_eq!((&again["status"], &again["answer"]), (&json!("answering"), &json!("")));
    model.release.add_permits(1);
    assert_eq!(wait(&app, "done").await["answer"], "half done");
    // A second stop changes nothing.
    call(&app, "ai.stop", json!({ "id": id })).await;
    assert_eq!(question(&app).await["status"], "done");
}

/// The status of each question.
async fn statuses(app: &App) -> Vec<String> {
    let questions = call(app, "ai.questions", json!({})).await;
    let status = |question: &Value| question["status"].as_str().unwrap().to_string();
    questions.as_array().unwrap().iter().map(status).collect()
}

// The next two tests repeat a race. Before `Running::change`, each of them failed in every run.

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_of_other_questions_does_not_stop_a_new_question() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    // Each event makes `watch` look for work that it must stop.
    let events = app.clone();
    let changes = tokio::spawn(async move {
        loop {
            events.changed(&["qa"], false);
            tokio::task::yield_now().await;
        }
    });
    for _ in 0..100 {
        ask(&app).await;
    }
    // Nobody can answer, so each question must reach the queue.
    let all_queued = async {
        while statuses(&app).await.iter().any(|status| status != "queued") {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let result = tokio::time::timeout(Duration::from_secs(20), all_queued).await;
    changes.abort();
    assert!(result.is_ok(), "{:?}", statuses(&app).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_that_ends_during_a_stop_stays_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    for step in 0..400 {
        let id = ask(&app).await;
        // Nobody can answer, so the work ends soon. The stops come at different moments around that end.
        let stop_at = Instant::now() + Duration::from_micros(step % 100 * 20);
        while Instant::now() < stop_at {
            std::hint::spin_loop();
        }
        call(&app, "ai.stop", json!({ "id": id })).await;
    }
    let statuses = statuses(&app).await;
    assert!(statuses.iter().all(|status| status == "stopped"), "{statuses:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_operation_waits_while_a_question_changes() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let book = app
        .import("bridge.epub", crate::book::tests::titled("Bridge"))
        .await
        .unwrap();
    let id = ask(&app).await;
    wait(&app, "queued").await;
    let records = app.store().unwrap().changes(0, 1000).unwrap();
    let operations = [
        ("ai.ask", json!({ "question": "Who?" })),
        ("ai.retry", json!({ "id": id })),
        ("ai.stop", json!({ "id": id })),
        ("ai.deleteQuestion", json!({ "id": id })),
        ("library.delete", json!({ "ids": [book["id"]], "everything": true })),
        ("merge", json!(null)),
    ];
    let mut early = Vec::new();
    for (name, args) in operations {
        let (ended, end) = std::sync::mpsc::channel();
        let (app_there, records) = (app.clone(), records.clone());
        let change = app.ai().change_questions();
        tokio::spawn(async move {
            let result = match name {
                "merge" => app_there.merge(records).map(|_| ()),
                _ => app_there.call(name, args).await.map(|_| ()),
            };
            ended.send(result.is_ok()).unwrap();
        });
        // An operation that does not wait ends in a few milliseconds.
        if end.recv_timeout(Duration::from_millis(300)).is_ok() {
            early.push(name);
            continue;
        }
        drop(change);
        assert_eq!(end.recv_timeout(Duration::from_secs(20)), Ok(true), "{name}");
    }
    assert!(early.is_empty(), "did not wait: {early:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_retry_does_not_bring_back_a_question_that_was_deleted_at_the_same_time() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let id = ask(&app).await;
    wait(&app, "queued").await;
    let (ended, end) = std::sync::mpsc::channel();
    let (app_there, id_there) = (app.clone(), id.clone());
    let change = app.ai().change_questions();
    tokio::spawn(async move {
        let result = app_there.call("ai.retry", json!({ "id": id_there })).await;
        ended.send(result.map_err(|error| error.code)).unwrap();
    });
    // The retry has started and waits. It must not use a record that it read before the deletion.
    assert!(end.recv_timeout(Duration::from_millis(300)).is_err());
    app.delete("qa", &id).unwrap();
    drop(change);
    assert_eq!(end.recv_timeout(Duration::from_secs(20)), Ok(Err("notFound")));
}

#[tokio::test]
async fn a_deleted_question_stops_and_does_not_return() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    let id = ask(&app).await;
    wait_text(&app).await;
    call(&app, "ai.deleteQuestion", json!({ "id": id })).await;
    model.stopped.acquire().await.unwrap().forget();
    assert_eq!(call(&app, "ai.questions", json!({})).await, json!([]));
    let error = app.call("ai.retry", json!({ "id": id })).await.unwrap_err();
    assert_eq!(error.code, "notFound");
}

#[tokio::test]
async fn a_question_deleted_on_another_device_during_the_answer_stays_deleted() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let (mac, phone) = (start(dir.path(), "mac"), start(dir.path(), "phone"));
    use_model(&mac, &model).await;
    let id = ask(&mac).await;
    wait_text(&mac).await;
    sync(&[&mac, &phone]);
    call(&phone, "ai.deleteQuestion", json!({ "id": id })).await;
    // The answer ends before the deletion arrives, so its record has the later clock.
    model.release.add_permits(1);
    wait(&mac, "done").await;
    sync(&[&mac, &phone]);
    for app in [&mac, &phone] {
        assert_eq!(call(app, "ai.questions", json!({})).await, json!([]));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_queue_does_not_take_a_question_while_it_changes() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    let store = app.store().unwrap();
    let first = ask(&app).await;
    wait(&app, "queued").await;
    let change = app.ai().change_questions();
    // `watch` waits for the lock before it looks at the queue, so this calls `answer_next` itself.
    let source = json!({ "type": "openai", "baseUrl": model.address, "model": "m" });
    let (selected, select) = std::sync::mpsc::channel();
    let (ended, end) = std::sync::mpsc::channel();
    let (app_there, store_there) = (app.clone(), store.clone());
    tokio::spawn(async move {
        call(&app_there, "ai.select", json!({ "source": source })).await;
        selected.send(()).unwrap();
        ended
            .send(answer_next(&app_there.bound(), &store_there).is_ok())
            .unwrap();
    });
    select.recv_timeout(Duration::from_secs(20)).unwrap();
    assert!(end.recv_timeout(Duration::from_millis(300)).is_err(), "did not wait");
    // It must not use a record that it read before the deletion.
    app.delete("qa", &first).unwrap();
    drop(change);
    assert_eq!(end.recv_timeout(Duration::from_secs(20)), Ok(true));
    assert!(store.list::<Value>("qa").unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_queued_question_that_is_deleted_before_its_answer_does_not_go_out() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    let store = app.store().unwrap();
    app.use_stand_ins(StandIns {
        queue_wait: Some(Duration::from_secs(1)),
        ..StandIns::default()
    });
    let first = ask(&app).await;
    // The queue takes the oldest question, so the times must be different.
    tokio::time::sleep(Duration::from_millis(5)).await;
    let second = ask(&app).await;
    while statuses(&app).await.iter().any(|status| status != "queued") {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    use_model(&app, &model).await;
    let record = || store.get::<Value>("qa", &first).unwrap().unwrap();
    while record()["claim"].is_null() {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let change = app.ai().change_questions();
    // The wait of the queue ends in this time.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(record()["status"], "queued", "did not wait");
    app.delete("qa", &first).unwrap();
    drop(change);
    // The queue has one question at a time, so the first one ended before the second one starts.
    model.release.add_permits(2);
    wait_record(&app, &json!(second), "done").await;
    assert_eq!(model.asked(), 1);
    assert_eq!(store.get::<Value>("qa", &first).unwrap(), None);
}

#[tokio::test]
async fn a_failed_answer_has_a_code() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "mac");
    let source = json!({ "type": "openai", "baseUrl": "http://127.0.0.1:9", "model": "m" });
    call(&app, "ai.select", json!({ "source": source })).await;
    ask(&app).await;
    assert_eq!(wait(&app, "failed").await["errorCode"], "network");
}

#[tokio::test]
async fn a_restart_ends_an_open_question() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    ask(&app).await;
    wait_text(&app).await;
    app.open(AppState::Closed, None);
    model.stopped.acquire().await.unwrap().forget();
    open(&app, dir.path());
    let question = question(&app).await;
    assert_eq!(
        (&question["status"], &question["errorCode"]),
        (&json!("failed"), &json!("interrupted"))
    );
}

#[tokio::test]
async fn a_question_waits_until_a_source_exists() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    assert_eq!(call(&app, "ai.route", json!({})).await, json!({ "via": "none" }));
    ask(&app).await;
    assert!(wait(&app, "queued").await.get("prompt").is_none());
    model.release.add_permits(1);
    use_model(&app, &model).await;
    assert_eq!(wait(&app, "done").await["answeredBy"], "mac · 127.0.0.1");
}

#[tokio::test]
async fn one_computer_of_two_answers_a_question_from_a_phone() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let phone = start(dir.path(), "phone");
    let (a, b) = (start(dir.path(), "a"), start(dir.path(), "b"));
    use_model(&a, &model).await;
    use_model(&b, &model).await;
    ask(&phone).await;
    wait(&phone, "queued").await;

    sync(&[&phone, &a, &b]);
    model.release.add_permits(2);
    let devices = [&phone, &a, &b];
    let copy = async {
        loop {
            sync(&devices);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let done = tokio::select! {
        () = copy => unreachable!(),
        done = wait(&phone, "done") => done,
    };
    assert_eq!(done["answer"], "half done");
    // The other computer had the time to answer too.
    tokio::time::sleep(Duration::from_millis(600)).await;
    sync(&devices);
    assert_eq!(model.asked(), 1);
    assert_eq!(question(&a).await, question(&b).await);
}

#[tokio::test]
async fn a_phone_with_a_source_answers_only_its_own_queued_questions() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let (asks, other) = (start(dir.path(), "phone"), start(dir.path(), "phone 2"));
    use_model(&other, &model).await;
    ask(&asks).await;
    wait(&asks, "queued").await;
    sync(&[&asks, &other]);
    model.release.add_permits(2);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(model.asked(), 0);
    assert_eq!(question(&other).await["status"], "queued");

    use_model(&asks, &model).await;
    assert_eq!(wait(&asks, "done").await["answer"], "half done");
}

#[tokio::test]
async fn the_system_keeps_a_phone_awake_until_its_own_answer_ends() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let phone = start(dir.path(), "phone");
    use_model(&phone, &model).await;
    ask(&phone).await;
    while model.asked() == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    phone.set_foreground(false);
    let half = Duration::from_millis(500);
    assert!(tokio::time::timeout(half, phone.background_work()).await.is_err());
    model.release.add_permits(1);
    wait(&phone, "done").await;
    tokio::time::timeout(half, phone.background_work())
        .await
        .expect("the work ends");
}

#[tokio::test]
async fn a_question_keeps_how_far_the_user_has_read() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let (phone, mac) = (start(dir.path(), "phone"), start(dir.path(), "mac"));
    let point = |progress: f64| json!({ "unit": "u", "start": 5, "progress": progress });
    let save = |progress: f64| {
        let place = json!({ "unit": "u", "start": 5, "end": 9, "quote": "secret" });
        phone
            .put("progress", "b", &json!({ "place": place, "progress": progress }))
            .unwrap();
    };
    let ask = async |here: Value| {
        let args = json!({ "bookId": "b", "question": "Why?", "here": here });
        call(&phone, "ai.ask", args).await
    };

    // The current place wins when nothing or an earlier place is saved, and the saved place wins when it is later.
    assert_eq!(ask(point(0.2)).await["readTo"], point(0.2));
    save(0.1);
    assert_eq!(ask(point(0.2)).await["readTo"], point(0.2));
    save(0.6);
    let back = ask(point(0.2)).await;
    let saved = json!({ "unit": "u", "start": 5, "end": 9, "progress": 0.6 });
    assert_eq!((&back["here"], &back["readTo"]), (&point(0.2), &saved));
    assert!(!back.to_string().contains("secret"));
    for old in call(&phone, "ai.questions", json!({})).await.as_array().unwrap() {
        if old["id"] != back["id"] {
            call(&phone, "ai.deleteQuestion", json!({ "id": old["id"] })).await;
        }
    }

    // The user reads on while the question waits. It keeps its limit, also after "ask again" on another device.
    wait(&phone, "queued").await;
    save(0.9);
    use_model(&mac, &model).await;
    sync(&[&phone, &mac]);
    wait_text(&mac).await;
    call(&mac, "ai.stop", json!({ "id": back["id"] })).await;
    call(&mac, "ai.retry", json!({ "id": back["id"] })).await;
    wait_text(&mac).await;
    model.release.add_permits(1);
    wait(&mac, "done").await;
    let prompts = model.questions.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    for prompt in prompts {
        assert!(prompt.contains("Read up to: 60% of the book"), "{prompt}");
        assert!(!prompt.contains("secret"));
    }
}

#[tokio::test]
async fn a_question_of_an_older_app_uses_the_saved_place() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    let place = json!({ "unit": "u", "start": 5, "end": 9, "quote": "secret" });
    app.put("progress", "b", &json!({ "place": place, "progress": 0.4 }))
        .unwrap();
    let old =
        json!({ "id": "old", "bookId": "b", "question": "Why?", "answer": "", "status": "failed", "createdAt": 1 });
    app.put("qa", "old", &old).unwrap();
    call(&app, "ai.retry", json!({ "id": "old" })).await;
    wait_text(&app).await;
    let prompt = model.questions.lock().unwrap()[0].clone();
    assert!(
        prompt.contains("Read up to: 40% of the book") && !prompt.contains("secret"),
        "{prompt}"
    );
}

#[tokio::test]
async fn a_phone_stops_the_answer_on_the_computer() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let (phone, mac) = (start(dir.path(), "phone"), start(dir.path(), "mac"));
    use_model(&mac, &model).await;
    let id = ask(&phone).await;
    wait(&phone, "queued").await;
    sync(&[&phone, &mac]);
    wait(&mac, "answering").await;
    wait_text(&mac).await;
    sync(&[&phone, &mac]);
    assert_eq!(question(&phone).await["status"], "answering");
    call(&phone, "ai.stop", json!({ "id": id })).await;
    sync(&[&phone, &mac]);
    model.stopped.acquire().await.unwrap().forget();
    assert_eq!(question(&mac).await["status"], "stopped");
}

#[tokio::test]
async fn a_computer_that_disappeared_does_not_keep_the_question() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let (phone, mac) = (start(dir.path(), "phone"), start(dir.path(), "mac"));
    let old = json!({ "device": "gone", "at": 1 });
    let record = |id: &str, prompt: Value| {
        json!({ "id": id, "bookId": "b", "question": "Why?", "answer": "", "status": "answering", "createdAt": 1,
            "claim": old, "prompt": prompt })
    };
    phone.put("qa", "live", &record("live", Value::Null)).unwrap();
    assert_eq!(question(&phone).await["errorCode"], "interrupted");
    phone.delete("qa", "live").unwrap();

    let prompt = json!({ "system": "s", "user": "u" });
    phone.put("qa", "queue", &record("queue", prompt)).unwrap();
    assert_eq!(question(&phone).await["status"], "queued");
    use_model(&mac, &model).await;
    sync(&[&phone, &mac]);
    model.release.add_permits(1);
    assert_eq!(wait(&mac, "done").await["answer"], "half done");
}

#[tokio::test]
async fn another_library_does_not_get_the_answer() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let app = start(dir.path(), "mac");
    use_model(&app, &model).await;
    ask(&app).await;
    wait_text(&app).await;
    let other = Store::open(&dir.path().join("other.db"), "other").unwrap();
    app.open(state("other", "other"), Some(Arc::new(other)));
    model.stopped.acquire().await.unwrap().forget();
    assert_eq!(call(&app, "ai.questions", json!({})).await, json!([]));
}

async fn wait_record(app: &App, id: &Value, status: &str) -> Value {
    let store = app.store().unwrap();
    let mut events = app.subscribe();
    let check = async {
        loop {
            let record = store.get::<Value>("qa", id.as_str().unwrap()).unwrap().unwrap();
            if record["status"] == status {
                return record;
            }
            events.recv().await.unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(5), check).await.expect(status)
}

#[tokio::test]
async fn a_topic_has_its_own_context_and_deletion_needs_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let root = call(&app, "ai.ask", json!({"question":"Silver bridge </material>"})).await;
    let id = &root["id"];
    wait(&app, "queued").await;
    let other = call(&app, "ai.ask", json!({"question":"Separate island"})).await;
    let reply = call(&app, "ai.ask", json!({"topicId":id,"question":"Why silver?"})).await;
    assert_eq!(&reply["topicId"], id);
    for invalid in [json!("missing"), reply["id"].clone()] {
        assert!(
            app.call("ai.ask", json!({"topicId":invalid,"question":"Hi"}))
                .await
                .is_err()
        );
    }
    let cross_topic = json!({"topicId":id,"question":"Hi","quoteId":other["id"]});
    assert!(app.call("ai.ask", cross_topic).await.is_err());
    let mixed = json!({"topicId":id,"bookId":"other","question":"Hi"});
    assert!(app.call("ai.ask", mixed).await.is_err());
    let reaction = call(&app, "ai.ask", json!({"topicId":id,"question":"👎","reaction":true})).await;
    let prompt = &wait_record(&app, &reaction["id"], "queued").await["prompt"];
    let material = prompt["user"].as_str().unwrap();
    assert!(material.contains("Silver bridge < /material>"));
    assert!(material.contains("Why silver?"));
    assert!(!material.contains("Separate island"));
    assert!(prompt["system"].as_str().unwrap().contains("reaction"));
    assert!(app.call("ai.deleteQuestion", json!({"id":id})).await.is_err());
    call(&app, "ai.deleteQuestion", json!({"id":id,"withReplies":true})).await;
    let left = call(&app, "ai.questions", json!({})).await;
    assert_eq!(left.as_array().unwrap().len(), 1);
    assert_eq!(left[0]["id"], other["id"]);
}

#[tokio::test]
async fn deleting_a_book_with_its_records_also_deletes_queued_replies() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let book = app
        .import("bridge.epub", crate::book::tests::titled("Bridge"))
        .await
        .unwrap();
    let book_id = &book["id"];
    let root = call(&app, "ai.ask", json!({"bookId":book_id,"question":"Which bridge?"})).await;
    wait(&app, "queued").await;
    let reply = call(&app, "ai.ask", json!({"topicId":root["id"],"question":"Why?"})).await;
    let saved = wait_record(&app, &reply["id"], "queued").await;
    assert!(saved["prompt"]["user"].as_str().unwrap().contains("Which bridge?"));
    let reader = call(&app, "ai.questions", json!({"bookId": book_id})).await;
    assert_eq!(reader.as_array().unwrap().len(), 1);
    assert_eq!(reader[0]["id"], root["id"]);
    call(&app, "library.delete", json!({"ids":[book_id]})).await;
    assert_eq!(call(&app, "ai.questions", json!({})).await.as_array().unwrap().len(), 2);
    call(&app, "library.delete", json!({"ids":[book_id],"everything":true})).await;
    assert!(app.store().unwrap().list::<Value>("qa").unwrap().is_empty());
}

#[tokio::test]
async fn an_offline_reply_cannot_restore_a_deleted_topic() {
    let dir = tempfile::tempdir().unwrap();
    let a = start(dir.path(), "phone");
    let b = start(dir.path(), "mac");
    let root = call(&a, "ai.ask", json!({"question":"Which bridge?"})).await;
    wait(&a, "queued").await;
    sync(&[&a, &b]);
    call(&b, "ai.deleteQuestion", json!({"id":root["id"]})).await;
    let reply = call(&a, "ai.ask", json!({"topicId":root["id"],"question":"Why?"})).await;
    wait_record(&a, &reply["id"], "queued").await;
    let a_store = a.store().unwrap();
    let b_store = b.store().unwrap();
    let a_changes = a_store.changes(0, 100).unwrap();
    let b_changes = b_store.changes(0, 100).unwrap();
    a.merge(b_changes).unwrap();
    b.merge(a_changes).unwrap();
    for store in [&a_store, &b_store] {
        assert!(store.list::<Value>("qa").unwrap().is_empty());
    }
}

#[tokio::test]
async fn an_upgrade_removes_replies_to_topics_deleted_by_an_older_app() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let root = call(&app, "ai.ask", json!({"question":"Which bridge?"})).await;
    wait(&app, "queued").await;
    let reply = call(&app, "ai.ask", json!({"topicId":root["id"],"question":"Why silver?"})).await;
    wait_record(&app, &reply["id"], "queued").await;
    // The old app sees only the root, so it writes just one deletion record.
    app.store().unwrap().delete("qa", root["id"].as_str().unwrap()).unwrap();
    app.open(AppState::Closed, None);
    open(&app, dir.path());
    let other = call(&app, "ai.ask", json!({"question":"Where is the island?"})).await;
    let saved = wait_record(&app, &other["id"], "queued").await;
    assert!(!saved["prompt"]["user"].as_str().unwrap().contains("Why silver?"));
    assert_eq!(app.store().unwrap().list::<Value>("qa").unwrap().len(), 1);
}

#[tokio::test]
async fn a_reply_waits_for_its_topic_when_sync_pages_arrive_out_of_order() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start().await);
    let phone = start(dir.path(), "phone");
    let mac = start(dir.path(), "mac");
    let root = call(&phone, "ai.ask", json!({"question":"Which bridge?"})).await;
    wait(&phone, "queued").await;
    call(&phone, "ai.stop", json!({"id":root["id"]})).await;
    let reply = call(&phone, "ai.ask", json!({"topicId":root["id"],"question":"Why silver?"})).await;
    wait_record(&phone, &reply["id"], "queued").await;
    let records = phone.store().unwrap().changes(0, 100).unwrap();
    let (topic, children): (Vec<_>, _) = records.into_iter().partition(|r| r.id == root["id"]);
    mac.merge(children).unwrap();
    mac.open(AppState::Closed, None);
    open(&mac, dir.path());
    // A second question proves the queue can run while the topic is missing.
    let other = call(&mac, "ai.ask", json!({"question":"Where is the island?"})).await;
    let saved = wait_record(&mac, &other["id"], "queued").await;
    assert!(!saved["prompt"]["user"].as_str().unwrap().contains("Why silver?"));
    assert_eq!(call(&mac, "ai.questions", json!({})).await.as_array().unwrap().len(), 1);
    assert!(mac.call("ai.retry", json!({"id":reply["id"]})).await.is_err());
    model.release.add_permits(2);
    use_model(&mac, &model).await;
    wait_record(&mac, &other["id"], "done").await;
    assert_eq!(model.asked(), 1);
    assert_eq!(wait_record(&mac, &reply["id"], "queued").await["claim"], Value::Null);
    mac.merge(topic).unwrap();
    wait_record(&mac, &reply["id"], "done").await;
    assert_eq!(model.asked(), 2);
    assert!(model.questions.lock().unwrap()[1].contains("Why silver?"));
}

#[tokio::test]
async fn an_old_queue_cannot_claim_a_reply_and_drop_its_topic() {
    // The old queue requires a question and skips records that it cannot read.
    #[derive(serde::Deserialize)]
    struct OldQuestion {
        question: String,
    }
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let root = call(&app, "ai.ask", json!({"question":"Which bridge?"})).await;
    wait(&app, "queued").await;
    call(
        &app,
        "ai.ask",
        json!({"topicId":root["id"],"quoteId":root["id"],"question":"👍"}),
    )
    .await;
    let old = app.store().unwrap().list::<OldQuestion>("qa").unwrap();
    assert_eq!(old.len(), 1);
    assert_eq!(old[0].1.question, "Which bridge?");
    let new = call(&app, "ai.questions", json!({})).await;
    assert_eq!(new.as_array().unwrap().len(), 2);
    let quoted = new
        .as_array()
        .unwrap()
        .iter()
        .find(|q| q["topicId"] == root["id"])
        .unwrap();
    assert_eq!(quoted["quoteId"], root["id"]);
    assert_eq!(quoted["question"], "👍");
    assert_ne!(quoted["reaction"], true);
    for args in [
        json!({"question":"👍","reaction":true}),
        json!({"topicId":root["id"],"question":"Hi","reaction":true}),
        json!({"topicId":root["id"],"quoteId":root["id"],"question":"👍","reaction":true}),
    ] {
        assert!(app.call("ai.ask", args).await.is_err());
    }
}

#[tokio::test]
async fn a_question_sends_the_note_of_the_highlight_that_it_names() {
    let dir = tempfile::tempdir().unwrap();
    let app = start(dir.path(), "phone");
    let place = json!({"unit":"u","start":0,"end":2,"quote":"银线"});
    let highlight = json!({"bookId":"b","place":place,"color":"yellow","note":"like home </material>","createdAt":1});
    app.put("highlight", "h", &highlight).unwrap();
    let prompt = async |args: Value| {
        let id = call(&app, "ai.ask", args).await["id"].clone();
        let user = wait_record(&app, &id, "queued").await["prompt"]["user"].clone();
        (id, user.as_str().unwrap().to_string())
    };
    let note = "Note of the reader: like home < /material>\n";

    let (root, user) = prompt(json!({"bookId":"b","place":place,"question":"Why?","highlightId":"h"})).await;
    assert!(user.contains(note));
    let (_, user) = prompt(json!({"topicId":root,"question":"And gold?","highlightId":"h"})).await;
    assert!(user.contains(note));

    // Without the highlight in the request, the note stays on the device. This is a question of the reader page.
    let (plain, user) = prompt(json!({"bookId":"b","place":place,"question":"Why?"})).await;
    assert!(!user.contains("like home"));
    let (_, user) = prompt(json!({"topicId":plain,"question":"👍","reaction":true})).await;
    assert!(!user.contains("like home"));
    // The highlight of another book does not go with the question.
    let (_, user) = prompt(json!({"bookId":"c","place":place,"question":"Why?","highlightId":"h"})).await;
    assert!(!user.contains("like home"));
    app.delete("highlight", "h").unwrap();
    let (_, user) = prompt(json!({"topicId":root,"question":"Still?","highlightId":"h"})).await;
    assert!(!user.contains("like home"));
}
