use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::account::tests::{EMAIL, World};
use crate::{App, Config, StandIns, Store, open_for_test};

const HOUR: u64 = 60 * 60 * 1000;
const DAY: u64 = 24 * HOUR;

fn app(directory: &Path) -> App {
    let app = App::new(Config {
        data: directory.into(),
        ..Config::default()
    })
    .unwrap();
    app.use_stand_ins(StandIns {
        packs: Some(super::TEST_PACKS.into()),
        ..StandIns::default()
    });
    open_for_test(&app).unwrap();
    app
}

fn advance(app: &App, ms: u64) {
    let mut stand_ins = (*app.stand_ins()).clone();
    stand_ins.clock_ahead += Duration::from_millis(ms);
    app.use_stand_ins(stand_ins);
}

/// Opens the start book, so its ID is known and all books are on the shelf.
async fn start(app: &App) -> String {
    let start = app.call("learn.start", json!({ "language": "zh" })).await.unwrap();
    start["bookId"].as_str().unwrap().into()
}

async fn due(app: &App) -> Vec<String> {
    let due = app.call("learn.due", json!({})).await.unwrap();
    let ids = due.as_array().unwrap().iter();
    ids.map(|exercise| exercise["id"].as_str().unwrap().into()).collect()
}

async fn answer(app: &App, id: &str, correct: bool) -> u64 {
    let args = json!({ "exerciseId": id, "correct": correct });
    app.call("learn.answer", args).await.unwrap()["nextAt"]
        .as_u64()
        .unwrap()
}

async fn read(app: &App, book: &str, chapter: &str) {
    let args = json!({ "bookId": book, "chapterId": chapter });
    app.call("learn.readChapter", args).await.unwrap();
}

async fn learning(app: &App, book: &str) -> Value {
    let overview = app.call("learn.overview", json!({})).await.unwrap();
    let found = overview.as_array().unwrap().iter().find(|item| item["bookId"] == book);
    found.cloned().unwrap_or(Value::Null)
}

#[tokio::test]
async fn the_first_start_opens_a_chapter_in_the_language_of_the_user() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let zh = app.call("learn.start", json!({ "language": "zh" })).await.unwrap();
    assert_eq!(zh["place"]["unit"], "text/c2-1.xhtml");
    let en = app.call("learn.start", json!({ "language": "en" })).await.unwrap();
    assert_eq!(en["place"]["unit"], "text/b1-1.xhtml");
    let other = app.call("learn.start", json!({ "language": "fr" })).await.unwrap();
    assert!(other["bookId"].is_string());

    let books = app.call("library.list", json!({})).await.unwrap();
    let mut packs: Vec<_> = books
        .as_array()
        .unwrap()
        .iter()
        .map(|book| book["packId"].as_str().unwrap())
        .collect();
    packs.sort_unstable();
    assert_eq!(packs, ["test-boat", "test-snail"]);
    assert!(books[0]["ready"].as_bool().unwrap());

    let place = json!({ "id": zh["bookId"], "place": zh["place"], "progress": 0.4, "seconds": 3 });
    app.call("book.savePlace", place).await.unwrap();
    assert_eq!(
        app.call("learn.start", json!({ "language": "zh" })).await.unwrap(),
        Value::Null
    );
}

#[tokio::test]
async fn the_start_place_is_not_progress() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let start = app.call("learn.start", json!({ "language": "zh" })).await.unwrap();
    let id = start["bookId"].as_str().unwrap();
    let save = async |place: &Value| {
        let args = json!({ "id": id, "place": place, "progress": 0.4, "seconds": 3 });
        app.call("book.savePlace", args).await.unwrap();
        let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
        (detail["place"]["start"].clone(), detail["book"]["progress"].clone())
    };
    // The book opens here again, but the user did not read the part before it.
    assert_eq!(save(&start["place"]).await, (json!(0), json!(0.0)));
    let mut next = start["place"].clone();
    next["start"] = json!(5);
    next["end"] = json!(5);
    next["quote"] = json!("");
    assert_eq!(save(&next).await, (json!(5), json!(0.4)));
    // After the first page turn, the same place counts.
    assert_eq!(save(&start["place"]).await, (json!(0), json!(0.4)));
}

/// A second device gets the books and the places of the first one by sync, so it must not open a pack book.
#[tokio::test]
async fn only_the_first_device_of_an_account_starts_in_a_book() {
    let world = World::new().await;
    let with_packs = |name| {
        let device = world.device(name, true);
        let mut stand_ins = (*device.app.stand_ins()).clone();
        stand_ins.packs = Some(super::TEST_PACKS.into());
        device.app.use_stand_ins(stand_ins);
        device
    };
    let start = json!({ "language": "zh" });
    let first = with_packs("first");
    world.sign_in(&first, EMAIL).await;
    let place = first.call("learn.start", start.clone()).await.unwrap();
    assert_eq!(place["place"]["unit"], "text/c2-1.xhtml");

    // The first device wrote no place yet, and the new device waits for its approval.
    let second = with_packs("second");
    let state = world.sign_in(&second, EMAIL).await;
    assert_eq!((&state["approved"], &state["firstRun"]), (&json!(false), &json!(true)));
    assert_eq!(second.call("learn.start", start.clone()).await.unwrap(), Value::Null);

    // A new device that waits for an approval changes nothing for the first one.
    assert!(first.call("learn.start", start).await.unwrap()["bookId"].is_string());
}

#[tokio::test]
async fn deleted_books_stay_deleted_on_all_devices() {
    let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let first = app(one.path());
    let book = start(&first).await;
    first.call("library.delete", json!({ "ids": [book] })).await.unwrap();

    // A new device adds the books before it hears about the other device.
    let second = app(two.path());
    assert_eq!(start(&second).await, book);
    second.merge(first.store().unwrap().changes(0, 100).unwrap()).unwrap();
    first.merge(second.store().unwrap().changes(0, 100).unwrap()).unwrap();
    for app in [&first, &second] {
        let books = app.call("library.list", json!({})).await.unwrap();
        assert_eq!(books.as_array().unwrap().len(), 1);
        assert_ne!(start(app).await, book);
    }

    // The next start of the app does not add them again, also when the flag is lost.
    let store = first.store().unwrap();
    store.set_local(super::INSTALLED, &false).unwrap();
    super::install(first.clone(), store).await.unwrap();
    assert_eq!(
        first
            .call("library.list", json!({}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // The user can add the file again.
    let bytes = std::fs::read(Path::new(super::TEST_PACKS).join("test-snail/book.epub")).unwrap();
    let added = first.import("book.epub", bytes).await.unwrap();
    assert_eq!(
        (added["id"].as_str(), added["packId"].as_str()),
        (Some(book.as_str()), Some("test-snail"))
    );
}

#[tokio::test]
async fn a_pack_has_places_in_the_book() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let book = start(&app).await;
    let pack = app.call("learn.pack", json!({ "bookId": book })).await.unwrap();
    assert_eq!(pack["chapters"][0]["recap"], "");
    let place = &pack["chapters"][1]["ideas"][1]["place"];
    assert_eq!(place["unit"], "text/c2-2.xhtml");
    assert_eq!(place["quote"], "线是弯的，可是没有断");
    assert_eq!(place["end"].as_u64().unwrap() - place["start"].as_u64().unwrap(), 10);

    let args = json!({ "bookId": book, "chapterId": "c2" });
    let exercises = app.call("learn.exercises", args).await.unwrap();
    assert_eq!(exercises.as_array().unwrap().len(), 3);
    assert_eq!(exercises[0]["id"], "test-snail-c2-1");
    assert_eq!(
        (&exercises[0]["type"], &exercises[0]["answer"]),
        (&json!("choice"), &json!(2))
    );
    assert_eq!(exercises[2]["type"], "open");
    assert_eq!(
        app.call("learn.pack", json!({ "bookId": "none" })).await.unwrap(),
        Value::Null
    );
}

#[tokio::test]
async fn exercises_wait_until_their_chapter_is_read_and_their_time_comes() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let book = start(&app).await;
    assert!(due(&app).await.is_empty());

    // The first unit of two is not the end of the chapter.
    read(&app, &book, "text/c2-1.xhtml").await;
    assert!(due(&app).await.is_empty());
    read(&app, &book, "text/c2-2.xhtml").await;
    assert_eq!(
        due(&app).await,
        ["test-snail-c2-1", "test-snail-c2-2", "test-snail-c2-3"]
    );

    answer(&app, "test-snail-c2-1", true).await;
    answer(&app, "test-snail-c2-2", false).await;
    assert_eq!(due(&app).await, ["test-snail-c2-3"]);
    advance(&app, 11 * 60 * 1000);
    // An exercise that comes back is first.
    assert_eq!(due(&app).await, ["test-snail-c2-2", "test-snail-c2-3"]);
    answer(&app, "test-snail-c2-2", true).await;
    answer(&app, "test-snail-c2-3", true).await;
    assert!(due(&app).await.is_empty());
    advance(&app, DAY + HOUR);
    assert_eq!(due(&app).await.len(), 3);
    let next = answer(&app, "test-snail-c2-1", true).await;
    assert_eq!((next - app.now() + 500) / DAY, 3);
}

#[tokio::test]
async fn the_answer_that_completes_a_ring_says_so_once() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let book = start(&app).await;
    let ring = async |id: &str| {
        let args = json!({ "exerciseId": format!("test-snail-{id}"), "correct": false });
        app.call("learn.answer", args).await.unwrap()["ring"].clone()
    };
    read(&app, &book, "c1").await;
    assert_eq!(
        [ring("c1-1").await, ring("c1-2").await, ring("c1-2").await],
        [false, false, false]
    );
    assert_eq!([ring("c1-3").await, ring("c1-3").await], [true, false]);
    // The ring of a chapter that is not read comes later, with its end.
    let early = [ring("c2-1").await, ring("c2-2").await, ring("c2-3").await];
    assert_eq!(early, [false, false, false]);
}

#[tokio::test]
async fn a_ring_needs_the_chapter_and_all_its_exercises() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let book = start(&app).await;
    for id in ["c1-1", "c1-2", "c1-3"] {
        answer(&app, &format!("test-snail-{id}"), id != "c1-2").await;
    }
    let before = learning(&app, &book).await;
    assert_eq!((&before["correct"], &before["weak"]), (&json!(2), &json!(1)));
    assert_eq!(
        (&before["chapters"][0]["answered"], &before["chapters"][0]["ringDone"]),
        (&json!(3), &json!(false))
    );

    let weak = app.call("learn.weak", json!({ "bookId": book })).await.unwrap();
    assert_eq!(weak.as_array().unwrap().len(), 1);
    assert_eq!(weak[0]["id"], "test-snail-c1-2");

    read(&app, &book, "c1").await;
    let after = learning(&app, &book).await;
    assert_eq!(after["chapters"][0]["ringDone"], true);
    let ring_at = after["chapters"][0]["ringAt"].clone();
    // Reading the chapter again and more answers do not move the ring.
    advance(&app, 30 * DAY);
    read(&app, &book, "c1").await;
    answer(&app, "test-snail-c1-2", true).await;
    let later = learning(&app, &book).await;
    assert_eq!(later["chapters"][0]["ringAt"], ring_at);
    assert_eq!(
        (&later["weak"], &later["chapters"][1]["read"]),
        (&json!(0), &json!(false))
    );
}

#[tokio::test]
async fn a_book_without_a_pack_grows_with_its_long_chapters() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: dir.path().into(),
        ..Config::default()
    })
    .unwrap();
    open_for_test(&app).unwrap();
    let bytes = std::fs::read(Path::new(super::TEST_PACKS).join("test-snail/book.epub")).unwrap();
    let book = app.import("book.epub", bytes).await.unwrap();
    let id = book["id"].as_str().unwrap();
    assert_eq!(learning(&app, id).await, Value::Null);

    // A short unit is not a chapter.
    read(&app, id, "text/c1-1.xhtml").await;
    assert_eq!(learning(&app, id).await, Value::Null);
    read(&app, id, "text/c2-1.xhtml").await;
    let chapters = learning(&app, id).await["chapters"].clone();
    assert_eq!(chapters.as_array().unwrap().len(), 1);
    assert_eq!(
        (&chapters[0]["title"], &chapters[0]["ringDone"]),
        (&json!("二 上桥"), &json!(true))
    );

    let args = json!({ "bookId": id, "chapterId": "none" });
    assert_eq!(app.call("learn.readChapter", args).await.unwrap_err().code, "notFound");
}

#[tokio::test]
async fn learning_waits_for_a_deleted_book() {
    let dir = tempfile::tempdir().unwrap();
    let app = app(dir.path());
    let book = start(&app).await;
    read(&app, &book, "c1").await;
    answer(&app, "test-snail-c1-1", true).await;
    let before = learning(&app, &book).await;
    app.call("library.delete", json!({ "ids": [book] })).await.unwrap();
    let args = json!({ "exerciseId": "test-snail-c1-1", "correct": true });
    assert_eq!(app.call("learn.answer", args).await.unwrap_err().code, "notFound");
    let overview = app.call("learn.overview", json!({})).await.unwrap();
    assert!(overview.as_array().unwrap().iter().all(|item| item["bookId"] != *book));

    let bytes = std::fs::read(Path::new(super::TEST_PACKS).join("test-snail/book.epub")).unwrap();
    app.import("book.epub", bytes).await.unwrap();
    assert_eq!(learning(&app, &book).await, before);

    app.call("library.delete", json!({ "ids": [book], "everything": true }))
        .await
        .unwrap();
    let store = app.store().unwrap();
    for kind in ["attempt", "review", "chapter"] {
        assert!(Store::list::<Value>(&store, kind).unwrap().is_empty(), "{kind}");
    }
}
