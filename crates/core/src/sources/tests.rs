use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use tokio_stream::StreamExt;

use super::*;
use crate::book::tests::titled;
use crate::devices::open_for_test;
use crate::{Config, StandIns};

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 1, 2, 3];

/// The address and the `Authorization` header of each request.
type Log = Arc<Mutex<Vec<(String, Option<String>)>>>;

struct Server {
    url: String,
    log: Log,
}

impl Server {
    fn requests(&self) -> Vec<(String, Option<String>)> {
        std::mem::take(&mut self.log.lock().unwrap())
    }
}

/// `answer` receives the path with the query, and the address of the server.
async fn server(answer: fn(&str, &str) -> Response) -> Server {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let log = Log::default();
    let state = (log.clone(), url.clone());
    let router = Router::new().fallback(
        move |State((log, url)): State<(Log, String)>, uri: Uri, headers: HeaderMap| async move {
            let login = headers
                .get(header::AUTHORIZATION)
                .map(|value| value.to_str().unwrap().to_string());
            log.lock().unwrap().push((uri.to_string(), login));
            answer(&uri.to_string(), &url)
        },
    );
    tokio::spawn(async move { axum::serve(listener, router.with_state(state)).await.unwrap() });
    Server { url, log }
}

struct Device {
    app: App,
    dir: tempfile::TempDir,
}

fn device(online: Option<&str>) -> Device {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new(Config {
        data: dir.path().into(),
        device_name: "Test".into(),
        computer: true,
        key_store: false,
    })
    .unwrap();
    app.use_stand_ins(StandIns {
        online: online.map(String::from),
        ..StandIns::default()
    });
    open_for_test(&app).unwrap();
    Device { app, dir }
}

impl Device {
    async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.app.call(name, args).await
    }

    async fn code(&self, name: &str, args: Value) -> &'static str {
        self.call(name, args).await.unwrap_err().code
    }

    async fn add(&self, url: &str) -> Value {
        let args = json!({ "name": "Home", "url": url, "username": "me", "password": "secret" });
        self.call("sources.save", args).await.unwrap()
    }
}

fn redirect(target: String) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, target)]).into_response()
}

fn catalog(path: &str, url: &str) -> Response {
    match path {
        "/opds" => r#"<feed xmlns="http://www.w3.org/2005/Atom">
            <link rel="search" type="application/opensearchdescription+xml" href="/search.xml"/>
            <entry><title>New</title><link type="application/atom+xml" href="/new"/></entry></feed>"#
            .into_response(),
        "/search.xml" => r#"<OpenSearchDescription>
            <Url type="application/atom+xml" template="/find?q={searchTerms}"/></OpenSearchDescription>"#
            .into_response(),
        "/find?q=%E4%B9%A6" => r#"<feed><entry><title>书</title>
            <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/book"/></entry></feed>"#
            .into_response(),
        "/book" => redirect(format!("{url}/files/1.epub")),
        "/files/1.epub" => titled("The file").into_response(),
        "/covers" => {
            let entries = covers(url).map(|cover| {
                format!(r#"<entry><title>A</title><link rel="http://opds-spec.org/image" href="{cover}"/></entry>"#)
            });
            format!("<feed>{}</feed>", entries.concat()).into_response()
        }
        "/to-other" => redirect(covers(url)[4].clone()),
        "/loop" => redirect("/loop".into()),
        "/to-web" => redirect("http://example.org/a.epub".into()),
        "/html" => "<html></html>".into_response(),
        "/locked" => StatusCode::UNAUTHORIZED.into_response(),
        "/cover.png" => PNG.into_response(),
        "/cover.svg" => "<svg/>".into_response(),
        "/large" => vec![b'a'; fetch::METADATA_LIMIT as usize + 1].into_response(),
        "/endless" => Response::new(axum::body::Body::from_stream(chunks())),
        "/slow" | "/slow?2" => Response::new(axum::body::Body::from_stream(
            chunks().take(1).chain(tokio_stream::pending()),
        )),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// A body without a length.
fn chunks() -> impl tokio_stream::Stream<Item = std::io::Result<Vec<u8>>> + Send + 'static {
    tokio_stream::iter((0..200).map(|_| Ok(vec![b'a'; 64 * 1024])))
}

#[tokio::test]
async fn searches_a_catalog_and_downloads_a_book_with_the_password() {
    let server = server(catalog).await;
    let device = device(None);
    let source = device.add(&format!("{}/opds", server.url)).await;
    assert_eq!(source["hasPassword"], true);
    let id = &source["id"];

    let home = device.call("sources.search", json!({ "sourceId": id })).await.unwrap();
    assert_eq!(home["items"][0]["catalogUrl"], format!("{}/new", server.url));

    let found = device
        .call("sources.search", json!({ "sourceId": id, "query": " 书 " }))
        .await
        .unwrap();
    let book = &found["items"][0];
    assert_eq!((&book["title"], &book["sourceId"]), (&json!("书"), id));

    let mut events = device.app.subscribe();
    let saved = device.call("sources.download", json!({ "book": book })).await.unwrap();
    assert_eq!(saved["title"], "The file");
    let event = events.recv().await.unwrap();
    assert_eq!(
        (event.name.as_str(), &event.data["received"]),
        ("sources.progress", &json!(titled("The file").len()))
    );
    assert_eq!(event.data["downloadUrl"], book["downloadUrl"]);

    let requests = server.requests();
    assert_eq!(requests.len(), 6);
    assert!(
        requests
            .iter()
            .all(|(_, login)| login.as_deref() == Some("Basic bWU6c2VjcmV0")),
        "{requests:?}"
    );
}

#[tokio::test]
async fn the_password_goes_only_to_the_catalog() {
    let other = server(|_, _| "<feed/>".into_response()).await;
    let first = server(|_, _| StatusCode::NOT_FOUND.into_response()).await;
    let device = device(None);
    let source = device.add(&format!("{}/opds", first.url)).await;
    let args = json!({ "sourceId": source["id"], "url": other.url });
    device.call("sources.search", args).await.unwrap();
    assert_eq!(other.requests(), [("/".to_string(), None)]);

    // Another device can change the address of the source.
    let moved = json!({ "name": "Home", "url": other.url });
    device
        .app
        .put("source", source["id"].as_str().unwrap(), &moved)
        .unwrap();
    device
        .call("sources.search", json!({ "sourceId": source["id"] }))
        .await
        .unwrap();
    assert_eq!(other.requests(), [("/".to_string(), None)]);
    let list = device.call("sources.list", json!({})).await.unwrap();
    assert_eq!(list[0]["hasPassword"], false);
}

#[tokio::test]
async fn a_new_user_name_keeps_the_password_of_the_same_catalog() {
    let server = server(catalog).await;
    let other = self::server(catalog).await;
    let device = device(None);
    let id = device.add(&format!("{}/opds", server.url)).await["id"].clone();
    let login = async |server: &Server, args: Value| {
        let mut save = json!({ "id": id, "name": "Home", "url": format!("{}/opds", server.url) });
        save.as_object_mut().unwrap().extend(args.as_object().unwrap().clone());
        device.call("sources.save", save).await.unwrap();
        server.requests();
        device.call("sources.search", json!({ "sourceId": id })).await.unwrap();
        server.requests().remove(0).1
    };
    let basic = |text: &str| Some(format!("Basic {}", BASE64_STANDARD.encode(text)));
    assert_eq!(login(&server, json!({ "username": "new" })).await, basic("new:secret"));
    assert_eq!(login(&server, json!({ "password": "other" })).await, basic("new:other"));
    // The old password must not go to another server.
    assert_eq!(login(&other, json!({ "username": "me" })).await, basic("me:"));
    assert_eq!(login(&other, json!({ "username": "", "password": "" })).await, None);
}

#[tokio::test]
async fn the_password_is_not_in_the_records() {
    let device = device(None);
    let source = device.add("https://books.example.org/opds").await;
    let records = device.app.store().unwrap().changes(0, 10).unwrap();
    assert!(!serde_json::to_string(&records).unwrap().contains("secret"));
    assert!(!source.to_string().contains("secret"));

    let edit = json!({ "id": source["id"], "name": "New", "url": "https://books.example.org/v2" });
    let edited = device.call("sources.save", edit).await.unwrap();
    assert_eq!((&edited["name"], &edited["hasPassword"]), (&json!("New"), &json!(true)));
    let edit = json!({ "id": source["id"], "name": "New", "url": "https://other.example.org/" });
    assert_eq!(device.call("sources.save", edit).await.unwrap()["hasPassword"], false);

    device
        .call("sources.delete", json!({ "id": source["id"] }))
        .await
        .unwrap();
    assert_eq!(device.call("sources.list", json!({})).await.unwrap(), json!([]));
    let name = secret_name(source["id"].as_str().unwrap());
    assert_eq!(device.app.secrets().unwrap().get(&name).await.unwrap(), None);
}

#[tokio::test]
async fn checks_the_address_of_a_catalog() {
    let device = device(None);
    for (url, code) in [
        ("http://books.example.org/opds", "needHttps"),
        ("ftp://books.example.org/", "badAddress"),
        ("https://me:secret@books.example.org/", "passwordInAddress"),
        ("", "badAddress"),
        ("https://", "badAddress"),
    ] {
        assert_eq!(
            device.code("sources.save", json!({ "name": "", "url": url })).await,
            code,
            "{url}"
        );
    }
    for (url, saved) in [
        ("books.example.org/opds", "https://books.example.org/opds"),
        ("nas.local:8080/opds", "http://nas.local:8080/opds"),
        ("http://192.168.1.9/opds", "http://192.168.1.9/opds"),
    ] {
        let source = device
            .call("sources.save", json!({ "name": "", "url": url }))
            .await
            .unwrap();
        assert_eq!(source["url"], saved);
        assert_eq!(source["name"], parse(saved).unwrap().host_str().unwrap());
    }
    let missing = json!({ "id": "x", "name": "", "url": "https://a.example" });
    assert_eq!(device.code("sources.save", missing).await, "notFound");
}

#[tokio::test]
async fn a_web_catalog_does_not_reach_this_computer() {
    let server = server(catalog).await;
    let device = device(None);
    let source = device.add("https://books.example.org/opds").await;
    let search = json!({ "sourceId": source["id"], "url": format!("{}/opds", server.url) });
    assert_eq!(device.code("sources.search", search).await, "addressBlocked");
    let cover = json!({ "sourceId": source["id"], "url": format!("{}/cover.png", server.url) });
    assert_eq!(device.code("sources.cover", cover).await, "addressBlocked");
    let book =
        json!({ "sourceId": source["id"], "title": "A", "author": "", "downloadUrl": format!("{}/book", server.url) });
    assert_eq!(
        device.code("sources.download", json!({ "book": book })).await,
        "addressBlocked"
    );
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn gives_a_reason_for_each_failure() {
    let server = server(catalog).await;
    let device = device(None);
    let id = device.add(&format!("{}/opds", server.url)).await["id"].clone();
    for (path, code) in [
        ("/loop", "catalogFailed"),
        ("/to-web", "needHttps"),
        ("/html", "notCatalog"),
        ("/locked", "loginNeeded"),
        ("/missing", "notFound"),
        ("/large", "tooLarge"),
        ("/endless", "tooLarge"),
    ] {
        let args = json!({ "sourceId": id, "url": format!("{}{path}", server.url) });
        assert_eq!(device.code("sources.search", args).await, code, "{path}");
    }
    let closed = json!({ "sourceId": id, "url": "http://127.0.0.1:9/" });
    assert_eq!(device.code("sources.search", closed).await, "network");
}

#[tokio::test]
async fn a_cancelled_download_leaves_nothing() {
    let server = server(catalog).await;
    let device = device(None);
    let id = device.add(&format!("{}/opds", server.url)).await["id"].clone();
    let mut events = device.app.subscribe();
    let mut downloads = Vec::new();
    for path in ["/slow", "/slow?2"] {
        let url = format!("{}{path}", server.url);
        let book = json!({ "sourceId": id, "title": "A", "author": "", "downloadUrl": url });
        let app = device.app.clone();
        let work = tokio::spawn(async move { app.call("sources.download", json!({ "book": book })).await });
        while events.recv().await.unwrap().data["downloadUrl"] != url {}
        downloads.push((url, work));
    }
    // The second one first: the other download continues.
    while let Some((url, work)) = downloads.pop() {
        device
            .call("sources.cancel", json!({ "downloadUrl": url }))
            .await
            .unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), work).await;
        assert_eq!(result.unwrap().unwrap().unwrap_err().code, "cancelled");
        assert!(downloads.iter().all(|(_, other)| !other.is_finished()));
    }
    assert_eq!(device.call("library.list", json!({})).await.unwrap(), json!([]));
    let records = device.app.store().unwrap().changes(0, 10).unwrap();
    assert!(!serde_json::to_string(&records).unwrap().contains("\"book\""));
    assert_eq!(books(device.dir.path()), Vec::<std::path::PathBuf>::new());

    // The cancel does not stay for the next download of the same book.
    let url = format!("{}/book", server.url);
    device
        .call("sources.cancel", json!({ "downloadUrl": url }))
        .await
        .unwrap();
    let book = json!({ "sourceId": id, "title": "A", "author": "", "downloadUrl": url });
    device.call("sources.download", json!({ "book": book })).await.unwrap();
    assert_eq!(books(device.dir.path()).len(), 1);
}

/// All book files and unfinished files below the directory.
fn books(directory: &std::path::Path) -> Vec<std::path::PathBuf> {
    let entries = std::fs::read_dir(directory).unwrap().map(|entry| entry.unwrap().path());
    entries
        .flat_map(|path| if path.is_dir() { books(&path) } else { vec![path] })
        .filter(|path| path.extension().is_some_and(|kind| kind == "epub" || kind == "part"))
        .collect()
}

/// The addresses of the covers on the page `/covers`, for the server at `url`.
fn covers(url: &str) -> [String; 6] {
    // The same computer, but another host than the one that the user added.
    let other = url.replace("127.0.0.1", "localhost");
    [
        format!("{url}/cover.png"),
        format!("{url}/cover.svg"),
        format!("{url}/large"),
        format!("{url}/to-other"),
        format!("{other}/cover.png"),
        "http://covers.example.org/cover.png".into(),
    ]
}

#[tokio::test]
async fn loads_only_covers_that_the_catalog_gave() {
    let server = server(catalog).await;
    let device = device(None);
    let id = device.add(&format!("{}/opds", server.url)).await["id"].clone();
    let [good, svg, large, redirect, other_host, web] = covers(&server.url);
    let cover = |url: &str| json!({ "sourceId": id, "url": url });
    server.requests();
    assert_eq!(device.code("sources.cover", cover(&good)).await, "addressBlocked");
    assert!(
        server.requests().is_empty(),
        "no request before the catalog gave the address"
    );

    let page = json!({ "sourceId": id, "url": format!("{}/covers", server.url) });
    let page = device.call("sources.search", page).await.unwrap();
    assert_eq!(page["items"].as_array().unwrap().len(), 6);
    let image = device.call("sources.cover", cover(&good)).await.unwrap();
    assert_eq!(image, "data:image/png;base64,iVBORwECAw==");
    assert_eq!(device.code("sources.cover", cover(&svg)).await, "notImage");
    assert_eq!(device.code("sources.cover", cover(&large)).await, "tooLarge");
    let gutenberg = json!({ "sourceId": "gutenberg", "url": good });
    assert_eq!(device.code("sources.cover", gutenberg).await, "addressBlocked");

    server.requests();
    assert_eq!(device.code("sources.cover", cover(&redirect)).await, "addressBlocked");
    assert_eq!(server.requests().len(), 1, "only the redirect itself");
    assert_eq!(device.code("sources.cover", cover(&other_host)).await, "addressBlocked");
    assert_eq!(device.code("sources.cover", cover(&web)).await, "needHttps");
    assert!(server.requests().is_empty());
}

fn services(path: &str, _: &str) -> Response {
    match path {
        "/ebooks/search.opds/?query=alice" => r#"<feed xmlns="http://www.w3.org/2005/Atom">
            <link rel="next" type="application/atom+xml" href="/ebooks/search.opds/?query=alice&amp;start_index=26"/>
            <entry><title>Authors</title><link type="application/atom+xml" rel="subsection" href="/ebooks/authors/search.opds/?query=alice"/></entry>
            <entry><title>Alice's Adventures in Wonderland</title><content type="text">Lewis Carroll</content>
              <link type="application/atom+xml;profile=opds-catalog" rel="subsection" href="/ebooks/11.opds"/></entry></feed>"#
            .into_response(),
        "/ebooks/11.epub3.images" => redirect("/cache/epub/11/pg11.epub".into()),
        "/cache/epub/11/pg11.epub" => titled("Alice").into_response(),
        "/b/id/7-L.jpg" => PNG.into_response(),
        // The real service fails if a request asks for the description and not for the key.
        path if path.starts_with("/search.json") && !path.contains("fields=key,") => {
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
        path if path.starts_with("/search.json?title=Alice&limit") => {
            r#"{"docs": [{"title": "Alice", "author_name": ["Lewis Carroll"], "cover_i": 7,
                "first_publish_year": 1865, "description": "<p>A girl</p>"}, {"title": 1}]}"#
                .into_response()
        }
        path if path.starts_with("/search.json") => r#"{"docs": []}"#.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn searches_and_downloads_from_gutenberg() {
    let server = server(services).await;
    let device = device(Some(&server.url));
    let page = device
        .call("sources.search", json!({ "sourceId": "gutenberg", "query": "alice" }))
        .await
        .unwrap();
    let url = &server.url;
    assert_eq!(
        page,
        json!({
            "items": [{
                "sourceId": "gutenberg", "title": "Alice's Adventures in Wonderland", "author": "Lewis Carroll",
                "coverUrl": format!("{url}/cache/epub/11/pg11.cover.medium.jpg"),
                "downloadUrl": format!("{url}/ebooks/11.epub3.images"),
            }],
            "next": format!("{url}/ebooks/search.opds/?query=alice&start_index=26"),
        })
    );
    assert_eq!(server.requests().len(), 1, "one request for one search");
    let book = device
        .call("sources.download", json!({ "book": page["items"][0] }))
        .await
        .unwrap();
    assert_eq!(book["title"], "Alice");
    let other = json!({ "sourceId": "gutenberg", "url": "https://example.org/" });
    assert_eq!(device.code("sources.search", other).await, "addressBlocked");
}

#[tokio::test]
async fn looks_up_a_book_and_applies_the_result() {
    let server = server(services).await;
    let device = device(Some(&server.url));
    let args = json!({ "title": "Alice: a story", "author": "Unknown" });
    let found = device.call("sources.lookup", args).await.unwrap();
    assert_eq!(
        found,
        json!([{ "title": "Alice", "author": "Lewis Carroll", "description": "A girl", "year": 1865,
            "coverUrl": format!("{}/b/id/7-L.jpg", server.url) }])
    );
    let image = json!({ "sourceId": "openLibrary", "url": found[0]["coverUrl"] });
    let image = device.call("sources.cover", image).await.unwrap();
    assert_eq!(image, "data:image/png;base64,iVBORwECAw==");
    let book = device.app.import("a.epub", titled("A")).await.unwrap();
    let args = json!({ "bookId": book["id"], "info": found[0] });
    let book = device.call("sources.applyInfo", args).await.unwrap();
    assert_eq!(
        (&book["title"], &book["description"]),
        (&json!("Alice"), &json!("A girl"))
    );
    let cover = device
        .app
        .resource(book["id"].as_str().unwrap(), book["cover"].as_str().unwrap());
    assert_eq!(cover.await.unwrap(), ("image/png".to_string(), PNG.to_vec()));

    server.requests();
    let unknown = format!("{}/b/id/8-L.jpg", server.url);
    let bad = json!({ "bookId": book["id"], "info": { "title": "X", "author": "", "coverUrl": unknown } });
    assert_eq!(device.code("sources.applyInfo", bad).await, "addressBlocked");
    assert!(server.requests().is_empty());
    let list = device.call("library.list", json!({})).await.unwrap();
    assert_eq!(list[0]["title"], "Alice", "a failure changes nothing");
}

#[tokio::test]
async fn a_device_without_a_program_does_not_search_the_web() {
    let device = device(None);
    let found = device.call("sources.find", json!({ "query": "alice" })).await.unwrap();
    assert_eq!(found, Value::Null);
}

#[tokio::test]
async fn a_book_from_the_web_cannot_come_from_the_home_network() {
    let device = device(None);
    for address in [
        "https://192.168.1.1/a.epub",
        "https://nas.local/a.epub",
        "http://127.0.0.1/a.epub",
    ] {
        let book = json!({ "sourceId": "web", "title": "A", "downloadUrl": address });
        assert_eq!(
            device.code("sources.download", json!({ "book": book })).await,
            "addressBlocked"
        );
    }
}

#[tokio::test]
async fn a_new_search_or_the_user_stops_the_last_one() {
    let started = Arc::new(tokio::sync::Semaphore::new(0));
    let seen = started.clone();
    let router = Router::new().fallback(move |body: String| {
        let seen = seen.clone();
        async move {
            if body.contains("slow") {
                seen.add_permits(1);
                std::future::pending::<()>().await;
            }
            let reply = concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"kind\\\":\\\"none\\\"}\"},\"finish_reason\":null}]}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n",
            );
            (StatusCode::OK, reply)
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let device = device(None);
    device.app.use_stand_ins(StandIns {
        deepseek: Some(address),
        ..StandIns::default()
    });
    device
        .call(
            "ai.select",
            json!({ "source": { "type": "openai", "baseUrl": "https://api.deepseek.com", "model": "m" }, "key": "k" }),
        )
        .await
        .unwrap();
    let (first, second) = tokio::join!(device.call("sources.find", json!({ "query": "slow" })), async {
        started.acquire().await.unwrap().forget();
        device.call("sources.find", json!({ "query": "alice" })).await
    });
    assert_eq!(first.unwrap_err().code, "cancelled");
    assert_eq!(second.unwrap(), json!({ "kind": "none" }));

    let (stopped, _) = tokio::join!(device.call("sources.find", json!({ "query": "slow" })), async {
        started.acquire().await.unwrap().forget();
        device.call("sources.stopFind", json!({})).await.unwrap()
    });
    assert_eq!(stopped.unwrap_err().code, "cancelled");
}
