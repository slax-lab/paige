use std::path::Path;

use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use super::*;
use crate::devices::tests::{Device, World, until};
use crate::library::{BookRecord, file_path};
use crate::store::{Page, Record};

async fn sync(device: &Device) -> Value {
    device.call("sync.now", json!({})).await.unwrap()
}

fn note(device: &Device, id: &str, value: impl Serialize) {
    device.app.put("note", id, &value).unwrap();
}

fn read_note(device: &Device, id: &str) -> Option<Value> {
    device.app.store().unwrap().get("note", id).unwrap()
}

/// A computer and a phone of one user.
async fn pair(world: &World) -> (Device, Device) {
    let (a, b) = (world.device("a", true), world.device("b", false));
    world.join(&b, &a).await;
    until("the connection", || connected(&a, &b) && connected(&b, &a)).await;
    (a, b)
}

fn connected(from: &Device, to: &Device) -> bool {
    engine(&from.app).is_some_and(|engine| engine.is_connected(&to.id()))
}

/// Adds a book with synthetic content.
fn add_book(device: &Device, size: usize) -> (String, Vec<u8>) {
    let content: Vec<u8> = (0..size).map(|index| (index * 31 % 251) as u8).collect();
    let file: String = Sha256::digest(&content)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let path = file_path(&device.app, &file).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, &content).unwrap();
    put_book(device, &file);
    (file, content)
}

fn put_book(device: &Device, file: &str) {
    let record = BookRecord {
        title: "Book".into(),
        file: file.into(),
        ..BookRecord::default()
    };
    device.app.put("book", &file[..32], &record).unwrap();
}

fn content(device: &Device, file: &str) -> Option<Vec<u8>> {
    std::fs::read(file_path(&device.app, file).unwrap()).ok()
}

/// Stops the app of a device and uses its key directly, to send what a normal app never sends.
struct Fake {
    endpoint: Endpoint,
    network: PathBuf,
}

impl Fake {
    async fn new(world: &World, device: &Device) -> Self {
        let key = session_of(&device.app).unwrap().key.clone();
        device.app.close().await;
        Self::with_key(world, key).await
    }

    async fn with_key(world: &World, key: iroh::SecretKey) -> Self {
        let network = world.directory.path().join("network");
        let endpoint = network::open(key, protocol::ALPN, Some(&network), None).await.unwrap();
        Self { endpoint, network }
    }

    async fn connect(&self, to: &Device) -> Connection {
        let key = engine(&to.app).unwrap().endpoint.id();
        network::connect(
            &self.endpoint,
            key,
            protocol::ALPN,
            Some(Path::new(&self.network)),
            None,
        )
        .await
        .unwrap()
    }
}

async fn raw(stream: &mut SendStream, value: Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    stream.write_all(&(bytes.len() as u32).to_be_bytes()).await.unwrap();
    stream.write_all(&bytes).await.unwrap();
    let _ = stream.finish();
}

#[tokio::test]
async fn a_new_device_gets_everything_after_the_pairing() {
    let world = World::new();
    let a = world.device("a", true);
    for id in 0..1200 {
        note(&a, &format!("{id:04}"), id);
    }
    let (file, bytes) = add_book(&a, 3_000_000);
    let b = world.device("b", false);
    world.join(&b, &a).await;
    until("the records", || b.notes().len() == 1200).await;
    until("the book", || content(&b, &file).as_ref() == Some(&bytes)).await;
    until("the end of the sync", || state(&b.app).status == Status::Idle).await;
    assert!(state(&b.app).last_sync_at.is_some());
}

#[tokio::test]
async fn edits_go_in_both_directions_and_the_last_one_wins() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    note(&a, "from a", 1);
    note(&b, "from b", 1);
    sync(&a).await;
    assert_eq!(a.notes(), ["from a", "from b"]);
    assert_eq!(b.notes(), ["from a", "from b"]);

    note(&a, "from b", 2);
    b.app.delete("note", "from a").unwrap();
    sync(&b).await;
    for device in [&a, &b] {
        assert_eq!(read_note(device, "from b"), Some(json!(2)));
        assert_eq!(device.notes(), ["from b"]);
    }
}

#[tokio::test]
async fn a_write_arrives_without_a_command() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    note(&a, "1", 1);
    until("the write", || b.notes() == ["1"]).await;
    note(&b, "2", 1);
    until("the write", || a.notes() == ["1", "2"]).await;
}

#[tokio::test]
async fn edits_without_a_connection_merge_later() {
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    note(&a, "same", "old");
    sync(&a).await;
    let id = b.id();
    b.app.close().await;
    note(&a, "same", "a");
    note(&a, "a", 1);
    until("the end of the connection", || {
        !engine(&a.app).unwrap().is_connected(&id)
    })
    .await;
    assert_eq!(sync(&a).await["status"], "offline");

    world.restart(&mut b).await;
    note(&b, "same", "b");
    note(&b, "b", 1);
    until("the merge", || a.notes().len() == 3 && b.notes().len() == 3).await;
    assert_eq!(read_note(&a, "same"), Some(json!("b")));
    assert_eq!(read_note(&b, "same"), Some(json!("b")));
}

#[tokio::test]
async fn three_devices_agree_when_two_of_them_never_meet() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let mut c = world.device("c", true);
    world.join(&c, &a).await;
    until("the third device", || connected(&c, &a) && connected(&c, &b)).await;
    c.app.close().await;
    note(&b, "from b", 1);
    let (file, bytes) = add_book(&b, 100_000);
    sync(&b).await;
    until("the book", || content(&a, &file).is_some()).await;
    b.app.close().await;
    world.restart(&mut c).await;
    until("the records of b", || c.notes() == ["from b"]).await;
    until("the book of b", || content(&c, &file).as_ref() == Some(&bytes)).await;
}

#[tokio::test]
async fn a_device_with_a_lost_database_gets_everything_again() {
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    note(&a, "from a", 1);
    note(&b, "from b", 1);
    sync(&a).await;
    let directory = b.app.library_directory().unwrap();
    b.app.close().await;
    // The app makes no database at the start, so a restore puts an empty one there.
    for name in ["paige.db", "paige.db-wal", "paige.db-shm"] {
        let _ = std::fs::remove_file(directory.join(name));
    }
    drop(crate::Store::open(&directory.join("paige.db"), "x").unwrap());
    world.restart(&mut b).await;
    // The list of the devices was in the database.
    world.join(&b, &a).await;
    note(&b, "new", 1);
    until("the records", || b.notes().len() == 3 && a.notes().len() == 3).await;
}

#[tokio::test]
async fn an_unknown_key_gets_nothing() {
    let world = World::new();
    let (a, _b) = pair(&world).await;
    note(&a, "secret", 1);
    let stranger = Fake::with_key(&world, iroh::SecretKey::generate()).await;
    let connection = stranger.connect(&a).await;
    let request = Request::Records { after: None };
    let result = ask(&connection, &request, REPLY_LIMIT).await;
    assert_eq!(result.unwrap_err().code, "deviceOffline");
    let reason = connection.closed().await.to_string();
    assert!(reason.contains("unknown"), "{reason}");
}

/// The clock of a device was ahead for some time. Its records are good again when both devices have the same time.
#[tokio::test]
async fn records_from_a_wrong_clock_get_a_new_time() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let clock = format!("{:013}-000000-b", now_ms() + 3_600_000);
    b.app
        .store()
        .unwrap()
        .put_with_clock("note", "1", &json!(1), &clock)
        .unwrap();
    sync(&b).await;
    until("the record", || {
        // The other device says that the time is wrong only when it reads the record.
        a.notes() == ["1"]
    })
    .await;
    assert_eq!(sync(&b).await["status"], "idle");
}

#[tokio::test]
async fn a_removed_device_loses_the_connection_at_once() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = b.id();
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    let (reply, _) = ask(&connection, &Request::Status, REPLY_LIMIT).await.unwrap();
    assert!(matches!(reply, Reply::Status { answers: false, .. }));

    a.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    timeout(REPLY_LIMIT, connection.closed())
        .await
        .expect("the connection closes");
    let again = fake.connect(&a).await;
    assert!(ask(&again, &Request::Status, REPLY_LIMIT).await.is_err());
}

#[tokio::test]
async fn refuses_messages_of_another_version() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let fake = Fake::new(&world, &b).await;

    // An old device asks.
    let connection = fake.connect(&a).await;
    let (mut send, mut receive) = connection.open_bi().await.unwrap();
    raw(&mut send, json!({ "version": 0, "body": { "type": "records" } })).await;
    assert_eq!(read_reply(&mut receive).await.unwrap_err().code, "deviceVersion");

    // An old device answers.
    tokio::spawn(async move {
        while let Ok((mut send, _receive)) = connection.accept_bi().await {
            raw(&mut send, json!({ "version": 0, "body": {} })).await;
        }
    });
    let state = sync(&a).await;
    assert_eq!(
        (&state["status"], &state["errorCode"]),
        (&json!("failed"), &json!("deviceVersion"))
    );
}

#[tokio::test]
async fn wrong_messages_do_not_stop_a_device() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    let request = |body: Value| json!({ "version": 1, "body": body });
    for body in [
        json!(null),
        json!({ "type": "other" }),
        json!({ "type": "book", "file": "../../secrets", "offset": 0 }),
        json!({ "type": "book", "file": "a".repeat(64), "offset": 0 }),
    ] {
        let (mut send, mut receive) = connection.open_bi().await.unwrap();
        raw(&mut send, request(body)).await;
        assert!(read_reply(&mut receive).await.is_err());
    }
    let (mut send, mut receive) = connection.open_bi().await.unwrap();
    send.write_all(&u32::MAX.to_be_bytes()).await.unwrap();
    assert_eq!(read_reply(&mut receive).await.unwrap_err().code, "badMessage");
    assert!(ask(&connection, &Request::Status, REPLY_LIMIT).await.is_ok());
}

#[tokio::test]
async fn a_record_from_the_future_is_an_error_that_the_user_can_see() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            let reply = match read(&mut receive).await.unwrap() {
                Request::Records { .. } => Reply::Records {
                    page: Page {
                        records: vec![Record {
                            kind: "note".into(),
                            id: "1".into(),
                            clock: format!("{:013}-000000-b", now_ms() + 3_600_000),
                            deleted: false,
                            data: json!(1),
                            seq: 1,
                        }],
                        cursor: None,
                        more: false,
                    },
                },
                _ => Reply::Done { name: String::new() },
            };
            write(&mut send, &reply).await.unwrap();
        }
    });
    let state = sync(&a).await;
    assert_eq!(
        (&state["status"], &state["errorCode"]),
        (&json!("failed"), &json!("clockAhead"))
    );
    assert!(a.notes().is_empty());
}

#[tokio::test]
async fn a_book_continues_after_a_break_and_a_wrong_file_is_refused() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let bytes: Vec<u8> = (0..1_000_000).map(|index| (index % 253) as u8).collect();
    let file: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;

    // The other device sends a part and breaks, then sends wrong bytes, and then sends the rest correctly.
    let (offsets, mut received) = mpsc::unbounded_channel();
    // The device can ask again at any time, so each answer waits until the test looked at the state.
    let answers = Arc::new(Semaphore::new(0));
    let (sent, gate) = (bytes.clone(), answers.clone());
    tokio::spawn(async move {
        let mut step = 0;
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            let Request::Book { offset, .. } = read(&mut receive).await.unwrap() else {
                let page = Page {
                    records: vec![],
                    cursor: None,
                    more: false,
                };
                // The reply does not fit `Changed`. This test only needs the books.
                write(&mut send, &Reply::Records { page }).await.unwrap();
                continue;
            };
            offsets.send(offset).unwrap();
            gate.acquire().await.unwrap().forget();
            let size = sent.len() as u64;
            write(&mut send, &Reply::Book { size }).await.unwrap();
            let rest = &sent[offset as usize..];
            step += 1;
            match step {
                1 => send.write_all(&rest[..400_000]).await.unwrap(),
                2 => send.write_all(&vec![0; rest.len()]).await.unwrap(),
                _ => send.write_all(rest).await.unwrap(),
            }
            let _ = send.finish();
        }
    });
    put_book(&a, &file);
    let mut events = a.app.subscribe();
    for expected in [0, 400_000, 0] {
        engine(&a.app).unwrap().books.notify_one();
        assert_eq!(timeout(REPLY_LIMIT, received.recv()).await.unwrap(), Some(expected));
        assert!(content(&a, &file).is_none());
        if expected == 400_000 {
            // The device keeps the part, and the interface shows that the download stopped.
            let progress = a.call("sync.progress", json!({})).await.unwrap();
            assert_eq!(progress["missing"], 1);
            let download = &progress["download"];
            assert_eq!(download["bookId"], file[..32]);
            assert_eq!(
                (&download["done"], &download["size"]),
                (&json!(400_000), &json!(1_000_000))
            );
            assert_eq!((&download["active"], &download["from"]), (&json!(false), &json!("b")));
        }
        answers.add_permits(1);
        if expected == 400_000 {
            until("the refusal", || {
                engine(&a.app).unwrap().progress.lock().unwrap().book_error == Some("badBook")
            })
            .await;
        }
    }
    until("the book", || content(&a, &file).as_ref() == Some(&bytes)).await;
    until("the end of the progress", || {
        let progress = engine(&a.app).unwrap().book_progress.lock().unwrap().clone();
        progress.missing == 0 && progress.download.is_none()
    })
    .await;
    let mut was_active = false;
    while let Ok(event) = events.try_recv() {
        was_active |= event.name == "sync.progress" && event.data["download"]["active"] == true;
    }
    assert!(was_active);
    let log = a.call("log.read", json!({ "agent": "" })).await.unwrap()["lines"].to_string();
    assert!(
        log.contains("stopped, offline: 400000 of 1000000 bytes, 400000 new"),
        "{log}"
    );
    assert!(log.contains("done: 1000000 of 1000000 bytes"), "{log}");
}

/// An EPUB file with a cover. The number makes each file different.
fn epub_with_cover(number: usize) -> (Vec<u8>, Vec<u8>) {
    use std::io::Write;
    let cover = [&[0x89, b'P', b'N', b'G'][..], &[number as u8; 20]].concat();
    let package = format!(
        r#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Book {number}</dc:title><dc:language>en</dc:language></metadata><manifest><item id="c" href="c.png" media-type="image/png" properties="cover-image"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>"#
    );
    let container = r#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="p.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
    let page = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>A snail walks.</p></body></html>"#;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let files: [(&str, &[u8]); 5] = [
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", container.as_bytes()),
        ("p.opf", package.as_bytes()),
        ("a.xhtml", page.as_bytes()),
        ("c.png", &cover),
    ];
    for (name, content) in files {
        zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(content).unwrap();
    }
    (zip.finish().unwrap().into_inner(), cover)
}

#[tokio::test]
async fn a_phone_gets_new_pinned_and_opened_books_and_only_the_covers_of_the_others() {
    let world = World::new();
    let a = world.device("a", true);
    let mut ids = Vec::new();
    let mut covers = Vec::new();
    for number in 0..14 {
        let (bytes, cover) = epub_with_cover(number);
        let book = a.app.import("book.epub", bytes).await.unwrap();
        ids.push(book["id"].as_str().unwrap().to_string());
        covers.push(cover);
        // Two books must not have the same time.
        sleep(Duration::from_millis(3)).await;
    }
    a.call("library.update", json!({ "id": ids[1], "pinned": true }))
        .await
        .unwrap();

    let (b, c) = (world.device("b", false), world.device("c", true));
    world.join(&b, &a).await;
    world.join(&c, &a).await;
    let ready = |device: &Device| -> Vec<usize> {
        let store = device.app.store().unwrap();
        let has = |id: &String| {
            let book = store.get::<BookRecord>("book", id).unwrap();
            book.is_some_and(|book| content(device, &book.file).is_some())
        };
        (0..14).filter(|number| has(&ids[*number])).collect()
    };
    until("all books on the computer", || ready(&c).len() == 14).await;
    until("the books of the phone", || {
        ready(&b) == [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
    })
    .await;
    until("the covers", || {
        crate::library::missing_covers(&b.app).unwrap().is_empty()
    })
    .await;
    sync(&b).await;
    assert_eq!(ready(&b).len(), 11);
    let progress = b.call("sync.progress", json!({})).await.unwrap();
    assert_eq!(progress["missing"], 0);

    let books = b.call("library.list", json!({})).await.unwrap();
    let first = books
        .as_array()
        .unwrap()
        .iter()
        .find(|book| book["id"] == ids[0])
        .unwrap();
    assert_eq!((&first["ready"], &first["coming"]), (&json!(false), &json!(false)));
    let path = first["cover"].as_str().unwrap();
    assert_eq!(b.app.resource(&ids[0], path).await.unwrap().1, covers[0]);

    // The user opens a book that is not here.
    let error = b.call("book.open", json!({ "id": ids[0] })).await.unwrap_err();
    assert_eq!(error.code, "notReady");
    until("the opened book", || ready(&b).contains(&0)).await;
    b.call("book.open", json!({ "id": ids[0] })).await.unwrap();
    assert!(!ready(&b).contains(&2));

    // Nothing of a deleted book stays, also not its cover.
    a.call("library.delete", json!({ "ids": [ids[2]] })).await.unwrap();
    sync(&a).await;
    let entries = std::fs::read_dir(b.app.library_directory().unwrap().join("books")).unwrap();
    let names: Vec<_> = entries
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(!names.iter().any(|name| name.starts_with(&ids[2])), "{names:?}");
}

#[tokio::test]
async fn only_old_downloads_are_removed() {
    let world = World::new();
    let a = world.device("a", true);
    let (file, _) = add_book(&a, 10);
    let path = file_path(&a.app, &file).unwrap();
    // The library writes a new file under this name first.
    let import = path.with_extension("ThreadId(1).part");
    let download = path.with_file_name("0".repeat(64)).with_extension(books::PART);
    std::fs::write(&import, "x").unwrap();
    std::fs::write(&download, "x").unwrap();
    assert!(books::missing(&a.app).unwrap().is_empty());
    assert!(import.exists() && !download.exists());
}

/// The titles of the books on the shelf, in a fixed order.
fn shelf(device: &Device) -> Vec<String> {
    let books = device.app.store().unwrap().list::<BookRecord>("book").unwrap();
    let mut titles: Vec<String> = books.into_iter().map(|(_, book)| book.title).collect();
    titles.sort();
    titles
}

fn use_packs(device: &Device) {
    device.app.use_stand_ins(crate::StandIns {
        packs: Some(crate::learn::TEST_PACKS.into()),
        ..(*device.app.stand_ins()).clone()
    });
}

#[tokio::test]
async fn a_default_book_stays_one_book_and_a_decision_of_the_user_wins() {
    let world = World::new();
    let (a, b) = (world.device("a", true), world.device("b", false));
    use_packs(&a);
    use_packs(&b);
    for device in [&a, &b] {
        // The first command starts the work.
        device.call("devices.state", json!({})).await.unwrap();
    }
    until("the books of the packs", || {
        shelf(&a).len() > 1 && shelf(&a) == shelf(&b)
    })
    .await;
    let books = a.app.store().unwrap().list::<BookRecord>("book").unwrap();
    let (deleted, renamed) = (&books[0], &books[1]);

    // The user decides on the first device, before the second one can sync.
    let args = json!({ "ids": [deleted.0] });
    a.call("library.delete", args).await.unwrap();
    let args = json!({ "id": renamed.0, "title": "My title" });
    a.call("library.update", args).await.unwrap();
    let expected = shelf(&a);
    assert!(expected.len() == books.len() - 1 && expected.contains(&"My title".into()));

    world.join(&b, &a).await;
    until("the decisions on the second device", || shelf(&b) == expected).await;
    // The file goes after the record.
    until("the removal of the file", || content(&b, &deleted.1.file).is_none()).await;
    sync(&b).await;
    assert_eq!(shelf(&a), expected);

    // A new device gets the decisions, also if it adds the books itself.
    let mut c = world.device("c", true);
    use_packs(&c);
    world.join(&c, &a).await;
    until("the decisions on the third device", || shelf(&c) == expected).await;
    world.restart(&mut c).await;
    use_packs(&c);
    sync(&c).await;
    assert_eq!(shelf(&c), expected);
    assert_eq!(shelf(&a), expected);
}

#[tokio::test]
async fn a_deleted_book_leaves_no_files() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (file, _) = add_book(&a, 50_000);
    until("the book", || content(&b, &file).is_some()).await;
    let part = file_path(&b.app, &"c".repeat(64)).unwrap().with_extension(books::PART);
    std::fs::write(&part, "old").unwrap();
    a.app.delete("book", &file[..32]).unwrap();
    until("the deletion", || content(&b, &file).is_none() && !part.exists()).await;
}

// ---- Questions ----

/// Gives the computer an AI source that sends one piece of text, and then the rest after `rest`.
async fn give_source(device: &Device, rest: Arc<Notify>) -> Arc<Notify> {
    let gone = Arc::new(Notify::new());
    let on_gone = gone.clone();
    let piece = |text: &str| format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{text}\"}}}}]}}\n\n");
    let router = axum::Router::new().fallback(move || {
        let (rest, gone) = (rest.clone(), on_gone.clone());
        async move {
            let (send, receive) = mpsc::channel::<std::io::Result<String>>(4);
            send.send(Ok(piece("one "))).await.unwrap();
            tokio::spawn(async move {
                tokio::select! {
                    () = rest.notified() => {
                        let _ = send.send(Ok(piece("two") + "data: [DONE]\n\n")).await;
                    }
                    () = send.closed() => gone.notify_one(),
                }
            });
            axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(receive))
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let source = json!({ "source": { "type": "openai", "baseUrl": base_url, "model": "m" } });
    device.call("ai.select", source).await.unwrap();
    gone
}

fn prompt() -> Prompt {
    Prompt {
        system: "s".into(),
        user: "u".into(),
    }
}

#[tokio::test]
async fn a_computer_answers_the_question_of_a_phone() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (send, _pieces) = mpsc::channel(10);
    assert_eq!(computer_online(&b.app).await, Computer::NoSource("a".into()));
    assert_eq!(
        ask_computer(&b.app, prompt(), send).await.unwrap_err().code,
        "noComputer"
    );

    let rest = Arc::new(Notify::new());
    give_source(&a, rest.clone()).await;
    assert_eq!(computer_online(&b.app).await, Computer::Answers("a".into()));
    assert_eq!(computer_online(&a.app).await, Computer::Offline);

    let (send, mut pieces) = mpsc::channel(10);
    let app = b.app.clone();
    let answer = tokio::spawn(async move { ask_computer(&app, prompt(), send).await });
    // The first piece arrives before the answer is complete.
    assert_eq!(pieces.recv().await.as_deref(), Some("one "));
    rest.notify_one();
    assert_eq!(pieces.recv().await.as_deref(), Some("two"));
    let name = answer.await.unwrap().unwrap();
    assert_eq!(name, "127.0.0.1");
}

#[tokio::test]
async fn a_phone_chooses_only_what_the_computer_offers() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    // The programs of the developer must not run.
    a.app.use_stand_ins(crate::StandIns {
        programs: Some(std::path::PathBuf::from("/nothing")),
        ..(*a.app.stand_ins()).clone()
    });
    let api = json!({ "type": "openai", "baseUrl": "http://127.0.0.1:9/v1", "model": "m" });
    a.call("ai.select", json!({ "source": api, "key": "secret" }))
        .await
        .unwrap();
    let offer = b.call("ai.remote", json!({})).await.unwrap();
    assert_eq!(
        offer,
        json!({
            "claude": false, "codex": false, "agy": false, "selected": api, "recent": [api],
            "models": { "claude": [], "codex": [], "agy": [] },
        })
    );

    let claude = json!({ "type": "claude", "model": "opus", "effort": "low" });
    b.call("ai.selectRemote", json!({ "source": claude })).await.unwrap();
    assert_eq!(a.call("ai.sources", json!({})).await.unwrap()["selected"], claude);
    b.call("ai.selectRemote", json!({ "source": api })).await.unwrap();
    assert_eq!(a.call("ai.sources", json!({})).await.unwrap()["selected"], api);

    // The text of a book must not go to an address that the user did not save on the computer.
    for (source, code) in [
        (
            json!({ "type": "openai", "baseUrl": "https://example.com/v1", "model": "m" }),
            "notOffered",
        ),
        (json!({ "type": "claude", "model": "--settings" }), "badModel"),
    ] {
        let result = b.call("ai.selectRemote", json!({ "source": source })).await;
        assert_eq!(result.unwrap_err().code, code);
    }
    assert_eq!(a.call("ai.sources", json!({})).await.unwrap()["selected"], api);

    // A phone offers nothing, and without a computer there is no list.
    assert_eq!(a.call("ai.remote", json!({})).await.unwrap(), Value::Null);
    a.app.close().await;
    assert_eq!(b.call("ai.remote", json!({})).await.unwrap(), Value::Null);
}

#[tokio::test]
async fn a_stopped_question_stops_the_model() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let gone = give_source(&a, Arc::new(Notify::new())).await;
    let (send, mut pieces) = mpsc::channel(10);
    let app = b.app.clone();
    let answer = tokio::spawn(async move { ask_computer(&app, prompt(), send).await });
    assert!(pieces.recv().await.is_some());
    answer.abort();
    timeout(REPLY_LIMIT, gone.notified()).await.expect("the model stops");
}

#[tokio::test]
async fn a_phone_does_not_answer_and_a_computer_that_goes_away_is_an_error() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    give_source(&a, Arc::new(Notify::new())).await;
    let connection = engine(&a.app).unwrap().all()[0].live().unwrap();
    let question = Request::Ask { prompt: prompt() };
    let result = ask(&connection, &question, REPLY_LIMIT).await;
    assert_eq!(result.unwrap_err().code, "noSource");

    let (send, mut pieces) = mpsc::channel(10);
    let app = b.app.clone();
    let answer = tokio::spawn(async move { ask_computer(&app, prompt(), send).await });
    assert!(pieces.recv().await.is_some());
    a.app.close().await;
    let result = timeout(REPLY_LIMIT, answer).await.expect("the wait ends").unwrap();
    assert_eq!(result.unwrap_err().code, "deviceOffline");
    assert_eq!(computer_online(&b.app).await, Computer::Offline);
}

/// Asks on this device and waits for the end of the question.
async fn ask_here(device: &Device) -> Value {
    let question = device.call("ai.ask", json!({ "question": "Why?" })).await.unwrap();
    for _ in 0..1500 {
        let all = device.call("ai.questions", json!({})).await.unwrap();
        let now = all.as_array().unwrap().iter().find(|one| one["id"] == question["id"]);
        if let Some(now) = now.filter(|now| now["status"] != "answering") {
            return now.clone();
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("the question has no end");
}

#[tokio::test]
async fn a_phone_with_an_api_asks_the_computer_first() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let rest = Arc::new(Notify::new());
    give_source(&b, rest.clone()).await;
    // The computer is online, but it has no AI yet.
    assert_eq!(b.call("ai.route", json!({})).await.unwrap()["via"], "local");

    give_source(&a, rest.clone()).await;
    let route = b.call("ai.route", json!({})).await.unwrap();
    assert_eq!(route, json!({ "via": "computer", "name": "a" }));
    rest.notify_one();
    let done = ask_here(&b).await;
    assert_eq!(
        (&done["status"], &done["answeredBy"]),
        (&json!("done"), &json!("a · 127.0.0.1"))
    );

    // The user puts the API first, but a computer still does the work on a whole book.
    let own = b.call("ai.sources", json!({})).await.unwrap()["selected"].clone();
    b.call("ai.select", json!({ "source": own, "phoneFirst": true }))
        .await
        .unwrap();
    assert_eq!(b.call("ai.route", json!({})).await.unwrap()["via"], "local");
    let whole = b.call("ai.route", json!({ "wholeBook": true })).await.unwrap();
    assert_eq!(whole["via"], "computer");
    rest.notify_one();
    assert_eq!(ask_here(&b).await["answeredBy"], "127.0.0.1");
    b.call("ai.computerFirst", json!({})).await.unwrap();
    assert_eq!(b.call("ai.route", json!({})).await.unwrap()["via"], "computer");
    let on_computer = a.call("ai.computerFirst", json!({})).await.unwrap_err();
    assert_eq!(on_computer.code, "badRequest");
    let choice = json!({ "source": { "type": "claude" }, "phoneFirst": true });
    assert_eq!(a.call("ai.select", choice).await.unwrap_err().code, "badRequest");

    a.app.close().await;
    assert_eq!(b.call("ai.route", json!({})).await.unwrap()["via"], "local");
    rest.notify_one();
    let done = ask_here(&b).await;
    assert_eq!(
        (&done["status"], &done["answeredBy"]),
        (&json!("done"), &json!("127.0.0.1"))
    );
}

/// Takes the place of a computer that closes the connection during its answer, after this text. Keep the result.
async fn leave_during_the_answer(
    world: &World,
    computer: &Device,
    phone: &Device,
    piece: Option<&'static str>,
) -> Fake {
    let id = computer.id();
    let fake = Fake::new(world, computer).await;
    let connection = fake.connect(phone).await;
    soon("the connection", 5, || online(phone, &id)).await;
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            let reply = match read(&mut receive).await.unwrap() {
                Request::Ask { .. } => {
                    if let Some(text) = piece {
                        write(&mut send, &Reply::Text { text: text.into() }).await.unwrap();
                        sleep(Duration::from_millis(300)).await;
                    }
                    connection.close(0u32.into(), b"");
                    return;
                }
                Request::Status => Reply::Status {
                    answers: true,
                    time: None,
                    offers: false,
                },
                _ => Reply::Done { name: String::new() },
            };
            write(&mut send, &reply).await.unwrap();
        }
    });
    assert_eq!(phone.call("ai.route", json!({})).await.unwrap()["via"], "computer");
    fake
}

/// Waits until the only question has this status.
async fn until_status(device: &Device, status: &str) -> Value {
    for _ in 0..3000 {
        let now = device.call("ai.questions", json!({})).await.unwrap()[0].clone();
        if now["status"] == status {
            return now;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("the question is not {status}");
}

#[tokio::test]
async fn the_api_answers_when_the_computer_goes_away_during_its_answer() {
    for (piece, status) in [(None, "done"), (Some("half"), "queued")] {
        let world = World::new();
        let (a, b) = pair(&world).await;
        let rest = Arc::new(Notify::new());
        give_source(&b, rest.clone()).await;
        rest.notify_one();
        let _fake = leave_during_the_answer(&world, &a, &b, piece).await;
        let end = ask_here(&b).await;
        assert_eq!(end["status"], status, "{end}");
        assert_eq!(end["answer"], piece.unwrap_or("one two"));
        // Two answers must not mix.
        assert_eq!(until_status(&b, "done").await["answer"], "one two");
    }
}

#[tokio::test]
async fn a_question_keeps_its_text_and_waits_when_the_computer_goes_away() {
    for piece in [None, Some("half")] {
        let world = World::new();
        let (a, b) = pair(&world).await;
        let _fake = leave_during_the_answer(&world, &a, &b, piece).await;
        let end = ask_here(&b).await;
        assert_eq!((&end["status"], &end["errorCode"]), (&json!("queued"), &Value::Null));
        assert_eq!(end["answer"], piece.unwrap_or_default());
        // A stop ends the wait and keeps the text.
        b.call("ai.stop", json!({ "id": end["id"] })).await.unwrap();
        let end = until_status(&b, "stopped").await;
        assert_eq!(end["answer"], piece.unwrap_or_default());
    }
}

/// Closes the connections of a phone, as the system does in the background.
fn cut(phone: &Device) {
    for connection in lock(&engine(&phone.app).unwrap().all()[0].connections).iter() {
        connection.close(0u32.into(), b"");
    }
}

/// Waits until the newest question has the first text.
async fn until_text(device: &Device) {
    while device.call("ai.questions", json!({})).await.unwrap()[0]["answer"] != "one " {
        sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn an_answer_without_a_reader_ends() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let mut stand_ins = (*a.app.stand_ins()).clone();
    stand_ins.answer_alone = Some(Duration::from_secs(1));
    a.app.use_stand_ins(stand_ins);
    let gone = give_source(&a, Arc::new(Notify::new())).await;
    let question = b.call("ai.ask", json!({ "question": "Why?" })).await.unwrap();
    until_text(&b).await;
    // The limit does not count while the phone reads.
    assert!(timeout(Duration::from_secs(2), gone.notified()).await.is_err());
    cut(&b);
    until_status(&b, "queued").await;
    b.call("ai.stop", json!({ "id": question["id"] })).await.unwrap();
    timeout(REPLY_LIMIT, gone.notified()).await.expect("the model stops");
}

#[tokio::test]
async fn questions_that_the_user_deleted_do_not_block_a_new_one() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    give_source(&a, Arc::new(Notify::new())).await;
    for number in 0..4 {
        let question = json!({ "question": format!("Why {number}?") });
        let question = b.call("ai.ask", question).await.unwrap();
        until_text(&b).await;
        cut(&b);
        until_status(&b, "queued").await;
        b.call("ai.deleteQuestion", json!({ "id": question["id"] }))
            .await
            .unwrap();
        soon("the connection", 20, || connected(&b, &a) && connected(&a, &b)).await;
    }
    b.call("ai.ask", json!({ "question": "New?" })).await.unwrap();
    timeout(REPLY_LIMIT, until_text(&b))
        .await
        .expect("the new question gets an answer");
}

#[tokio::test]
async fn a_stop_does_not_end_the_answer_of_another_reader() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let rest = Arc::new(Notify::new());
    give_source(&a, rest.clone()).await;
    let ask = || {
        let (send, pieces) = mpsc::channel(10);
        let app = b.app.clone();
        (
            tokio::spawn(async move { ask_computer(&app, prompt(), send).await }),
            pieces,
        )
    };
    let (first, mut first_pieces) = ask();
    assert_eq!(first_pieces.recv().await.as_deref(), Some("one "));
    let (second, mut pieces) = ask();
    assert_eq!(pieces.recv().await.as_deref(), Some("one "));
    first.abort();
    assert!(timeout(Duration::from_secs(1), pieces.recv()).await.is_err());
    rest.notify_one();
    assert_eq!(pieces.recv().await.as_deref(), Some("two"));
    second.await.unwrap().unwrap();
}

/// The model writes its second part only one time, so a second request to it would never end.
#[tokio::test]
async fn the_computer_ends_its_answer_after_the_phone_went_away() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let rest = Arc::new(Notify::new());
    let gone = give_source(&a, rest.clone()).await;
    b.call("ai.ask", json!({ "question": "Why?" })).await.unwrap();
    until_text(&b).await;
    cut(&b);
    assert_eq!(until_status(&b, "queued").await["answer"], "one ");
    assert!(timeout(Duration::from_secs(1), gone.notified()).await.is_err());
    rest.notify_one();
    let done = until_status(&b, "done").await;
    assert_eq!(done["answer"], "one two");
    assert_eq!(done["answeredBy"], "a · 127.0.0.1");
}

/// The user can ask the same question again, and then the model must work again.
#[tokio::test]
async fn an_answer_that_arrived_does_not_come_again() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let rest = Arc::new(Notify::new());
    give_source(&a, rest.clone()).await;
    for _ in 0..2 {
        let (send, mut pieces) = mpsc::channel(10);
        let app = b.app.clone();
        let answer = tokio::spawn(async move { ask_computer(&app, prompt(), send).await });
        assert_eq!(pieces.recv().await.as_deref(), Some("one "));
        assert!(timeout(Duration::from_millis(300), pieces.recv()).await.is_err());
        rest.notify_one();
        assert_eq!(pieces.recv().await.as_deref(), Some("two"));
        answer.await.unwrap().unwrap();
        // The computer hears about the arrival a moment later.
        sleep(Duration::from_millis(300)).await;
    }
}

#[tokio::test]
async fn a_removed_device_loses_all_its_connections() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = b.id();
    let fake = Fake::new(&world, &b).await;
    let records = Request::Records { after: None };
    // The key is still in the list, so the computer takes both connections.
    let first = fake.connect(&a).await;
    ask(&first, &records, REPLY_LIMIT).await.unwrap();
    let second = fake.connect(&a).await;
    ask(&second, &records, REPLY_LIMIT).await.unwrap();

    a.call("devices.remove", json!({ "deviceId": id })).await.unwrap();
    until("the end of the second connection", || second.close_reason().is_some()).await;
    note(&a, "secret", "written after the removal");
    for connection in [&second, &first] {
        if let Ok((Reply::Records { page }, _)) = ask(connection, &records, REPLY_LIMIT).await {
            let ids: Vec<_> = page.records.iter().map(|record| record.id.as_str()).collect();
            assert!(!ids.contains(&"secret"), "the removed device got the new record");
            panic!("the removed device still gets records");
        }
    }
}

/// Two connections to a device that stopped are both dead. Each silent one costs a question some seconds, so only the
/// newest one counts.
#[tokio::test]
async fn an_older_connection_does_not_replace_a_closed_one() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = b.id();
    let fake = Fake::new(&world, &b).await;
    let first = fake.connect(&a).await;
    ask(&first, &Request::Status, REPLY_LIMIT).await.unwrap();
    let second = fake.connect(&a).await;
    ask(&second, &Request::Status, REPLY_LIMIT).await.unwrap();
    let engine = engine(&a.app).unwrap();
    assert!(engine.is_connected(&id));
    second.close(0u32.into(), b"");
    until("the end of the newest connection", || !engine.is_connected(&id)).await;
    assert!(first.close_reason().is_none());
}

#[tokio::test]
async fn a_book_record_with_a_wrong_id_does_not_download_the_file_again_and_again() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (file, _) = add_book(&a, 100_000);
    a.app.delete("book", &file[..32]).unwrap();
    let record = BookRecord {
        title: "Book".into(),
        file: file.clone(),
        ..BookRecord::default()
    };
    a.app.put("book", "0123456789abcdef0123456789abcdef", &record).unwrap();
    let mut events = b.app.subscribe();
    for _ in 0..3 {
        sync(&a).await;
        sleep(Duration::from_millis(700)).await;
    }
    // Each finished download tells the interface about the kind "book" one time.
    let mut downloads = 0;
    while let Ok(event) = events.try_recv() {
        downloads += usize::from(event.name == "records.changed" && event.data["kinds"] == json!(["book"]));
    }
    // One event is for the record and one is for the file.
    assert!(downloads <= 2, "the file arrived {} times", downloads - 1);
}

// ---- A computer that comes back ----

fn online(from: &Device, id: &str) -> bool {
    engine(&from.app).is_some_and(|engine| engine.is_connected(id))
}

/// Waits up to `seconds`. The regular exchange after 30 seconds must not be the reason for a success.
async fn soon(what: &str, seconds: u64, check: impl Fn() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed().as_secs() < seconds, "{what} did not come soon");
        sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_failed_exchange_runs_again_while_the_device_is_there() {
    let world = World::new();
    let (mut a, b) = pair(&world).await;
    let id = a.id();
    let fake = Fake::new(&world, &a).await;
    let connection = fake.connect(&b).await;
    soon("the connection", 5, || online(&b, &id)).await;
    // The computer starts again, but it cannot find the phone. Only the phone can connect.
    let address = fake.network.join(engine(&b.app).unwrap().endpoint.id().to_string());
    std::fs::remove_file(address).unwrap();
    world.restart(&mut a).await;
    soon("the start", 5, || engine(&a.app).is_some()).await;
    note(&b, "question", 1);
    // The old connection ends in the middle of the exchange.
    let _ = connection.accept_bi().await.unwrap();
    connection.close(0u32.into(), b"");
    soon("the question", 5, || a.notes() == ["question"]).await;
}

#[tokio::test]
async fn a_start_does_not_need_the_first_try() {
    let world = World::new();
    let (mut a, b) = pair(&world).await;
    let id = a.id();
    a.app.close().await;
    soon("the end of the connection", 5, || !online(&b, &id)).await;
    // The devices cannot find each other directly after the start, as on a very busy computer.
    let address = |device: &Device| {
        let key = engine(&device.app).unwrap().endpoint.id().to_string();
        world.directory.path().join("network").join(key)
    };
    let hidden = world.directory.path().join("hidden");
    std::fs::rename(address(&b), &hidden).unwrap();
    world.restart(&mut a).await;
    soon("the start", 5, || engine(&a.app).is_some()).await;
    std::fs::remove_file(address(&a)).unwrap();
    note(&b, "question", 1);
    sleep(Duration::from_secs(8)).await;
    std::fs::rename(&hidden, address(&b)).unwrap();
    soon("the question", 12, || a.notes() == ["question"]).await;
}

#[tokio::test]
async fn a_new_connection_ends_the_wait_for_the_old_one() {
    let world = World::new();
    let (mut a, b) = pair(&world).await;
    let id = a.id();
    // This connection stays open, but nobody answers. The app of the computer stopped without a goodbye.
    let fake = Fake::new(&world, &a).await;
    let silent = fake.connect(&b).await;
    soon("the connection", 5, || online(&b, &id)).await;
    note(&b, "question", 1);
    // A dropped stream would be an answer, so all of them stay here.
    let mut waiting = vec![silent.accept_bi().await.unwrap()];
    waiting.push(silent.accept_bi().await.unwrap());
    // The phone now waits for the old connection. The computer starts again.
    world.restart(&mut a).await;
    soon("the question", 3, || a.notes() == ["question"]).await;
    note(&a, "answer", 1);
    soon("the answer", 7, || b.notes().len() == 2).await;
}

#[tokio::test]
async fn the_state_follows_the_connection() {
    let world = World::new();
    let (mut a, b) = pair(&world).await;
    let id = a.id();
    soon("the first sync", 5, || state(&b.app).status == Status::Idle).await;
    a.app.close().await;
    soon("the end of the connection", 3, || {
        state(&b.app).status == Status::Offline
    })
    .await;
    assert_eq!(sync(&b).await["status"], "offline");
    world.restart(&mut a).await;
    soon("the connection", 5, || online(&b, &id)).await;
    assert_ne!(state(&b.app).status, Status::Offline);
    soon("the state", 3, || state(&b.app).status == Status::Idle).await;
}

#[tokio::test]
async fn many_questions_wait_only_once_for_a_silent_computer() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = a.id();
    let fake = Fake::new(&world, &a).await;
    let _silent = fake.connect(&b).await;
    soon("the connection", 5, || online(&b, &id)).await;
    let start = Instant::now();
    let app = b.app.clone();
    let first = tokio::spawn(async move { computer_online(&app).await });
    sleep(Duration::from_secs(3)).await;
    // The interface asks again at an event. This must not start a new wait.
    assert_eq!(computer_online(&b.app).await, Computer::Offline);
    assert_eq!(first.await.unwrap(), Computer::Offline);
    assert_eq!(computer_online(&b.app).await, Computer::Offline);
    let time = start.elapsed();
    assert!(time < FIND_LIMIT + Duration::from_secs(1), "{time:?}");
}

#[tokio::test]
async fn a_device_that_is_refused_does_not_connect_again_and_again() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    // The computer does not know the phone any more, and the phone did not hear about it.
    engine(&a.app).unwrap().use_devices(Vec::new(), &a.id());
    let id = a.id();
    soon("the end of the connection", 5, || !online(&b, &id)).await;
    let peer = engine(&b.app).unwrap().all()[0].clone();
    let before = Instant::now();
    timeout(Duration::from_secs(20), engine(&b.app).unwrap().exchange(&peer, false))
        .await
        .unwrap();
    assert!(before.elapsed() < Duration::from_millis(900), "{:?}", before.elapsed());
    assert_eq!(state(&b.app).status, Status::Offline);
}

/// The interface asks for the way of a question again at each `sync.changed`, while the panel for questions is open.
#[tokio::test]
async fn a_computer_with_a_wrong_clock_does_not_start_an_endless_loop() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = a.id();
    let fake = Fake::new(&world, &a).await;
    let connection = fake.connect(&b).await;
    soon("the connection", 5, || online(&b, &id)).await;
    let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let requests = count.clone();
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            let reply = match read(&mut receive).await.unwrap() {
                Request::Records { .. } => {
                    requests.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Reply::Records {
                        page: Page {
                            records: vec![Record {
                                kind: "note".into(),
                                id: "1".into(),
                                clock: format!("{:013}-000000-a", now_ms() + 3_600_000),
                                deleted: false,
                                data: json!(1),
                                seq: 1,
                            }],
                            cursor: None,
                            more: false,
                        },
                    }
                }
                Request::Status => Reply::Status {
                    answers: true,
                    time: None,
                    offers: false,
                },
                _ => Reply::Done { name: String::new() },
            };
            write(&mut send, &reply).await.unwrap();
        }
    });
    assert_eq!(sync(&b).await["errorCode"], json!("clockAhead"));
    let before = count.load(std::sync::atomic::Ordering::Relaxed);
    // The same steps as `useRoute` in src/learn/Ask.tsx.
    let app = b.app.clone();
    let mut events = app.subscribe();
    let interface = async {
        loop {
            computer_online(&app).await;
            while events.recv().await.unwrap().name != "sync.changed" {}
            while events.try_recv().is_ok() {}
        }
    };
    let _ = timeout(Duration::from_secs(4), interface).await;
    let after = count.load(std::sync::atomic::Ordering::Relaxed) - before;
    assert!(after < 10, "{after} exchanges in 4 seconds");
}

// ---- A slow download ----

/// Answers all requests of the other device, but the records come after `delay`.
fn answer_late(connection: &Connection, delay: Duration) {
    let connection = connection.clone();
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            tokio::spawn(async move {
                let reply = match read(&mut receive).await.unwrap() {
                    Request::Records { .. } => {
                        sleep(delay).await;
                        Reply::Records {
                            page: Page {
                                records: vec![],
                                cursor: None,
                                more: false,
                            },
                        }
                    }
                    Request::Status => Reply::Status {
                        answers: false,
                        time: None,
                        offers: false,
                    },
                    _ => Reply::Done { name: String::new() },
                };
                let _ = write(&mut send, &reply).await;
            });
        }
    });
}

#[tokio::test]
async fn a_late_answer_does_not_stop_a_download() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (file, bytes) = add_book(&a, 7_000_000);
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    answer_late(&connection, REPLY_LIMIT + Duration::from_secs(2));

    // The phone reads the book slowly. The computer waits for the records of the phone during this time.
    let request = Request::Book { file, offset: 0 };
    let (_, mut stream) = ask(&connection, &request, REPLY_LIMIT).await.unwrap();
    let mut part = vec![0; 50_000];
    for _ in 0..bytes.len() / part.len() {
        stream.read_exact(&mut part).await.expect("the connection stays open");
        sleep(Duration::from_millis(100)).await;
    }
    assert!(connection.close_reason().is_none());
    let peer = engine(&a.app).unwrap().all()[0].clone();
    soon("the late answer", 5, || *lock(&peer.result) == Some(Ok(()))).await;
}

#[tokio::test]
async fn a_silent_device_loses_its_connection_without_a_download() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    answer_late(&connection, Duration::from_secs(60));
    timeout(REPLY_LIMIT + Duration::from_secs(3), connection.closed())
        .await
        .expect("the connection closes");
}

// ---- The network rests ----

async fn screen(device: &Device, screen: &str) {
    device.call("sync.screen", json!({ "screen": screen })).await.unwrap();
}

/// A new pair stays connected for some time. The hidden app ends that.
async fn rest_on_paper(device: &Device) {
    for name in ["hidden", "eink"] {
        screen(device, name).await;
        sleep(Duration::from_millis(500)).await;
        until("the rest", || rests(device)).await;
    }
}

/// The device has no connection, no open port and no work for the network.
fn rests(device: &Device) -> bool {
    engine(&device.app).is_none()
}

#[tokio::test]
async fn a_hidden_phone_sends_its_last_place_and_then_closes_its_network() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    screen(&b, "hidden").await;
    // The page saves the place at the same moment, so it can come after the command.
    b.app.put("progress", "book", &json!(1)).unwrap();
    until("the rest", || rests(&b)).await;
    assert_eq!(a.app.store().unwrap().get("progress", "book").unwrap(), Some(json!(1)));
    soon("the end of the connection", 5, || !connected(&a, &b)).await;

    note(&a, "new", 1);
    screen(&b, "normal").await;
    sync(&b).await;
    assert_eq!(b.notes(), ["new"]);
    sleep(SHORT + Duration::from_secs(1)).await;
    assert!(!rests(&b), "a normal screen keeps the connection");
}

#[tokio::test]
async fn a_hidden_phone_wakes_up_to_send_what_is_new() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    rest_on_paper(&b).await;
    b.app.put("progress", "book", &json!(1)).unwrap();
    // The same thread runs the task that sees the write.
    sleep(Duration::from_millis(100)).await;
    screen(&b, "hidden").await;
    let sent = || a.app.store().unwrap().get("progress", "book").unwrap() == Some(json!(1));
    soon("the place", 5, sent).await;
    until("the rest after it", || rests(&b)).await;
    screen(&b, "eink").await;
    until("the start", || !rests(&b)).await;
    until("the next rest", || rests(&b)).await;
    // Nothing is new, so the network stays closed.
    screen(&b, "hidden").await;
    sleep(Duration::from_millis(500)).await;
    assert!(rests(&b));
}

#[tokio::test]
async fn page_turns_on_electronic_paper_do_not_open_the_network() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    rest_on_paper(&b).await;
    for page in 0..4 {
        b.app.put("progress", "book", &json!(page)).unwrap();
        b.app.put("highlight", "one", &json!(page)).unwrap();
        sleep(Duration::from_millis(700)).await;
        assert!(rests(&b));
    }
    // The user of the reader asks something, and a computer must see it now.
    b.app.put("qa", "question", &json!(1)).unwrap();
    let has = |kind: &str, id: &str| a.app.store().unwrap().is_known(kind, id).unwrap();
    soon("the question and the place", 5, || {
        has("qa", "question") && has("progress", "book")
    })
    .await;
}

#[tokio::test]
async fn a_question_on_electronic_paper_opens_the_network() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    a.app.use_stand_ins(crate::StandIns {
        programs: Some(std::path::PathBuf::from("/nothing")),
        ..(*a.app.stand_ins()).clone()
    });
    rest_on_paper(&b).await;
    assert_eq!(computer_online(&b.app).await, Computer::NoSource("a".into()));

    rest_on_paper(&b).await;
    let offer = b.call("ai.remote", json!({})).await.unwrap();
    assert_eq!(
        offer,
        json!({
            "claude": false, "codex": false, "agy": false, "recent": [],
            "models": { "claude": [], "codex": [], "agy": [] },
        })
    );
}

#[tokio::test]
async fn a_phone_prefers_a_computer_that_offers_models() {
    let world = World::new();
    let (old_computer, phone) = pair(&world).await;
    let new_computer = world.device("new", true);
    new_computer.app.use_stand_ins(crate::StandIns {
        programs: Some(std::path::PathBuf::from("/nothing")),
        ..(*new_computer.app.stand_ins()).clone()
    });
    let api = json!({ "type": "openai", "baseUrl": "http://127.0.0.1:9/v1", "model": "m" });
    new_computer
        .call("ai.select", json!({ "source": api, "key": "secret" }))
        .await
        .unwrap();
    world.join(&new_computer, &phone).await;
    until("the new computer connects", || connected(&phone, &new_computer)).await;

    // Replace the first computer with a fake older app that answers Status without `offers` and rejects Offer.
    let old_id = old_computer.id();
    let fake = Fake::new(&world, &old_computer).await;
    let connection = fake.connect(&phone).await;
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            tokio::spawn(async move {
                let body = match read(&mut receive).await {
                    Ok(Request::Status) => json!({ "type": "status", "answers": true }),
                    Ok(Request::Offer) => json!({ "type": "failed", "code": "badMessage" }),
                    _ => json!({ "type": "done", "name": "" }),
                };
                raw(&mut send, json!({ "version": protocol::VERSION, "body": body })).await;
            });
        }
    });
    until("the old computer connects", || {
        engine(&phone.app).is_some_and(|engine| engine.is_connected(&old_id))
    })
    .await;

    assert_eq!(computer_online(&phone.app).await, Computer::Answers("new".into()));
    let offer = phone.call("ai.remote", json!({})).await.unwrap();
    assert_eq!(offer["selected"], api);
}

#[tokio::test]
async fn a_download_ends_before_the_network_rests() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (file, bytes) = add_book(&a, 30_000_000);
    until("the record of the book", || {
        b.app.store().unwrap().is_known("book", &file[..32]).unwrap()
    })
    .await;
    screen(&b, "hidden").await;
    until("the rest", || rests(&b)).await;
    assert!(content(&b, &file) == Some(bytes), "the book is complete");
}

/// A computer asks every 30 seconds. On a phone that sleeps between the questions, that was enough to stay connected all
/// night.
#[tokio::test]
async fn questions_of_a_computer_do_not_keep_a_hidden_phone_awake() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let connection = engine(&a.app).unwrap().all()[0].live().unwrap();
    screen(&b, "hidden").await;
    let questions = async {
        while ask(&connection, &Request::Status, REPLY_LIMIT).await.is_ok() {
            sleep(Duration::from_secs(1)).await;
        }
    };
    timeout(SHORT + Duration::from_secs(5), questions)
        .await
        .expect("the phone closes its network");
    until("the rest", || rests(&b)).await;
}

#[tokio::test]
async fn a_hidden_phone_does_not_look_for_a_computer_that_is_off() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let id = a.id();
    a.app.close().await;
    until("the end of the connection", || !online(&b, &id)).await;
    // The start of the app looks for the computer again and again, for about 15 seconds.
    engine(&b.app).unwrap().start_exchange(true);
    sleep(Duration::from_secs(4)).await;
    screen(&b, "hidden").await;
    soon("the rest", 8, || rests(&b)).await;
}

#[tokio::test]
async fn a_download_stops_when_the_screen_goes_off_and_continues_later() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let (file, bytes) = add_book(&a, 60_000_000);
    let part = file_path(&b.app, &file).unwrap().with_extension(books::PART);
    until("the start of the download", || part.metadata().is_ok_and(|part| part.len() > 0)).await;
    b.app.set_screen_off(true);
    soon("the rest", 2, || rests(&b)).await;
    assert!(content(&b, &file).is_none(), "the download did not end before");
    timeout(Duration::from_secs(5), b.app.background_work())
        .await
        .expect("the device can sleep");
    sleep(SHORT).await;
    assert!(rests(&b));
    b.app.set_screen_off(false);
    soon("the book", 15, || content(&b, &file).as_ref() == Some(&bytes)).await;
}

/// The phone has its own API. It must not ask that one only because the lock closed the network.
#[tokio::test]
async fn the_computer_still_answers_after_the_screen_goes_off() {
    for has_text in [true, false] {
        let world = World::new();
        let (a, b) = pair(&world).await;
        let go_on = Arc::new(Notify::new());
        give_source(&a, go_on.clone()).await;
        give_source(&b, Arc::new(Notify::new())).await;
        for device in [&a, &b] {
            let mut stand_ins = (*device.app.stand_ins()).clone();
            stand_ins.queue_wait = Some(Duration::from_millis(200));
            device.app.use_stand_ins(stand_ins);
        }
        b.call("ai.ask", json!({ "question": "Why?" })).await.unwrap();
        if has_text {
            until_text(&b).await;
        }
        b.app.set_foreground(false);
        b.app.set_screen_off(true);
        until_status(&b, "queued").await;
        sleep(Duration::from_secs(2)).await;
        until_status(&b, "queued").await;
        // `a` has the question now, and continues its answer.
        go_on.notify_one();
        until_status(&a, "done").await;
        assert!(rests(&b));
        b.app.set_screen_off(false);
        if has_text {
            // A notification turned the screen on. The user does not open the app yet.
            sleep(rest::BACK + Duration::from_secs(2)).await;
            until_status(&b, "queued").await;
            assert!(rests(&b));
        }
        b.app.set_foreground(true);
        let end = until_status(&b, "done").await;
        assert_eq!(end["answeredBy"], "a · 127.0.0.1");
    }
}

/// A computer that changes something all the time does not keep the network of a hidden app open.
#[tokio::test]
async fn changes_of_a_computer_do_not_keep_a_hidden_phone_awake() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    b.app.set_foreground(false);
    let start = Instant::now();
    while !rests(&b) {
        assert!(start.elapsed() < SHORT * 3, "the network stays open");
        note(&a, "new", start.elapsed().as_millis() as u64);
        sleep(Duration::from_secs(1)).await;
    }
}

#[tokio::test]
async fn the_last_place_arrives_after_the_screen_is_off() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let place = || a.app.store().unwrap().get("progress", "book").unwrap();
    rest_on_paper(&b).await;
    b.app.put("progress", "book", &json!(1)).unwrap();
    sleep(Duration::from_millis(100)).await;
    b.app.set_screen_off(true);
    soon("the place", 4, || place() == Some(json!(1))).await;
    soon("the rest", 4, || rests(&b)).await;
    // The page can save the place a moment later.
    b.app.put("progress", "book", &json!(2)).unwrap();
    soon("the second place", 4, || place() == Some(json!(2))).await;
    soon("the second rest", 4, || rests(&b)).await;
}

#[tokio::test]
async fn a_device_without_a_book_is_not_asked_again_and_again() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let file = "a".repeat(64);
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut send, mut receive)) = connection.accept_bi().await {
            let reply = match read(&mut receive).await {
                Ok(Request::Book { .. }) => {
                    count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    json!({ "type": "failed", "code": "noBook" })
                }
                Ok(Request::Records { .. }) => {
                    json!({ "type": "records", "page": { "records": [], "cursor": null, "more": false } })
                }
                _ => json!({ "type": "done", "name": "" }),
            };
            raw(&mut send, json!({ "version": protocol::VERSION, "body": reply })).await;
        }
    });
    put_book(&a, &file);
    let asks = || asked.load(std::sync::atomic::Ordering::Relaxed);
    for _ in 0..4 {
        sync(&a).await;
        sleep(Duration::from_millis(300)).await;
    }
    assert_eq!(asks(), 1);
    // The user opens the book, so the answer of a moment ago does not count.
    look_for_books(&a.app);
    until("the next question", || asks() >= 2).await;
    // The other device can get the book at any moment, so the next exchange asks too.
    let before = asks();
    sync(&a).await;
    until("one more question", || asks() > before).await;
}

#[tokio::test]
async fn a_computer_never_rests() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    screen(&a, "hidden").await;
    sleep(SHORT + Duration::from_secs(1)).await;
    assert!(!rests(&a) && connected(&a, &b));
}

// ---- The background, as the system reports it ----

#[tokio::test]
async fn a_phone_in_the_background_has_no_connection_until_it_comes_back() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    b.app.set_foreground(false);
    let app = b.app.clone();
    let end = tokio::spawn(async move { app.background_work().await });
    // The interface saves the reading place at the moment when the app leaves the screen.
    note(&b, "last", 1);
    timeout(Duration::from_secs(20), end)
        .await
        .expect("the work ends")
        .unwrap();
    assert!(rests(&b));
    assert_eq!(a.notes(), ["last"]);
    soon("the end of the connection", 5, || !connected(&a, &b)).await;
    // The interface reports the same later. This does not open the network.
    screen(&b, "hidden").await;
    screen(&b, "normal").await;
    note(&a, "from a", 1);
    sleep(Duration::from_millis(500)).await;
    assert!(rests(&b) && b.notes() == ["last"]);

    // No command is necessary after the return.
    b.app.set_foreground(true);
    until("the sync", || b.notes().len() == 2).await;

    // It works again, and the app can close during a pause.
    b.app.set_foreground(false);
    until("the second pause", || rests(&b)).await;
    timeout(Duration::from_secs(1), b.app.close())
        .await
        .expect("the app closes");
}

#[tokio::test]
async fn a_short_look_at_another_app_keeps_the_connection() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let connection = engine(&b.app).unwrap().all()[0].live().unwrap();
    b.app.set_foreground(false);
    let half = Duration::from_millis(500);
    assert!(timeout(half, b.app.background_work()).await.is_err());
    b.app.set_foreground(true);
    // The system does not have to keep an app awake that is on the screen.
    timeout(half, b.app.background_work()).await.expect("the wait ends");
    sleep(SHORT + Duration::from_secs(1)).await;
    assert!(connection.close_reason().is_none() && connected(&a, &b));
}

#[tokio::test]
async fn an_app_without_other_devices_has_no_work_in_the_background() {
    let world = World::new();
    let b = world.device("b", false);
    b.app.set_foreground(false);
    timeout(Duration::from_millis(500), b.app.background_work())
        .await
        .expect("the wait ends");
}

#[tokio::test]
async fn the_pause_waits_for_the_answer_to_a_question() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let rest = Arc::new(Notify::new());
    give_source(&a, rest.clone()).await;
    let (send, mut pieces) = mpsc::channel(10);
    let app = b.app.clone();
    let answer = tokio::spawn(async move { ask_computer(&app, prompt(), send).await });
    assert_eq!(pieces.recv().await.as_deref(), Some("one "));
    b.app.set_foreground(false);
    sleep(SHORT + Duration::from_secs(1)).await;
    assert!(!rests(&b));
    rest.notify_one();
    assert_eq!(pieces.recv().await.as_deref(), Some("two"));
    answer.await.unwrap().unwrap();
    until("the pause", || rests(&b)).await;
}

fn relay_status(device: &Device) -> impl Future<Output = Value> {
    let app = device.app.clone();
    async move { app.call("devices.relay", json!({})).await.unwrap()["status"].clone() }
}

/// Makes the devices unreachable in the usual ways.
fn hide_all(world: &World) {
    let network = world.directory.path().join("network");
    for entry in std::fs::read_dir(network).unwrap() {
        std::fs::remove_file(entry.unwrap().path()).unwrap();
    }
}

#[tokio::test]
async fn the_backup_relay_connects_devices_when_the_other_ways_fail() {
    let relay = syncthing::tests::TestRelay::new().await;
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    assert_eq!(relay_status(&a).await, "off");
    let set = a
        .call("devices.setRelay", json!({ "address": relay.address }))
        .await
        .unwrap();
    assert_eq!(set["address"], relay.address);
    for _ in 0..500 {
        if relay_status(&a).await == "ready" {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(relay_status(&a).await, "ready");
    until("the address", || devices::backup_address(&b.app, &a.id()).is_some()).await;
    // The usual way still works, so nothing uses the relay.
    assert_eq!(relay.sessions(), 0);

    b.app.close().await;
    hide_all(&world);
    world.start_again(&mut b).await;
    until("the first engine", || engine(&b.app).is_some()).await;
    hide_all(&world);
    until("the connection", || connected(&b, &a)).await;
    assert_eq!(relay.sessions(), 1);
    note(&a, "through the relay", 1);
    until("the note", || b.notes() == ["through the relay"]).await;

    a.call("devices.setRelay", json!({ "address": null })).await.unwrap();
    assert_eq!(relay_status(&a).await, "off");
    assert!(devices::backup_address(&a.app, &a.id()).is_none());
}

#[tokio::test]
async fn only_a_connected_computer_takes_a_correct_relay() {
    let world = World::new();
    let alone = world.device("alone", true);
    let relay = syncthing::tests::TestRelay::new().await;
    let address = json!({ "address": relay.address });
    assert_eq!(alone.error("devices.setRelay", address.clone()).await, "noDevices");
    let (a, b) = pair(&world).await;
    assert_eq!(b.error("devices.setRelay", address).await, "notComputer");
    let wrong = json!({ "address": "https://relay.example" });
    assert_eq!(a.error("devices.setRelay", wrong).await, "badRelay");
    assert_eq!(relay_status(&a).await, "off");
}

// ---- Shared API services ----

const SERVICE: &str = "ai.openai.https://api.example.com";

fn api(model: &str) -> Value {
    json!({ "type": "openai", "baseUrl": "https://api.example.com/v1", "model": model })
}

async fn save_api(device: &Device, model: &str, key: &str) {
    let choice = json!({ "source": api(model), "key": key, "share": true });
    device.call("ai.select", choice).await.unwrap();
}

/// Waits until the device has this model and this key.
async fn until_shared(device: &Device, model: &str, key: &str) {
    let has_it = async || {
        let sources = device.call("ai.sources", json!({})).await.unwrap();
        let saved = device.app.secrets().unwrap().get(SERVICE).await.unwrap();
        sources["recent"].as_array().unwrap().contains(&api(model)) && saved.as_deref() == Some(key)
    };
    let wait = async {
        while !has_it().await {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(20), wait)
        .await
        .expect("the shared service");
}

async fn until_deleted(device: &Device) {
    let wait = async {
        while device.app.secrets().unwrap().get(SERVICE).await.unwrap().is_some() {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(20), wait)
        .await
        .expect("the end of the key");
}

#[tokio::test]
async fn an_api_service_goes_to_the_other_devices_with_its_key() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    save_api(&b, "small", "key-1").await;
    until_shared(&a, "small", "key-1").await;
    // The user did not choose it on this device.
    let sources = a.call("ai.sources", json!({})).await.unwrap();
    assert_eq!(sources["selected"], Value::Null);
    let record = a.app.store().unwrap().get::<Value>("aiService", SERVICE).unwrap();
    assert!(!record.unwrap().to_string().contains("key-1"));

    // A new model and a new key also reach a device that uses the service.
    a.call("ai.select", json!({ "source": api("small") })).await.unwrap();
    save_api(&b, "large", "key-2").await;
    until_shared(&a, "large", "key-2").await;
    let sources = a.call("ai.sources", json!({})).await.unwrap();
    assert_eq!(sources["selected"], api("large"));

    // Without a new key, only the model changes.
    save_api(&a, "huge", "").await;
    until_shared(&b, "huge", "key-2").await;

    a.call("ai.deleteKey", json!({ "id": SERVICE })).await.unwrap();
    until_deleted(&b).await;
    let sources = b.call("ai.sources", json!({})).await.unwrap();
    assert_eq!((&sources["selected"], &sources["recent"]), (&Value::Null, &json!([])));

    // The user can save it again.
    save_api(&b, "small", "key-3").await;
    until_shared(&a, "small", "key-3").await;
}

#[tokio::test]
async fn a_device_gets_a_service_after_it_was_offline() {
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    b.app.close().await;
    save_api(&a, "small", "key-1").await;
    world.start_again(&mut b).await;
    until_shared(&b, "small", "key-1").await;
}

#[tokio::test]
async fn a_device_gives_only_the_shared_key_of_the_right_stamp() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    save_api(&a, "small", "key-1").await;
    let record = a.app.store().unwrap().get::<Value>("aiService", SERVICE).unwrap();
    let stamp = record.unwrap()["key"].as_str().unwrap().to_string();
    let fake = Fake::new(&world, &b).await;
    let connection = fake.connect(&a).await;
    let ask_key = async |id: &str, stamp: &str| {
        let (id, stamp) = (id.into(), stamp.into());
        match ask(&connection, &Request::Key { id, stamp }, REPLY_LIMIT).await {
            Ok((Reply::Key { key }, _)) => key,
            _ => panic!("another reply"),
        }
    };
    assert_eq!(ask_key(SERVICE, &stamp).await.as_deref(), Some("key-1"));
    assert_eq!(ask_key(SERVICE, "other").await, None);
    // The key of the device itself is in the same key store.
    assert!(a.app.secrets().unwrap().get("session").await.unwrap().is_some());
    assert_eq!(ask_key("session", &stamp).await, None);
}

#[tokio::test]
async fn a_save_without_a_key_does_not_bring_an_old_key_back() {
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    save_api(&a, "small", "key-1").await;
    until_shared(&b, "small", "key-1").await;
    b.app.close().await;
    save_api(&a, "small", "key-2").await;
    a.app.close().await;

    // This device does not know the new key yet.
    let mut a = a;
    world.start_again(&mut b).await;
    save_api(&b, "large", "").await;
    world.start_again(&mut a).await;
    until_shared(&a, "large", "key-2").await;
    until_shared(&b, "large", "key-2").await;
}

#[tokio::test]
async fn the_interface_hears_about_a_key_that_arrives_after_its_service() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    let mut events = b.app.subscribe();
    let source = json!({ "type": "openai", "baseUrl": "http://192.168.1.2/v1", "model": "m" });
    a.call("ai.select", json!({ "source": source, "key": "key-1" }))
        .await
        .unwrap();
    let hears = async {
        loop {
            if events.recv().await.unwrap().name == "ai.selected" {
                let sources = b.call("ai.sources", json!({})).await.unwrap();
                if sources["keys"][0]["name"] == "192.168.1.2" {
                    return;
                }
            }
        }
    };
    timeout(Duration::from_secs(20), hears)
        .await
        .expect("the event of the key");
}

// ---- Shared speech keys ----

const VOICE: &str = "voice.tencent";

async fn voice(device: &Device) -> Value {
    device.call("ai.voice", json!({})).await.unwrap()
}

/// Synthetic credentials of a provider that needs three values.
async fn save_voice(device: &Device, key: &str) {
    let change = json!({ "enabled": true, "provider": "tencent", "appId": "123456", "accessId": "demoId", "key": key });
    device.call("ai.setVoice", change).await.unwrap();
}

/// Waits until the device has the complete credentials with this key, or none.
async fn until_voice(device: &Device, key: Option<&str>) {
    let wanted = key.map(|key| json!({ "app": "123456", "access": "demoId", "secret": key }));
    let saved = async || {
        let text = device.app.secrets().unwrap().get(VOICE).await.unwrap();
        text.map(|text| serde_json::from_str::<Value>(&text).unwrap())
    };
    let wait = async {
        while saved().await != wanted {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(20), wait).await.expect("the speech key");
}

#[tokio::test]
async fn a_speech_key_goes_to_the_other_devices() {
    let world = World::new();
    let (a, b) = pair(&world).await;
    save_voice(&a, "key-1").await;
    until_voice(&b, Some("key-1")).await;
    // The phone shows the service that is ready, but only its user turns the microphone on.
    let ready = json!({ "enabled": false, "provider": "tencent", "hasKey": true, "shared": true, "chosen": false });
    until_state(&b, &ready).await;
    let record = b.app.store().unwrap().get::<Value>("voiceKey", VOICE).unwrap();
    let record = record.unwrap().to_string();
    assert!(!record.contains("key-1") && !record.contains("demoId"));

    save_voice(&b, "key-2").await;
    until_voice(&a, Some("key-2")).await;

    let delete = json!({ "enabled": true, "provider": "tencent", "deleteKey": true });
    a.call("ai.setVoice", delete).await.unwrap();
    until_voice(&b, None).await;
    let gone = json!({ "enabled": true, "provider": "tencent", "hasKey": false, "shared": false, "chosen": true });
    until_state(&b, &gone).await;

    // The user can save it again.
    save_voice(&b, "key-3").await;
    until_voice(&a, Some("key-3")).await;
}

async fn until_state(device: &Device, wanted: &Value) {
    let wait = async {
        while voice(device).await != *wanted {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(20), wait)
        .await
        .expect("the speech settings");
}

#[tokio::test]
async fn an_offline_device_gets_the_last_speech_key_and_the_interface_hears_about_it() {
    let world = World::new();
    let (a, mut b) = pair(&world).await;
    save_voice(&a, "key-1").await;
    until_voice(&b, Some("key-1")).await;
    b.app.close().await;
    save_voice(&a, "key-2").await;
    world.start_again(&mut b).await;
    until_voice(&b, Some("key-2")).await;

    // Each event comes after the change of the key store, so the last one shows the end of the key.
    let mut events = b.app.subscribe();
    let delete = json!({ "enabled": true, "provider": "tencent", "deleteKey": true });
    a.call("ai.setVoice", delete).await.unwrap();
    let hears = async {
        loop {
            let event = events.recv().await.unwrap();
            if event.name == "records.changed"
                && event.data["kinds"].as_array().unwrap().contains(&json!("voiceKey"))
                && voice(&b).await["hasKey"] == false
            {
                return;
            }
        }
    };
    timeout(Duration::from_secs(20), hears)
        .await
        .expect("the event of the key");
}
