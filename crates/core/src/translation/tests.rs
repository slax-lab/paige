//! The life of a translation with a stand-in model.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;

use super::*;
use crate::book::tests::with_chapters;
use crate::{Config, StandIns};

type Answer = dyn Fn(&str, &str) -> std::result::Result<String, u16> + Send + Sync;

/// A model that answers one request for each permit.
#[derive(Clone)]
pub struct Model {
    address: String,
    pub permits: Arc<Semaphore>,
    pub requests: Arc<Mutex<Vec<(String, String)>>>,
    answer: Arc<Mutex<Arc<Answer>>>,
    pub stopped: Arc<Semaphore>,
}

/// Translates each paragraph into its number of words.
fn translated(user: &str) -> String {
    let mut answer = String::new();
    for part in user.split("@@SEG ").skip(1) {
        let (number, text) = part.split_once("@@").unwrap();
        answer += &format!("@@SEG {number}@@\n{}\n", "译".repeat(words(text)));
    }
    answer
}

fn words(text: &str) -> usize {
    text.split_whitespace().count()
}

impl Model {
    pub async fn start(
        answer: impl Fn(&str, &str) -> std::result::Result<String, u16> + Send + Sync + 'static,
    ) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model = Self {
            address: format!("http://{}", listener.local_addr().unwrap()),
            permits: Arc::new(Semaphore::new(1000)),
            requests: Arc::default(),
            answer: Arc::new(Mutex::new(Arc::new(answer))),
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

    async fn normal() -> Self {
        Self::start(|_, user| Ok(translated(user))).await
    }

    pub fn set(&self, answer: impl Fn(&str, &str) -> std::result::Result<String, u16> + Send + Sync + 'static) {
        *self.answer.lock().unwrap() = Arc::new(answer);
    }

    async fn reply(self, mut stream: tokio::net::TcpStream) {
        let mut request = Vec::new();
        let body: Value = loop {
            let mut buffer = [0; 4096];
            let count = stream.read(&mut buffer).await.unwrap();
            if count == 0 {
                return;
            }
            request.extend_from_slice(&buffer[..count]);
            let text = String::from_utf8_lossy(&request);
            if let Some((_, body)) = text.split_once("\r\n\r\n")
                && let Ok(body) = serde_json::from_str(body)
            {
                break body;
            }
        };
        let content = |index: usize| body["messages"][index]["content"].as_str().unwrap().to_string();
        let (system, user) = (content(0), content(1));
        self.requests.lock().unwrap().push((system.clone(), user.clone()));
        let mut rest = [0; 1];
        tokio::select! {
            permit = self.permits.acquire() => permit.unwrap().forget(),
            _ = stream.read(&mut rest) => return self.stopped.add_permits(1),
        }
        let answer = self.answer.lock().unwrap().clone();
        let reply = match answer(&system, &user) {
            Ok(text) => {
                let event = json!({ "choices": [{ "delta": { "content": text }, "finish_reason": "stop" }] });
                format!("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\ndata: {event}\n\n")
            }
            Err(status) => format!("HTTP/1.1 {status} No\r\nconnection: close\r\ncontent-length: 2\r\n\r\n{{}}"),
        };
        let _ = stream.write_all(reply.as_bytes()).await;
    }

    pub fn asked(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    /// The numbers in the first word of the requests, such as `c1p0`.
    fn order(&self) -> Vec<String> {
        let requests = self.requests.lock().unwrap();
        let first = |user: &str| {
            user.split_once("@@SEG 1@@\n")
                .unwrap()
                .1
                .split(' ')
                .next()
                .unwrap()
                .to_string()
        };
        requests.iter().map(|(_, user)| first(user)).collect()
    }
}

/// Opens a device. Each device has its own directory and ID.
pub fn device(directory: &Path, name: &str) -> App {
    let app = App::new(Config {
        data: directory.join(name),
        server: "http://127.0.0.1:9".into(),
        device_name: name.into(),
        computer: name != "phone",
        ..Default::default()
    })
    .unwrap();
    app.use_stand_ins(StandIns {
        queue_wait: Some(Duration::from_millis(200)),
        packs: Some(Default::default()),
        ..StandIns::default()
    });
    let store = Store::open(&directory.join(format!("{name}.db")), name).unwrap();
    let state = AccountState::SignedIn {
        account_id: "test".into(),
        email: "test@example.com".into(),
        device_id: name.into(),
        approved: true,
        trial_left: 0,
        first_run: false,
        offline: false,
    };
    app.open(state, Some(Arc::new(store)));
    app
}

pub async fn call(app: &App, name: &str, args: Value) -> Value {
    app.call(name, args).await.unwrap()
}

pub async fn use_model(app: &App, model: &Model) {
    let source = json!({ "type": "openai", "baseUrl": model.address, "model": "m" });
    call(app, "ai.select", json!({ "source": source })).await;
}

/// Chapters with two parts. The first word tells the chapter and the paragraph.
fn long_book(chapters: usize) -> Vec<u8> {
    let paragraph = |chapter: usize, index: usize| format!("<p>c{chapter}p{index} {}</p>", "word ".repeat(599));
    let body = |chapter: usize| paragraph(chapter, 0) + &paragraph(chapter, 1);
    with_chapters(&(0..chapters).map(body).collect::<Vec<_>>())
}

pub async fn import(app: &App, bytes: &[u8]) -> String {
    let book = app.import("a.epub", bytes.to_vec()).await.unwrap();
    book["id"].as_str().unwrap().into()
}

async fn begin(app: &App, book: &str, unit: &str) {
    let here = json!({ "unit": unit, "start": 0 });
    call(app, "translation.start", json!({ "bookId": book, "here": here })).await;
}

async fn state(app: &App, book: &str) -> Value {
    call(app, "translation.state", json!({ "bookId": book })).await
}

async fn wait(app: &App, book: &str, status: &str) -> Value {
    let check = async {
        loop {
            let state = state(app, book).await;
            if state["status"] == status {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), check)
        .await
        .expect(status)
}

pub async fn until(what: &str, test: impl Fn() -> bool) {
    let check = async {
        while !test() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), check).await.expect(what);
}

async fn unit(app: &App, book: &str, unit: &str) -> Vec<Item> {
    let items = call(app, "translation.unit", json!({ "bookId": book, "unit": unit })).await;
    serde_json::from_value(items).unwrap()
}

pub fn sync(devices: &[&App]) {
    for from in devices {
        for to in devices {
            to.merge(from.store().unwrap().changes(0, 1000).unwrap()).unwrap();
        }
    }
}

#[tokio::test]
async fn the_place_of_the_user_comes_first() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    model.permits.forget_permits(1000);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &long_book(4)).await;
    let before = state(&app, &book).await;
    assert_eq!(
        before,
        json!({ "available": true, "status": "off", "done": 0, "total": 8, "hasText": false })
    );
    assert_eq!(model.asked(), 0);

    begin(&app, &book, "1.xhtml").await;
    until("the first request", || model.asked() == 1).await;
    // The user goes to another chapter while the first part is in progress.
    let place = json!({ "unit": "3.xhtml", "start": 0, "end": 0, "quote": "" });
    let args = json!({ "id": book, "place": place, "progress": 0.8, "seconds": 1 });
    call(&app, "book.savePlace", args).await;
    model.permits.add_permits(100);
    wait(&app, &book, "done").await;
    let order = ["c1p0", "c3p0", "c3p1", "c0p0", "c0p1", "c1p1", "c2p0", "c2p1"];
    assert_eq!(model.order(), order);

    let items = unit(&app, &book, "1.xhtml").await;
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].text, "译".repeat(600));
    assert!(items[0].place.quote.starts_with("c1p0 word") && items[1].place.start >= items[0].place.end);

    // The second part of a chapter gets the end of the first one as context.
    let requests = model.requests.lock().unwrap();
    assert!(!requests[1].1.contains("<before>") && requests[2].1.contains("<before>"));
}

#[tokio::test]
async fn the_work_starts_at_the_page_of_the_user() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &long_book(3)).await;
    let here = json!({ "unit": "1.xhtml", "start": 3500 });
    call(&app, "translation.start", json!({ "bookId": book, "here": here })).await;
    let done = wait(&app, &book, "done").await;
    assert_eq!((&done["done"], &done["total"]), (&json!(6), &json!(6)));
    assert_eq!(model.order(), ["c1p1", "c1p0", "c2p0", "c2p1", "c0p0", "c0p1"]);
}

#[tokio::test]
async fn a_stop_ends_the_request_and_a_start_continues() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    model.permits.forget_permits(999);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &long_book(2)).await;
    begin(&app, &book, "0.xhtml").await;
    until("the second request", || model.asked() == 2).await;
    let working = state(&app, &book).await;
    assert_eq!(
        (&working["status"], &working["computer"]),
        (&json!("working"), &json!("mac"))
    );

    call(&app, "translation.stop", json!({ "bookId": book })).await;
    let stopped = tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire()).await;
    stopped.expect("the request ends").unwrap().forget();
    let off = state(&app, &book).await;
    assert_eq!((&off["status"], &off["done"]), (&json!("off"), &json!(1)));

    model.permits.add_permits(100);
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    // The finished part is not made again.
    assert_eq!(model.order(), ["c0p0", "c0p1", "c0p1", "c1p0", "c1p1"]);
}

#[tokio::test]
async fn deleting_the_translation_or_the_book_leaves_nothing() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &long_book(2)).await;
    let store = app.store().unwrap();
    let left = || {
        [JOB, WORK, SEEN, PART]
            .iter()
            .map(|kind| store.list::<Value>(kind).unwrap().len())
            .sum::<usize>()
    };

    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    call(&app, "translation.seen", json!({ "bookId": book })).await;
    assert_eq!(left(), 7);
    call(&app, "translation.delete", json!({ "bookId": book })).await;
    assert_eq!(left(), 0);
    assert_eq!(state(&app, &book).await["status"], "off");

    model.permits.forget_permits(2000);
    model.permits.add_permits(1);
    let asked = model.asked();
    begin(&app, &book, "0.xhtml").await;
    until("the second request", || model.asked() == asked + 2).await;
    call(&app, "library.delete", json!({ "ids": [book], "everything": true })).await;
    tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire())
        .await
        .unwrap()
        .unwrap()
        .forget();
    assert_eq!(left(), 0);
}

#[tokio::test]
async fn a_deleted_book_keeps_its_translation_but_the_work_stops() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    model.permits.forget_permits(999);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let bytes = long_book(2);
    let book = import(&app, &bytes).await;
    begin(&app, &book, "0.xhtml").await;
    until("the second request", || model.asked() == 2).await;
    call(&app, "library.delete", json!({ "ids": [book] })).await;
    let stopped = tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire()).await;
    stopped.expect("the request ends").unwrap().forget();

    model.permits.add_permits(100);
    assert_eq!(import(&app, &bytes).await, book);
    // Time for a computer that would start again.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(model.asked(), 2);
    let state = state(&app, &book).await;
    assert_eq!((&state["status"], &state["done"]), (&json!("off"), &json!(1)));
    assert_eq!(unit(&app, &book, "0.xhtml").await.len(), 1);
}

#[tokio::test]
async fn an_error_shows_and_a_new_start_tries_again() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start(|_, _| Err(429)).await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &long_book(1)).await;
    begin(&app, &book, "0.xhtml").await;
    assert_eq!(wait(&app, &book, "failed").await["errorCode"], "busy");
    let log = call(&app, "log.read", json!({ "agent": "test" })).await;
    assert!(log.to_string().contains("translation failed busy"), "{log}");
    assert_eq!(model.asked(), 1);

    model.set(|_, user| Ok(translated(user)));
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
}

#[tokio::test]
async fn mixed_up_paragraphs_are_asked_in_halves() {
    let dir = tempfile::tempdir().unwrap();
    let model = Model::start(|_, user| {
        let marks = user.matches("@@SEG ").count();
        // This model loses the last mark of each longer list.
        let answer = translated(user);
        Ok(if marks > 1 {
            answer.rsplit_once("@@SEG").unwrap().0.into()
        } else {
            answer
        })
    })
    .await;
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(
        &app,
        &with_chapters(&["<p>One.</p><p>Two words.</p><p>Three more words.</p>".into()]),
    )
    .await;
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    let texts: Vec<String> = unit(&app, &book, "0.xhtml")
        .await
        .into_iter()
        .map(|item| item.text)
        .collect();
    assert_eq!(texts, ["译", "译译", "译译译"]);
}

#[tokio::test]
async fn a_bad_paragraph_is_asked_again_and_then_left_out() {
    let dir = tempfile::tempdir().unwrap();
    let model = Model::start(|system, user| {
        let repair = system.contains("rejected");
        let mut answer = String::new();
        for part in user.split("@@SEG ").skip(1) {
            let (number, text) = part.split_once("@@").unwrap();
            let text = match text.trim() {
                "Repair this short text." if repair => "修好了这句话",
                "Good text here." => "好的文字",
                _ => "I cannot translate this",
            };
            answer += &format!("@@SEG {number}@@\n{text}\n");
        }
        Ok(answer)
    })
    .await;
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let body = "<p>Good text here.</p><p>Repair this short text.</p><p>Never a good answer.</p>";
    let book = import(&app, &with_chapters(&[body.into()])).await;
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    let texts: Vec<String> = unit(&app, &book, "0.xhtml")
        .await
        .into_iter()
        .map(|item| item.text)
        .collect();
    assert_eq!(texts, ["好的文字", "修好了这句话"]);
    assert_eq!(model.asked(), 2);
}

#[tokio::test]
async fn all_parts_use_the_same_names() {
    let dir = tempfile::tempdir().unwrap();
    let model = Model::start(|system, user| {
        Ok(if system.contains("list of names") {
            r#"{"Alice":"爱丽丝"}"#.into()
        } else {
            translated(user)
        })
    })
    .await;
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let body = format!("<p>Then Alice ran {}</p>", "word ".repeat(700));
    let book = import(&app, &with_chapters(&[body.repeat(2), body])).await;
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    let requests = model.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    // The user waits for the first part, so the list of names comes after it.
    assert!(!requests[0].0.contains("list of names") && requests[1].0.contains("list of names"));
    assert!(
        requests[2..]
            .iter()
            .all(|(system, _)| system.contains("Alice => 爱丽丝"))
    );
}

#[tokio::test]
async fn a_phone_asks_and_only_one_computer_works() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let (phone, mac, pc) = (
        device(dir.path(), "phone"),
        device(dir.path(), "mac"),
        device(dir.path(), "pc"),
    );
    let bytes = long_book(2);
    let book = import(&phone, &bytes).await;
    for app in [&mac, &pc] {
        import(app, &bytes).await;
        use_model(app, &model).await;
    }
    begin(&phone, &book, "0.xhtml").await;
    assert_eq!(state(&phone, &book).await["status"], "waiting");
    let check = async {
        loop {
            sync(&[&phone, &mac, &pc]);
            if state(&phone, &book).await["status"] == "done" {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), check).await.unwrap();
    assert_eq!(model.order(), ["c0p0", "c0p1", "c1p0", "c1p1"]);
    assert_eq!(unit(&phone, &book, "1.xhtml").await.len(), 2);
}

#[tokio::test]
async fn a_stop_on_the_phone_wins_over_the_computer() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    model.permits.forget_permits(1000);
    let (phone, mac) = (device(dir.path(), "phone"), device(dir.path(), "mac"));
    let bytes = long_book(1);
    let book = import(&phone, &bytes).await;
    import(&mac, &bytes).await;
    use_model(&mac, &model).await;
    begin(&phone, &book, "0.xhtml").await;
    sync(&[&phone, &mac]);
    until("the request", || model.asked() == 1).await;
    call(&phone, "translation.stop", json!({ "bookId": book })).await;
    // The computer writes its own record later than the stop.
    let store = mac.store().unwrap();
    let work: Work = store.get(WORK, &book).unwrap().unwrap();
    mac.put(WORK, &book, &work).unwrap();
    sync(&[&phone, &mac]);
    tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire())
        .await
        .unwrap()
        .unwrap()
        .forget();
    for app in [&phone, &mac] {
        assert_eq!(state(app, &book).await["status"], "off");
    }
}

#[tokio::test]
async fn a_chinese_book_has_no_translation() {
    let dir = tempfile::tempdir().unwrap();
    let app = device(dir.path(), "mac");
    let book = import(&app, &with_chapters(&["<p>今天晚上，很好的月光。</p>".into()])).await;
    assert_eq!(state(&app, &book).await["available"], false);
    let error = app.call("translation.start", json!({ "bookId": book })).await;
    assert_eq!(error.unwrap_err().code, "noText");
}

/// One part with ten paragraphs of 80 words.
fn short_paragraphs() -> Vec<u8> {
    let paragraph = |index: usize| format!("<p>c0p{index} {}</p>", "word ".repeat(79));
    with_chapters(&[(0..10).map(paragraph).collect()])
}

#[tokio::test]
async fn the_paragraphs_on_the_page_come_before_their_part() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    model.permits.forget_permits(999);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &short_paragraphs()).await;
    // The page starts in the middle of the paragraph with the number 4.
    let here = json!({ "unit": "0.xhtml", "start": 4 * 400 + 50 });
    call(&app, "translation.start", json!({ "bookId": book, "here": here })).await;
    until("the rest of the part", || model.asked() == 2).await;
    let numbers = |items: Vec<Item>| -> Vec<String> {
        let quotes = items
            .iter()
            .map(|item| item.place.quote.split(' ').next().unwrap().into());
        quotes.collect()
    };
    assert_eq!(numbers(unit(&app, &book, "0.xhtml").await), ["c0p4", "c0p5", "c0p6"]);
    let working = state(&app, &book).await;
    assert_eq!((&working["done"], &working["hasText"]), (&json!(0), &json!(true)));

    model.permits.add_permits(100);
    wait(&app, &book, "done").await;
    let all: Vec<String> = (0..10).map(|index| format!("c0p{index}")).collect();
    assert_eq!(numbers(unit(&app, &book, "0.xhtml").await), all);
    assert_eq!(app.store().unwrap().list::<Value>(PART).unwrap().len(), 1);
    let requests = model.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].1.contains("<before>\nc0p3"));
    assert_eq!(requests[1].1.matches("@@SEG").count(), 7);
}

#[tokio::test]
async fn a_page_without_a_good_translation_does_not_stop_the_work() {
    let dir = tempfile::tempdir().unwrap();
    let model = Model::start(|_, _| Ok("I cannot translate this".into())).await;
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &short_paragraphs()).await;
    begin(&app, &book, "0.xhtml").await;
    wait(&app, &book, "done").await;
    assert!(unit(&app, &book, "0.xhtml").await.is_empty());
}

#[tokio::test]
async fn the_user_hears_once_that_a_book_is_ready() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let (phone, mac) = (device(dir.path(), "phone"), device(dir.path(), "mac"));
    let bytes = long_book(1);
    let book = import(&phone, &bytes).await;
    import(&mac, &bytes).await;
    let finished = async |app: &App| call(app, "translation.finished", json!({})).await;
    begin(&phone, &book, "0.xhtml").await;
    assert_eq!(finished(&phone).await, json!([]));
    sync(&[&phone, &mac]);
    use_model(&mac, &model).await;
    wait(&mac, &book, "done").await;
    sync(&[&phone, &mac]);
    for app in [&phone, &mac] {
        assert_eq!(finished(app).await[0]["bookId"], book);
    }
    call(&phone, "translation.seen", json!({ "bookId": book })).await;
    sync(&[&phone, &mac]);
    for app in [&phone, &mac] {
        assert_eq!(finished(app).await, json!([]));
        assert_eq!(state(app, &book).await["status"], "done");
    }

    // A stopped translation is not news.
    begin(&phone, &book, "0.xhtml").await;
    assert_eq!(finished(&phone).await[0]["bookId"], book);
    call(&phone, "translation.stop", json!({ "bookId": book })).await;
    assert_eq!(finished(&phone).await, json!([]));
}

#[tokio::test]
async fn a_page_after_the_last_paragraph_does_not_ask_without_end() {
    let dir = tempfile::tempdir().unwrap();
    // An answer without marks, as a model gives it for an empty question.
    let model = Model::start(|_, user| {
        Ok(match translated(user) {
            text if text.is_empty() => "什么都没有".into(),
            text => text,
        })
    })
    .await;
    model.permits.forget_permits(950);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    // The numbers at the end need no translation.
    let numbers = format!("<p>{}</p>", "1234 ".repeat(50));
    let body = format!("<p>One two three.</p><p>Four five six.</p>{numbers}");
    let book = import(&app, &with_chapters(&[body])).await;
    let here = json!({ "unit": "0.xhtml", "start": 100 });
    call(&app, "translation.start", json!({ "bookId": book, "here": here })).await;
    wait(&app, &book, "done").await;
    assert_eq!((model.asked(), unit(&app, &book, "0.xhtml").await.len()), (1, 2));
}

#[tokio::test]
async fn a_late_seen_does_not_bring_back_a_deleted_translation() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let (phone, mac) = (device(dir.path(), "phone"), device(dir.path(), "mac"));
    let bytes = long_book(1);
    let book = import(&phone, &bytes).await;
    import(&mac, &bytes).await;
    use_model(&mac, &model).await;
    begin(&mac, &book, "0.xhtml").await;
    wait(&mac, &book, "done").await;
    sync(&[&phone, &mac]);
    let asked = model.asked();

    call(&mac, "translation.delete", json!({ "bookId": book })).await;
    // The clocks of the records count in milliseconds.
    tokio::time::sleep(Duration::from_millis(5)).await;
    call(&phone, "translation.seen", json!({ "bookId": book })).await;
    sync(&[&phone, &mac]);
    // Time for a computer that would start again.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(model.asked(), asked);
    for app in [&phone, &mac] {
        assert_eq!(state(app, &book).await["status"], "off");
    }
}

#[tokio::test]
async fn a_book_deleted_elsewhere_does_not_hide_the_other_notices() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::normal().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let mut books = Vec::new();
    for count in [1, 2] {
        let book = import(&app, &long_book(count)).await;
        begin(&app, &book, "0.xhtml").await;
        wait(&app, &book, "done").await;
        books.push(book);
    }
    let finished = async || call(&app, "translation.finished", json!({})).await;
    assert_eq!(finished().await.as_array().unwrap().len(), 2);
    // The other device did not know about the translation, so only the book goes away.
    app.delete("book", &books[0]).unwrap();
    let left = finished().await;
    assert_eq!(
        (left.as_array().unwrap().len(), &left[0]["bookId"]),
        (1, &json!(books[1]))
    );
}
