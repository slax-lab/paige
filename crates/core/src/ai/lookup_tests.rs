//! A model that asks for more text before it answers.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::book::tests::with_chapters;
use crate::{App, Config, StandIns};

/// Gives the prepared replies one after the other, and keeps the prompts.
struct Model {
    address: String,
    prompts: Arc<Mutex<Vec<String>>>,
}

impl Model {
    async fn start(replies: &[&str]) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let prompts: Arc<Mutex<Vec<String>>> = Arc::default();
        let (seen, mut replies): (_, VecDeque<String>) =
            (prompts.clone(), replies.iter().map(|reply| reply.to_string()).collect());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = Vec::new();
                let body: Value = loop {
                    let mut buffer = [0; 4096];
                    let count = stream.read(&mut buffer).await.unwrap();
                    request.extend_from_slice(&buffer[..count]);
                    let start = request.windows(4).position(|part| part == b"\r\n\r\n");
                    if let Some(body) = start.and_then(|start| serde_json::from_slice(&request[start + 4..]).ok()) {
                        break body;
                    }
                };
                let text = |index: usize| body["messages"][index]["content"].as_str().unwrap().to_string();
                seen.lock().unwrap().push(format!("{}\n{}", text(0), text(1)));
                let reply = replies.pop_front().unwrap_or_else(|| "no reply left".into());
                let mut answer = String::from("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n");
                // Small pieces, so that a request arrives in parts.
                for piece in reply.chars().collect::<Vec<_>>().chunks(3) {
                    let piece: String = piece.iter().collect();
                    answer.push_str(&format!(
                        "data: {}\n\n",
                        json!({ "choices": [{ "delta": { "content": piece } }] })
                    ));
                }
                answer.push_str("data: [DONE]\n\n");
                stream.write_all(answer.as_bytes()).await.unwrap();
            }
        });
        Self { address, prompts }
    }

    fn prompt(&self, index: usize) -> String {
        self.prompts.lock().unwrap()[index].clone()
    }

    fn asked(&self) -> usize {
        self.prompts.lock().unwrap().len()
    }
}

struct Reader {
    app: App,
    book: String,
    _directory: tempfile::TempDir,
}

fn chapter(title: &str, text: &str) -> String {
    format!("<h1>{title}</h1><p>{text}</p>")
}

impl Reader {
    /// A reader on the second of three chapters, with another book on the shelf.
    async fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            data: directory.path().into(),
            device_name: "mac".into(),
            computer: true,
            ..Default::default()
        })
        .unwrap();
        app.use_stand_ins(StandIns {
            queue_wait: Some(Duration::from_millis(50)),
            packs: Some(PathBuf::new()),
            ..StandIns::default()
        });
        crate::open_for_test(&app).unwrap();
        let import = async |name: &str, chapters: &[String]| {
            let book = app.import(name, with_chapters(chapters)).await.unwrap();
            book["id"].as_str().unwrap().to_string()
        };
        let book = import(
            "bridge.epub",
            &[
                chapter("Start", "The snail Mila found a silver key."),
                chapter("Bridge", "Mila waits at the bridge. LATEPAGE the key falls."),
                chapter("End", "Mila gives the silver key to the THIEF."),
            ],
        )
        .await;
        import(
            "garden.epub",
            &[chapter("Dew", "A silver key also opens the GARDENGATE.")],
        )
        .await;
        Self {
            app,
            book,
            _directory: directory,
        }
    }

    async fn use_model(&self, model: &Model) {
        let source = json!({ "type": "openai", "baseUrl": model.address, "model": "m" });
        self.app.call("ai.select", json!({ "source": source })).await.unwrap();
    }

    async fn ask(&self) {
        // The page ends before LATEPAGE.
        let end = "BridgeMila waits at the bridge.".len();
        let here = json!({ "unit": "1.xhtml", "start": 0, "end": end, "progress": 0.4 });
        let args = json!({ "bookId": self.book, "here": here, "question": "Who has the key?" });
        self.app.call("ai.ask", args).await.unwrap();
    }

    async fn wait(&self, status: &str) -> Value {
        let check = async {
            loop {
                let question = self.app.call("ai.questions", json!({})).await.unwrap()[0].clone();
                if question["status"] == status {
                    return question;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), check)
            .await
            .expect(status)
    }
}

#[tokio::test]
async fn an_answer_without_a_lookup_needs_one_request() {
    let (reader, model) = (Reader::new().await, Model::start(&["Mila has it."]).await);
    reader.use_model(&model).await;
    reader.ask().await;
    let done = reader.wait("done").await;
    assert_eq!(done["answer"], "Mila has it.");
    assert!(done.get("lookedUp").is_none());
    assert_eq!(model.asked(), 1);
    let prompt = model.prompt(0);
    assert!(
        prompt.contains("1. Start\n2. Bridge\n3. End (not read yet)\n"),
        "{prompt}"
    );
    // Nothing of a book goes out before the model asks for it, also not the titles of the other books.
    for text in ["silver", "waits", "garden"] {
        assert!(!prompt.contains(text), "{text}");
    }
}

#[tokio::test]
async fn a_lookup_stops_at_the_page_of_the_reader() {
    let request = "I will look.\nLOOKUP {\"search\": [\"SILVER key\", \"Mila\"], \"read\": [2, 3]}";
    let (reader, model) = (Reader::new().await, Model::start(&[request, "Mila has it."]).await);
    reader.use_model(&model).await;
    let mut events = reader.app.subscribe();
    reader.ask().await;
    let done = reader.wait("done").await;
    assert_eq!(done["answer"], "Mila has it.");
    assert_eq!(done["lookedUp"].as_array().unwrap().len(), 1);
    assert_eq!(done["lookedUp"][0]["bookId"], reader.book);
    let prompt = model.prompt(1);
    for text in [
        "found a silver key",
        "waits at the bridge",
        "or the reader has not reached them",
    ] {
        assert!(prompt.contains(text), "{text}: {prompt}");
    }
    for text in ["LATEPAGE", "THIEF", "GARDENGATE"] {
        assert!(!prompt.contains(text), "{text}: {prompt}");
    }
    let mut looking = false;
    while let Ok(event) = events.try_recv() {
        if event.name == "ai.answer" {
            assert!(!event.data["text"].as_str().unwrap().contains("LOOKUP"));
            looking |= event.data["lookingUp"] == true;
        }
    }
    assert!(looking);
}

#[tokio::test]
async fn a_lookup_can_use_later_parts_and_the_shelf() {
    let request = "LOOKUP {\"search\": [\"silver key\"], \"later\": true, \"shelf\": true}";
    let (reader, model) = (Reader::new().await, Model::start(&[request, "The thief."]).await);
    reader.use_model(&model).await;
    reader.ask().await;
    let done = reader.wait("done").await;
    let prompt = model.prompt(1);
    for text in ["THIEF", "GARDENGATE", "The app searched 1 of 1 other books"] {
        assert!(prompt.contains(text), "{text}: {prompt}");
    }
    assert_eq!(done["lookedUp"].as_array().unwrap().len(), 2);
    // The search does not count as reading.
    let books = reader.app.call("library.list", json!({})).await.unwrap();
    let opened =
        |id: &Value| books.as_array().unwrap().iter().find(|book| book["id"] == *id).unwrap()["openedAt"].clone();
    assert!(
        !opened(&done["lookedUp"][1]["bookId"])
            .as_u64()
            .is_some_and(|time| time > 0)
    );
}

#[tokio::test]
async fn a_model_that_only_asks_for_text_ends_with_an_error() {
    let request = "LOOKUP {\"search\": [\"nothing like this\"]}";
    let (reader, model) = (Reader::new().await, Model::start(&[request; 9]).await);
    reader.use_model(&model).await;
    reader.ask().await;
    let failed = reader.wait("failed").await;
    assert_eq!(
        (&failed["errorCode"], &failed["answer"]),
        (&json!("emptyAnswer"), &json!(""))
    );
    assert_eq!(model.asked(), super::lookup::MOST_LOOKUPS + 1);
    assert!(model.prompt(3).contains("You cannot look up more text."));
}

#[tokio::test]
async fn a_queued_question_can_also_look_up_text() {
    let request = "LOOKUP {\"search\": [\"silver\"]}";
    let (reader, model) = (Reader::new().await, Model::start(&[request, "Mila has it."]).await);
    reader.ask().await;
    reader.wait("queued").await;
    // An older app can answer it, so the saved prompt has no rules for a lookup.
    let records = reader.app.store().unwrap().changes(0, 1000).unwrap();
    let saved = records.iter().rfind(|record| record.kind == "qa").unwrap();
    assert!(!saved.data["prompt"].to_string().contains("LOOKUP"));
    reader.use_model(&model).await;
    let done = reader.wait("done").await;
    assert_eq!(done["answer"], "Mila has it.");
    let prompt = model.prompt(1);
    assert!(
        prompt.contains("found a silver key") && !prompt.contains("THIEF"),
        "{prompt}"
    );
}

#[tokio::test]
async fn an_answer_before_a_last_request_stays() {
    let request = "LOOKUP {\"search\": [\"silver\"]}";
    let last = format!("Mila has it.\n\n{request}");
    let (reader, model) = (
        Reader::new().await,
        Model::start(&[request, request, request, &last]).await,
    );
    reader.use_model(&model).await;
    reader.ask().await;
    assert_eq!(reader.wait("done").await["answer"], "Mila has it.");
}

#[tokio::test]
async fn a_book_that_cannot_open_is_not_a_book_without_the_words() {
    let request = "LOOKUP {\"search\": [\"silver\"], \"shelf\": true}";
    let (reader, model) = (Reader::new().await, Model::start(&[request, "I cannot see it."]).await);
    let file = crate::library::file(&reader.app, &reader.book).unwrap();
    std::fs::remove_file(file).unwrap();
    reader.use_model(&model).await;
    reader.ask().await;
    let done = reader.wait("done").await;
    let prompt = model.prompt(1);
    assert!(prompt.contains("cannot open this book on this device"), "{prompt}");
    assert!(!prompt.contains("does not have these words"));
    assert!(prompt.contains("GARDENGATE"));
    assert_eq!(done["lookedUp"].as_array().unwrap().len(), 1);
}
