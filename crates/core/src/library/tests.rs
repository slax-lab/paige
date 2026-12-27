use super::*;
use crate::Config;
use crate::devices::open_for_test;

struct Shelf {
    app: App,
    _dir: tempfile::TempDir,
}

fn shelf() -> Shelf {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: dir.path().into(),
        device_name: "Test".into(),
        computer: true,
        key_store: false,
    })
    .unwrap();
    open_for_test(&app).unwrap();
    Shelf { app, _dir: dir }
}

impl Shelf {
    async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.app.call(name, args).await
    }

    /// Adds a book with its file, without the EPUB reader.
    fn add(&self, letter: char) -> String {
        let file = letter.to_string().repeat(64);
        let path = file_path(&self.app, &file).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "epub").unwrap();
        self.record(&file)
    }

    fn record(&self, file: &str) -> String {
        let id = file[..32].to_string();
        let record = BookRecord {
            title: format!("Book {}", &file[..1]),
            file: file.into(),
            added_at: 1,
            ..BookRecord::default()
        };
        self.app.put("book", &id, &record).unwrap();
        id
    }

    async fn list(&self) -> Vec<Value> {
        self.call("library.list", json!({}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .clone()
    }

    fn files(&self) -> usize {
        std::fs::read_dir(self.app.library_directory().unwrap().join("books"))
            .unwrap()
            .count()
    }
}

#[tokio::test]
async fn lists_books_with_progress() {
    let shelf = shelf();
    let id = shelf.add('a');
    shelf
        .app
        .put("progress", &id, &json!({"progress": 0.5, "openedAt": 7}))
        .unwrap();
    let books = shelf.list().await;
    assert_eq!(books.len(), 1);
    assert_eq!(books[0]["progress"], 0.5);
    assert_eq!(books[0]["openedAt"], 7);
    assert_eq!(books[0]["ready"], true);
}

#[tokio::test]
async fn a_book_without_its_file_is_not_ready() {
    let shelf = shelf();
    let id = shelf.record(&"b".repeat(64));
    let mut record: BookRecord = shelf.app.store().unwrap().get("book", &id).unwrap().unwrap();
    record.cover = Some("images/cover.jpg".into());
    shelf.app.put("book", &id, &record).unwrap();
    let books = shelf.list().await;
    assert_eq!(books[0]["ready"], false);
    assert_eq!(books[0].get("cover"), None, "the cover is in the file that is not here");
}

#[tokio::test]
async fn a_wrong_file_name_from_another_device_is_not_a_path() {
    let shelf = shelf();
    shelf.record(&format!("{}{}", "../".repeat(11), "x".repeat(31)));
    assert_eq!(shelf.list().await[0]["ready"], false);
    assert!(file_path(&shelf.app, "../../secret").is_err());
}

#[tokio::test]
async fn updates_only_the_given_fields() {
    let shelf = shelf();
    let id = shelf.add('a');
    let group = shelf
        .call("library.saveGroup", json!({"name": " 小说 "}))
        .await
        .unwrap();
    assert_eq!(group["name"], "小说");
    let book = shelf
        .call(
            "library.update",
            json!({"id": id, "title": " 呐喊 ", "groupId": group["id"]}),
        )
        .await
        .unwrap();
    assert_eq!((&book["title"], &book["groupId"]), (&json!("呐喊"), &group["id"]));
    let book = shelf
        .call("library.update", json!({"id": id, "author": "鲁迅"}))
        .await
        .unwrap();
    assert_eq!((&book["title"], &book["groupId"]), (&json!("呐喊"), &group["id"]));
    let book = shelf
        .call("library.update", json!({"id": id, "groupId": null}))
        .await
        .unwrap();
    assert_eq!(book.get("groupId"), None);

    let error = shelf
        .call("library.update", json!({"id": id, "title": "  "}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "emptyName");
    let error = shelf
        .call("library.update", json!({"id": id, "groupId": "x"}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "notFound");
    let error = shelf.call("library.update", json!({"id": "x"})).await.unwrap_err();
    assert_eq!(error.code, "notFound");
}

async fn pin(shelf: &Shelf, id: &str, pinned: bool) -> Result<Value> {
    shelf.call("library.update", json!({"id": id, "pinned": pinned})).await
}

async fn pinned(shelf: &Shelf) -> Vec<String> {
    let books = shelf.list().await.into_iter();
    books
        .filter(|book| book.get("pinnedAt").is_some())
        .map(|book| book["id"].as_str().unwrap()[..1].to_string())
        .collect()
}

#[tokio::test]
async fn pins_at_most_five_books() {
    let shelf = shelf();
    let ids: Vec<String> = "abcdef".chars().map(|letter| shelf.add(letter)).collect();
    for id in &ids[..5] {
        assert!(pin(&shelf, id, true).await.unwrap()["pinnedAt"].is_u64());
    }
    let error = shelf
        .call("library.update", json!({"id": ids[5], "title": "New", "pinned": true}))
        .await
        .unwrap_err();
    assert_eq!(error.code, "tooManyPins");
    assert_eq!(
        shelf.list().await[5]["title"],
        "Book f",
        "nothing of the update is saved"
    );
    assert_eq!(pinned(&shelf).await, ["a", "b", "c", "d", "e"]);

    let before = shelf.list().await[0]["pinnedAt"].clone();
    let again = pin(&shelf, &ids[0], true).await.unwrap();
    assert_eq!(again["pinnedAt"], before, "a pinned book keeps the time of its first pin");
    let renamed = shelf
        .call("library.update", json!({"id": ids[0], "title": "New"}))
        .await
        .unwrap();
    assert_eq!(renamed["pinnedAt"], before, "another change keeps the pin");

    assert_eq!(pin(&shelf, &ids[0], false).await.unwrap().get("pinnedAt"), None);
    pin(&shelf, &ids[5], true).await.unwrap();
    assert_eq!(pinned(&shelf).await, ["b", "c", "d", "e", "f"]);
    shelf.call("library.delete", json!({"ids": [ids[1]]})).await.unwrap();
    pin(&shelf, &ids[0], true).await.unwrap();
    assert_eq!(pin(&shelf, "x", true).await.unwrap_err().code, "notFound");
}

#[tokio::test]
async fn devices_that_pin_too_many_books_together_show_the_same_five() {
    let (a, b) = (shelf(), shelf());
    let ids: Vec<String> = "abcdef".chars().map(|letter| a.add(letter)).collect();
    b.app.merge(a.app.store().unwrap().changes(0, 100).unwrap()).unwrap();
    // The pins of `a` are older than the pins of `b`.
    for (index, id) in ids.iter().enumerate() {
        let app = if index < 3 { &a.app } else { &b.app };
        let mut record: BookRecord = app.store().unwrap().get("book", id).unwrap().unwrap();
        record.pinned_at = Some(index as u64 + 1);
        app.put("book", id, &record).unwrap();
    }
    a.app.merge(b.app.store().unwrap().changes(0, 100).unwrap()).unwrap();
    b.app.merge(a.app.store().unwrap().changes(0, 100).unwrap()).unwrap();
    for shelf in [&a, &b] {
        assert_eq!(pinned(shelf).await, ["b", "c", "d", "e", "f"]);
    }
    pin(&a, &ids[5], false).await.unwrap();
    assert_eq!(
        pinned(&a).await,
        ["b", "c", "d", "e"],
        "the hidden pin does not come back"
    );
}

#[tokio::test]
async fn deletes_everything_of_a_book_and_nothing_of_another_book() {
    let shelf = shelf();
    let (gone, kept) = (shelf.add('a'), shelf.add('b'));
    for id in [&gone, &kept] {
        shelf.app.put("progress", id, &json!({"progress": 0.1})).unwrap();
        shelf
            .app
            .put("cover", id, &json!({"type": "image/png", "data": ""}))
            .unwrap();
        for kind in PARTS {
            shelf
                .app
                .put(kind, &format!("{kind}-{id}"), &json!({"bookId": id}))
                .unwrap();
        }
    }
    let before = shelf.app.store().unwrap().changes(0, 100).unwrap().last().unwrap().seq;
    shelf
        .call("library.delete", json!({"ids": [gone, "unknown"], "everything": true}))
        .await
        .unwrap();

    let store = shelf.app.store().unwrap();
    let changes = store.changes(before, 100).unwrap();
    assert_eq!(
        changes.len(),
        PARTS.len() + 4,
        "one deleted record for each part, for the other devices"
    );
    assert!(changes.iter().all(|record| record.deleted));
    assert_eq!(changes.last().unwrap().kind, "book");
    for kind in PARTS.into_iter().chain(["progress", "cover", "book"]) {
        assert_eq!(store.list::<Value>(kind).unwrap().len(), 1, "{kind}");
    }
    assert_eq!(shelf.files(), 1);
    assert_eq!(shelf.list().await[0]["id"], *kept);
}

#[tokio::test]
async fn a_deleted_book_leaves_its_records_and_comes_back_with_them() {
    let (a, b) = (shelf(), shelf());
    let bytes = crate::book::tests::titled("Kept");
    let id = a.app.import("a.epub", bytes.clone()).await.unwrap()["id"].clone();
    let id = id.as_str().unwrap();
    let group = a.call("library.saveGroup", json!({"name": "小说"})).await.unwrap();
    let update = json!({"id": id, "title": "我的书名", "author": "我", "groupId": group["id"], "pinned": true});
    a.call("library.update", update).await.unwrap();
    a.app.put("progress", id, &json!({"progress": 0.4})).unwrap();
    for kind in PARTS {
        a.app.put(kind, &format!("{kind}-1"), &json!({"bookId": id})).unwrap();
    }
    let sync = |from: &Shelf, to: &Shelf| {
        to.app
            .merge(from.app.store().unwrap().changes(0, 100).unwrap())
            .unwrap()
    };
    sync(&a, &b);
    assert_eq!(a.call("library.deleted", json!({})).await.unwrap(), json!([]));

    // Twice the same ID, and a second call for a deleted book, change nothing more.
    a.call("library.delete", json!({"ids": [id, id]})).await.unwrap();
    a.call("library.delete", json!({"ids": [id]})).await.unwrap();
    sync(&a, &b);
    let gone = json!([{"id": id, "title": "我的书名", "author": "我"}]);
    for device in [&a, &b] {
        assert!(device.list().await.is_empty());
        assert_eq!(device.call("library.deleted", json!({})).await.unwrap(), gone);
        let store = device.app.store().unwrap();
        for kind in PARTS.into_iter().chain(["progress"]) {
            assert_eq!(store.list::<Value>(kind).unwrap().len(), 1, "{kind}");
        }
    }
    assert_eq!(a.files(), 0);

    // The other device adds the same file. Both devices have the book again, as it was.
    b.app.import("other name.epub", bytes).await.unwrap();
    sync(&b, &a);
    for device in [&a, &b] {
        let book = &device.list().await[0];
        assert_eq!((&book["title"], &book["author"]), (&json!("我的书名"), &json!("我")));
        assert_eq!((&book["groupId"], &book["progress"]), (&group["id"], &json!(0.4)));
        assert_eq!(book.get("pinnedAt"), None, "a delete ends the pin");
        assert_eq!(device.call("library.deleted", json!({})).await.unwrap(), json!([]));
    }
}

#[tokio::test]
async fn a_full_delete_wins_over_an_earlier_delete_on_another_device() {
    let (a, b) = (shelf(), shelf());
    let bytes = crate::book::tests::titled("Both");
    let id = a.app.import("a.epub", bytes.clone()).await.unwrap()["id"].clone();
    let changes = |shelf: &Shelf| shelf.app.store().unwrap().changes(0, 100).unwrap();
    b.app.merge(changes(&a)).unwrap();
    a.call("library.delete", json!({"ids": [id]})).await.unwrap();
    std::thread::sleep(std::time::Duration::from_millis(2));
    b.call("library.delete", json!({"ids": [id], "everything": true}))
        .await
        .unwrap();
    a.app.merge(changes(&b)).unwrap();
    b.app.merge(changes(&a)).unwrap();
    for device in [&a, &b] {
        assert_eq!(device.call("library.deleted", json!({})).await.unwrap(), json!([]));
    }
}

#[tokio::test]
async fn a_book_comes_back_without_an_online_cover_that_is_gone() {
    let shelf = shelf();
    let bytes = crate::book::tests::titled("Cover");
    let id = shelf.app.import("a.epub", bytes.clone()).await.unwrap()["id"].clone();
    let id = id.as_str().unwrap();
    let store = shelf.app.store().unwrap();
    let mut record: BookRecord = store.get("book", id).unwrap().unwrap();
    let own = record.cover.clone();
    record.cover = Some(format!("{ONLINE_COVER}1"));
    store.put("book", id, &record).unwrap();
    shelf.call("library.delete", json!({"ids": [id]})).await.unwrap();
    shelf.app.import("a.epub", bytes).await.unwrap();
    let record: BookRecord = store.get("book", id).unwrap().unwrap();
    assert_eq!(record.cover, own);
}

#[tokio::test]
async fn the_records_of_a_deleted_book_can_go_later() {
    let shelf = shelf();
    let id = shelf.add('a');
    shelf.app.put("highlight", "h", &json!({"bookId": id})).unwrap();
    shelf.call("library.delete", json!({"ids": [id]})).await.unwrap();
    shelf
        .call("library.delete", json!({"ids": [id], "everything": true}))
        .await
        .unwrap();
    assert_eq!(shelf.call("library.deleted", json!({})).await.unwrap(), json!([]));
    let store = shelf.app.store().unwrap();
    assert!(store.list::<Value>("highlight").unwrap().is_empty());
}

#[tokio::test]
async fn a_delete_on_another_device_removes_the_file_here() {
    let (a, b) = (shelf(), shelf());
    let id = a.add('a');
    b.add('b');
    b.add('a');
    // The delete must be later than both imports, also when all happen in one millisecond.
    a.app.merge(b.app.store().unwrap().changes(0, 100).unwrap()).unwrap();
    a.call("library.delete", json!({"ids": [id]})).await.unwrap();
    b.app.merge(a.app.store().unwrap().changes(0, 100).unwrap()).unwrap();
    assert_eq!(b.list().await.len(), 1);
    assert_eq!(b.files(), 1);
}

#[tokio::test]
async fn groups_keep_their_order_and_their_books() {
    let shelf = shelf();
    let id = shelf.add('a');
    let first = shelf.call("library.saveGroup", json!({"name": "Z"})).await.unwrap();
    let second = shelf.call("library.saveGroup", json!({"name": "A"})).await.unwrap();
    let error = shelf.call("library.saveGroup", json!({"name": "A"})).await.unwrap_err();
    assert_eq!(error.code, "nameExists");
    let renamed = shelf
        .call("library.saveGroup", json!({"id": first["id"], "name": "Y"}))
        .await
        .unwrap();
    assert_eq!(renamed["order"], first["order"]);
    let groups = shelf.call("library.groups", json!({})).await.unwrap();
    assert_eq!(groups, json!([renamed, second]));

    shelf
        .call("library.update", json!({"id": id, "groupId": first["id"]}))
        .await
        .unwrap();
    shelf
        .call("library.deleteGroup", json!({"id": first["id"]}))
        .await
        .unwrap();
    let books = shelf.list().await;
    assert_eq!((books.len(), books[0].get("groupId")), (1, None));
}

#[tokio::test]
async fn applies_online_information_and_keeps_what_the_service_does_not_know() {
    let shelf = shelf();
    let id = shelf.add('a');
    shelf
        .call("library.update", json!({"id": id, "description": "old"}))
        .await
        .unwrap();
    let png = [0x89, b'P', b'N', b'G', 1, 2, 3].to_vec();
    let info = |cover| Info {
        title: "呐喊".into(),
        author: String::new(),
        description: None,
        cover,
    };
    let book = apply(&shelf.app, &id, info(Some(("image/png", png.clone())))).unwrap();
    assert_eq!((&book["title"], &book["description"]), (&json!("呐喊"), &json!("old")));
    let path = book["cover"].as_str().unwrap();
    assert_eq!(shelf.app.resource(&id, path).await.unwrap(), ("image/png".into(), png));
    let book = apply(&shelf.app, &id, info(None)).unwrap();
    assert_eq!(book["cover"].as_str(), Some(path), "the cover stays");
}

#[tokio::test]
async fn a_cover_from_another_device_that_is_not_an_image_does_not_reach_the_interface() {
    let shelf = shelf();
    let id = shelf.add('a');
    let html = BASE64_STANDARD.encode("<script>");
    shelf
        .app
        .put("cover", &id, &json!({"type": "text/html", "data": html}))
        .unwrap();
    assert!(shelf.app.resource(&id, "paige-cover/1").await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_book_that_is_imported_and_deleted_at_the_same_time_keeps_its_file() {
    let shelf = shelf();
    let bytes = crate::book::tests::titled("Race");
    let id = shelf.app.import("a.epub", bytes.clone()).await.unwrap()["id"].clone();
    for round in 0..400 {
        shelf.app.import("a.epub", bytes.clone()).await.unwrap();
        let (app, again) = (shelf.app.clone(), bytes.clone());
        let import = tokio::spawn(async move { app.import("a.epub", again).await });
        tokio::time::sleep(std::time::Duration::from_micros(round * 10)).await;
        shelf.call("library.delete", json!({ "ids": [id] })).await.unwrap();
        import.await.unwrap().unwrap();
        for book in shelf.list().await {
            assert_eq!(book["ready"], true, "round {round}: the book has no file");
        }
    }
}

#[tokio::test]
async fn a_second_import_counts_as_a_visit_and_changes_no_record() {
    let shelf = shelf();
    let bytes = crate::book::tests::titled("Twice");
    let first = shelf.app.import("a.epub", bytes.clone()).await.unwrap();
    let before = shelf.app.store().unwrap().changes(0, 100).unwrap().len();
    assert_eq!(shelf.list().await[0].get("openedAt"), None);

    // The content pack of a first book is not an action of the user.
    import_default(&shelf.app, "a.epub", bytes.clone()).await.unwrap();
    assert_eq!(shelf.list().await[0].get("openedAt"), None);

    let start = now_ms();
    let second = shelf.app.import("a.epub", bytes).await.unwrap();
    assert_eq!(second["addedAt"], first["addedAt"]);
    assert!(shelf.list().await[0]["openedAt"].as_u64().unwrap() >= start);
    assert_eq!(shelf.app.store().unwrap().changes(0, 100).unwrap().len(), before);
}

#[tokio::test]
async fn an_old_deleted_record_does_not_remove_the_file_of_a_new_import() {
    let shelf = shelf();
    let bytes = crate::book::tests::titled("Again");
    let id = shelf.app.import("a.epub", bytes.clone()).await.unwrap()["id"].clone();
    shelf.call("library.delete", json!({ "ids": [id] })).await.unwrap();
    let store = shelf.app.store().unwrap();
    let records = store.changes(0, 100).unwrap();
    let deleted: Vec<_> = records.into_iter().filter(|record| record.kind == "book").collect();
    assert!(deleted[0].deleted);
    // The import comes between the merge of the record and the removal of the file.
    shelf.app.import("a.epub", bytes).await.unwrap();
    after_merge(&shelf.app, &deleted).unwrap();
    assert_eq!(shelf.list().await[0]["ready"], true);
}

/// A PNG image in one color.
fn picture(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(width, height, image::Rgb([200, 30, 30]))
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}

impl Shelf {
    /// Imports a book with this cover. Returns the ID and the path of the cover.
    async fn add_cover(&self, cover: &[u8]) -> (String, String) {
        let bytes = crate::book::tests::with_cover(cover);
        let book = self.app.import("a.epub", bytes).await.unwrap();
        let text = |name: &str| book[name].as_str().unwrap().to_string();
        (text("id"), text("cover"))
    }

    async fn small(&self, id: &str, cover: &str) -> Result<(String, Vec<u8>)> {
        self.app.resource(id, &format!("{SMALL_COVER}{cover}")).await
    }

    /// The small covers of a book on the disk.
    fn small_files(&self, id: &str) -> Vec<PathBuf> {
        let directory = self.app.library_directory().unwrap().join("cache/covers").join(id);
        std::fs::read_dir(directory).map_or(Vec::new(), |files| files.map(|file| file.unwrap().path()).collect())
    }
}

fn size(bytes: &[u8]) -> (u32, u32) {
    let image = image::load_from_memory(bytes).unwrap();
    (image.width(), image.height())
}

#[tokio::test]
async fn the_shelf_gets_a_small_cover_that_fills_the_frame() {
    // A cover in another shape fills the frame too, so the shelf does not enlarge it.
    for (large, expected) in [
        ((1600, 2400), (400, 600)),
        ((1600, 1200), (800, 600)),
        ((800, 2400), (400, 1200)),
    ] {
        let shelf = shelf();
        let (id, cover) = shelf.add_cover(&picture(large.0, large.1)).await;
        let (kind, small) = shelf.small(&id, &cover).await.unwrap();
        assert_eq!((kind.as_str(), size(&small)), ("image/jpeg", expected));
        let (_, full) = shelf.app.resource(&id, &cover).await.unwrap();
        assert_eq!(size(&full), large, "the book keeps its cover");
    }
}

#[tokio::test]
async fn a_small_cover_comes_from_the_cache_the_second_time() {
    let shelf = shelf();
    let (id, cover) = shelf.add_cover(&picture(800, 1200)).await;
    shelf.small(&id, &cover).await.unwrap();
    let files = shelf.small_files(&id);
    assert_eq!(files.len(), 1);
    let other = picture(3, 4);
    std::fs::write(&files[0], &other).unwrap();
    assert_eq!(shelf.small(&id, &cover).await.unwrap(), ("image/png".into(), other));
    // The cache can go at any time.
    std::fs::remove_dir_all(shelf.app.library_directory().unwrap().join("cache")).unwrap();
    assert_eq!(size(&shelf.small(&id, &cover).await.unwrap().1), (400, 600));
}

#[tokio::test]
async fn a_transparent_cover_stays_transparent() {
    let shelf = shelf();
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(800, 1200, image::Rgba([1, 2, 3, 0]))
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    let (id, cover) = shelf.add_cover(bytes.get_ref()).await;
    let (kind, small) = shelf.small(&id, &cover).await.unwrap();
    assert_eq!((kind.as_str(), size(&small)), ("image/png", (400, 600)));
}

#[tokio::test]
async fn a_cover_that_cannot_be_smaller_stays_the_same() {
    // A small image, and one that only the interface can perhaps read.
    for image in [picture(200, 300), [0x89, b'P', b'N', b'G', 1, 2, 3].to_vec()] {
        let shelf = shelf();
        let (id, cover) = shelf.add_cover(&image).await;
        assert_eq!(shelf.small(&id, &cover).await.unwrap(), ("image/png".into(), image));
        assert!(shelf.small_files(&id).is_empty());
    }
}

#[tokio::test]
async fn a_new_online_cover_replaces_the_small_one() {
    let shelf = shelf();
    let (id, cover) = shelf.add_cover(&picture(800, 1200)).await;
    shelf.small(&id, &cover).await.unwrap();
    let info = Info {
        title: String::new(),
        author: String::new(),
        description: None,
        cover: Some(("image/png", picture(1000, 1200))),
    };
    let book = apply(&shelf.app, &id, info).unwrap();
    let online = book["cover"].as_str().unwrap();
    assert_eq!(size(&shelf.small(&id, online).await.unwrap().1), (500, 600));
    assert_eq!(shelf.small_files(&id).len(), 1);
    assert!(
        shelf.small(&id, &cover).await.is_err(),
        "only the cover of the book has a small one"
    );
}

#[tokio::test]
async fn a_deleted_book_leaves_no_small_cover() {
    let shelf = shelf();
    let bytes = picture(800, 1200);
    let (id, cover) = shelf.add_cover(&bytes).await;
    shelf.small(&id, &cover).await.unwrap();
    shelf.call("library.delete", json!({"ids": [id]})).await.unwrap();
    assert!(shelf.small_files(&id).is_empty() && shelf.small(&id, &cover).await.is_err());

    // Another device deletes the book. The file of the book did not arrive here.
    shelf.add_cover(&bytes).await;
    shelf.small(&id, &cover).await.unwrap();
    std::fs::remove_file(file(&shelf.app, &id).unwrap()).unwrap();
    shelf.app.store().unwrap().delete("book", &id).unwrap();
    let records = shelf.app.store().unwrap().changes(0, 100).unwrap();
    after_merge(&shelf.app, &records).unwrap();
    assert!(shelf.small_files(&id).is_empty());
}

#[tokio::test]
async fn a_deleted_record_with_a_strange_id_removes_nothing() {
    let shelf = shelf();
    let (id, cover) = shelf.add_cover(&picture(800, 1200)).await;
    shelf.small(&id, &cover).await.unwrap();
    let store = shelf.app.store().unwrap();
    // 32 characters that lead back to the directory of the covers.
    let strange = format!("{}../covers", "./".repeat(11)) + "/";
    assert_eq!(strange.len(), 32);
    store.delete("book", &strange).unwrap();
    after_merge(&shelf.app, &store.changes(0, 100).unwrap()).unwrap();
    assert_eq!(shelf.small_files(&id).len(), 1);
}
