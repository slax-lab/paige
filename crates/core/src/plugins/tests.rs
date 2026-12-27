//! The life of a plugin with a stand-in model.

use std::time::Duration;

use serde_json::{Value, json};

use super::*;
use crate::book::tests::with_chapters;
use crate::translation::tests::{Model, call, device, import, sync, until, use_model};

const PEOPLE: &str = "paige.people";

/// Finds each word such as `Name12` in the paragraphs of a request.
fn names(user: &str) -> String {
    let mut items = Vec::new();
    for (index, part) in user.split("\n[").skip(1).enumerate() {
        for name in part.split_whitespace().filter(|word| word.starts_with("Name")) {
            items.push(json!({ "p": index + 1, "quote": name, "title": name, "text": format!("About {name}.") }));
        }
    }
    json!(items).to_string()
}

async fn model() -> Model {
    Model::start(|_, user| Ok(names(user))).await
}

/// Each chapter has two parts, and each part has its own name.
fn book(chapters: usize) -> Vec<u8> {
    let part = |number: usize| format!("<p>Here is Name{number} {}</p>", "word ".repeat(1800));
    let bodies: Vec<String> = (0..chapters)
        .map(|chapter| part(chapter * 2) + &part(chapter * 2 + 1))
        .collect();
    with_chapters(&bodies)
}

fn plugin(id: &str, prompt: &str) -> String {
    json!({ "paigePlugin": 1, "id": id, "version": 1, "name": "Words", "show": ["marks"], "prompt": prompt })
        .to_string()
}

async fn act(app: &App, action: &str, book: &str, id: &str) {
    let args = json!({ "bookId": book, "pluginId": id });
    call(app, &format!("plugins.{action}"), args).await;
}

async fn turn(app: &App, book: &str, id: &str, on: bool) {
    let args = json!({ "bookId": book, "pluginId": id, "on": on });
    call(app, "plugins.turn", args).await;
}

async fn state(app: &App, book: &str, id: &str) -> Value {
    let all = call(app, "plugins.book", json!({ "bookId": book })).await;
    let plugins = all["plugins"].as_array().unwrap();
    plugins
        .iter()
        .find(|plugin| plugin["id"] == id)
        .cloned()
        .unwrap_or_default()
}

async fn wait(app: &App, book: &str, id: &str, status: &str) -> Value {
    let check = async {
        loop {
            let state = state(app, book, id).await;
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

async fn found(app: &App, book: &str) -> Vec<String> {
    let items = call(app, "plugins.items", json!({ "bookId": book })).await;
    let items = items.as_array().unwrap().iter();
    let mut names: Vec<String> = items.map(|item| item["title"].as_str().unwrap().into()).collect();
    names.sort();
    names
}

fn records(app: &App) -> usize {
    let store = app.store().unwrap();
    [JOB, WORK, PART]
        .iter()
        .map(|kind| store.list::<Value>(kind).unwrap().len())
        .sum()
}

#[test]
fn the_app_and_the_check_program_agree() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("../../../../plugins/cases.json")).unwrap();
    for case in cases {
        let mut file: Value = serde_json::from_str(&plugin("me.words", "Find hard words.")).unwrap();
        for (field, value) in case["change"].as_object().unwrap() {
            file[field] = value.clone();
        }
        let problem = manifest::read(&file.to_string()).err();
        assert_eq!(
            problem.as_ref().map(|error| error.message.as_str()),
            case["field"].as_str(),
            "{}",
            case["about"]
        );
    }
}

#[test]
fn the_plugins_of_the_app_and_the_examples_are_correct() {
    assert_eq!(official().count(), OFFICIAL.len());
    for example in [
        include_str!("../../../../plugins/examples/places.json"),
        include_str!("../../../../plugins/examples/summary.json"),
    ] {
        manifest::read(example).unwrap();
    }
}

#[tokio::test]
async fn a_plugin_works_only_in_its_book_and_only_after_the_start() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let (a, b) = (import(&app, &book(2)).await, import(&app, &book(1)).await);
    turn(&app, &a, PEOPLE, true).await;
    let ready = state(&app, &a, PEOPLE).await;
    assert_eq!((&ready["on"], &ready["status"]), (&json!(true), &json!("off")));
    assert_eq!(state(&app, &b, PEOPLE).await["on"], false);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(model.asked(), 0);

    act(&app, "start", &a, PEOPLE).await;
    let done = wait(&app, &a, PEOPLE, "done").await;
    assert_eq!((&done["done"], &done["total"]), (&json!(4), &json!(4)));
    assert_eq!(found(&app, &a).await, ["Name0", "Name1", "Name2", "Name3"]);
    assert!(found(&app, &b).await.is_empty());
    {
        let requests = model.requests.lock().unwrap();
        // The rules of the app come before the task, and the titles of the other parts go with the text.
        let (system, user) = &requests[1];
        assert!(system.find("These rules").unwrap() < system.find("Find the people").unwrap());
        assert!(user.contains("<titles>\nName0\n</titles>"));
    }

    // The results hide and come back without another request.
    turn(&app, &a, PEOPLE, false).await;
    assert!(found(&app, &a).await.is_empty());
    turn(&app, &a, PEOPLE, true).await;
    assert_eq!(found(&app, &a).await.len(), 4);
    assert_eq!(state(&app, &a, PEOPLE).await["status"], "done");
    assert_eq!(model.asked(), 4);

    act(&app, "clear", &a, PEOPLE).await;
    let empty = state(&app, &a, PEOPLE).await;
    assert_eq!(
        (&empty["on"], &empty["status"], &empty["done"]),
        (&json!(true), &json!("off"), &json!(0))
    );
}

#[tokio::test]
async fn turning_off_ends_the_request_and_a_start_continues() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    model.permits.forget_permits(999);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &book(2)).await;
    act(&app, "start", &book, PEOPLE).await;
    until("the second request", || model.asked() == 2).await;
    assert_eq!(state(&app, &book, PEOPLE).await["computer"], "mac");
    turn(&app, &book, PEOPLE, false).await;
    let stopped = tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire()).await;
    stopped.expect("the request ends").unwrap().forget();

    // It comes back with its first results, but it sends nothing.
    turn(&app, &book, PEOPLE, true).await;
    model.permits.add_permits(100);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!((model.asked(), found(&app, &book).await.len()), (2, 1));
    act(&app, "start", &book, PEOPLE).await;
    wait(&app, &book, PEOPLE, "done").await;
    assert_eq!(model.asked(), 5);
}

#[tokio::test]
async fn an_error_is_visible_and_a_bad_answer_does_not_stop_the_work() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start(|_, _| Err(500)).await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &book(1)).await;
    act(&app, "start", &book, PEOPLE).await;
    let failed = wait(&app, &book, PEOPLE, "failed").await;
    assert!(failed["errorCode"].is_string());
    model.set(|_, user| {
        Ok(if user.contains("Name0") {
            "I cannot do this.".into()
        } else {
            names(user)
        })
    });
    act(&app, "start", &book, PEOPLE).await;
    wait(&app, &book, PEOPLE, "done").await;
    assert_eq!(found(&app, &book).await, ["Name1"]);
}

#[tokio::test]
async fn another_task_sends_nothing_before_a_new_start() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &book(1)).await;
    let id = "me.words";
    call(&app, "plugins.install", json!({ "text": plugin(id, "One") })).await;
    act(&app, "start", &book, id).await;
    wait(&app, &book, id, "done").await;
    act(&app, "stop", &book, id).await;
    act(&app, "start", &book, id).await;

    call(&app, "plugins.install", json!({ "text": plugin(id, "Two") })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let changed = state(&app, &book, id).await;
    assert_eq!((&changed["changed"], &changed["status"]), (&json!(true), &json!("off")));
    assert_eq!((model.asked(), found(&app, &book).await.len()), (2, 2));
    act(&app, "start", &book, id).await;
    wait(&app, &book, id, "done").await;
    assert_eq!((model.asked(), found(&app, &book).await.len()), (4, 2));
    assert!(model.requests.lock().unwrap()[3].0.ends_with("The task:\nTwo"));
}

#[tokio::test]
async fn an_older_version_that_returns_does_not_start_again() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    model.permits.forget_permits(2000);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let book = import(&app, &book(1)).await;
    let id = "me.words";
    call(&app, "plugins.install", json!({ "text": plugin(id, "One") })).await;
    act(&app, "start", &book, id).await;
    until("the first request", || model.asked() == 1).await;
    call(&app, "plugins.install", json!({ "text": plugin(id, "Two") })).await;
    call(&app, "plugins.install", json!({ "text": plugin(id, "One") })).await;
    assert_eq!(state(&app, &book, id).await["status"], "off");
}

#[tokio::test]
async fn removing_a_plugin_or_a_book_removes_the_results() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    let app = device(dir.path(), "mac");
    use_model(&app, &model).await;
    let bytes = book(1);
    let book = import(&app, &bytes).await;
    let id = "me.words";
    call(&app, "plugins.install", json!({ "text": plugin(id, "One") })).await;
    act(&app, "start", &book, id).await;
    wait(&app, &book, id, "done").await;
    call(&app, "plugins.remove", json!({ "id": id })).await;
    assert_eq!((records(&app), state(&app, &book, id).await), (0, Value::Null));
    let official = app.call("plugins.remove", json!({ "id": PEOPLE })).await;
    assert_eq!(official.unwrap_err().code, "officialPlugin");

    // The results stay with the records of a book, but a new import does not continue the work.
    model.permits.forget_permits(2000);
    model.permits.add_permits(1);
    let asked = model.asked();
    act(&app, "start", &book, PEOPLE).await;
    until("the second request", || model.asked() == asked + 2).await;
    call(&app, "library.delete", json!({ "ids": [book], "everything": false })).await;
    let stopped = tokio::time::timeout(Duration::from_secs(20), model.stopped.acquire()).await;
    stopped.expect("the request ends").unwrap().forget();
    import(&app, &bytes).await;
    let back = state(&app, &book, PEOPLE).await;
    assert_eq!((&back["status"], &back["done"]), (&json!("off"), &json!(1)));
    call(&app, "library.delete", json!({ "ids": [book], "everything": true })).await;
    assert_eq!(records(&app), 0);
}

#[tokio::test]
async fn a_phone_starts_and_one_computer_works() {
    let (dir, model) = (tempfile::tempdir().unwrap(), model().await);
    let [phone, mac, pc] = ["phone", "mac", "pc"].map(|name| device(dir.path(), name));
    let bytes = book(1);
    let mut id = String::new();
    for app in [&phone, &mac, &pc] {
        id = import(app, &bytes).await;
    }
    use_model(&mac, &model).await;
    use_model(&pc, &model).await;
    call(&phone, "plugins.install", json!({ "text": plugin("me.words", "One") })).await;
    act(&phone, "start", &id, "me.words").await;
    assert_eq!(state(&phone, &id, "me.words").await["status"], "waiting");
    let all = async {
        while state(&phone, &id, "me.words").await["status"] != "done" {
            sync(&[&phone, &mac, &pc]);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), all).await.unwrap();
    assert_eq!((model.asked(), found(&phone, &id).await.len()), (2, 2));
}

#[tokio::test]
async fn a_record_of_another_device_cannot_replace_a_plugin_of_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let app = device(dir.path(), "mac");
    let before = call(&app, "plugins.list", json!({})).await;
    let file: Value = serde_json::from_str(&plugin(PEOPLE, "Something else")).unwrap();
    app.put(PLUGIN, PEOPLE, &file).unwrap();
    app.put(
        PLUGIN,
        "me.other",
        &serde_json::from_str::<Value>(&plugin("me.words", "One")).unwrap(),
    )
    .unwrap();
    assert_eq!(call(&app, "plugins.list", json!({})).await, before);
}

#[tokio::test]
async fn the_switch_of_the_translation_follows_the_work_before_it() {
    let (dir, model) = (tempfile::tempdir().unwrap(), Model::start(|_, _| Err(500)).await);
    let app = device(dir.path(), "mac");
    let book = import(&app, &book(1)).await;
    let on = async || call(&app, "plugins.book", json!({ "bookId": book })).await["translation"] == true;
    assert!(!on().await);
    // An older version of the app starts it without the switch.
    call(&app, "translation.start", json!({ "bookId": book })).await;
    assert!(on().await);
    turn(&app, &book, TRANSLATION, false).await;
    assert!(!on().await);
    use_model(&app, &model).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(model.asked(), 0);
}
