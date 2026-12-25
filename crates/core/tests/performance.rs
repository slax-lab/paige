//! The targets of docs/spec.md section 10, for the core alone. Run them in a release build:
//! `cargo test --release -p paige-core --test performance -- --ignored --nocapture`

use std::io::{Cursor, Write};
use std::time::{Duration, Instant};

use paige_core::{App, Config};
use serde_json::{Value, json};
use zip::CompressionMethod;
use zip::write::{SimpleFileOptions, ZipWriter};

/// Synthetic Chinese text. The sentences differ, so it packs like a real book.
fn chapter(number: usize, characters: usize) -> String {
    const WORDS: &[&str] = &[
        "月光",
        "赵家的狗",
        "研究",
        "从前",
        "古久先生",
        "晚上",
        "路上的人",
        "明白",
        "流水簿子",
        "小心",
    ];
    let mut state = number as u32 * 7919 + 1;
    let mut text = format!("<html><head><link rel=\"stylesheet\" href=\"s.css\"/></head><body><h1>第{number}章</h1>");
    let mut count = 0;
    while count < characters {
        text.push_str("<p>");
        for _ in 0..40 {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let word = WORDS[(state >> 16) as usize % WORDS.len()];
            count += word.chars().count() + 1;
            text.push_str(word);
            text.push(char::from_u32(0x4e00 + (state >> 18) % 5000).unwrap());
        }
        text.push_str("。</p>\n");
    }
    text + "</body></html>"
}

fn noise(length: usize) -> Vec<u8> {
    let mut state = 1u32;
    let next = || {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (state >> 24) as u8
    };
    std::iter::repeat_with(next).take(length).collect()
}

fn book(chapters: usize, characters: usize, pictures: usize) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let packed = SimpleFileOptions::default();
    let mut add = |name: &str, content: &[u8], options| {
        zip.start_file(name, options).unwrap();
        zip.write_all(content).unwrap();
    };
    let (mut items, mut refs) = (String::new(), String::new());
    for id in 0..chapters {
        items += &format!("<item id=\"c{id}\" href=\"c{id}.xhtml\" media-type=\"application/xhtml+xml\"/>");
        refs += &format!("<itemref idref=\"c{id}\"/>");
        add(
            &format!("c{id}.xhtml"),
            chapter(id, characters).as_bytes(),
            packed,
        );
    }
    let package = format!(
        "<package><metadata><title>T</title></metadata><manifest>{items}</manifest><spine>{refs}</spine></package>"
    );
    add("content.opf", package.as_bytes(), packed);
    add("s.css", b"p{text-indent:2em;margin:0}", packed);
    let stored = packed.compression_method(CompressionMethod::Stored);
    add("picture.jpg", &noise(pictures), stored);
    zip.finish().unwrap().into_inner()
}

async fn time<T>(name: &str, limit: u64, work: impl Future<Output = T>) -> T {
    let start = Instant::now();
    let result = work.await;
    let used = start.elapsed();
    println!("{name}: {:.1} ms (limit {limit} ms)", used.as_secs_f64() * 1000.0);
    assert!(used < Duration::from_millis(limit), "{name} is too slow");
    result
}

#[tokio::test]
#[ignore = "only meaningful in a release build"]
async fn a_large_book_is_fast() {
    let dir = tempfile::tempdir().unwrap();
    let config = Config {
        data: dir.path().into(),
        server: "http://127.0.0.1:9".into(),
        device_name: "test".into(),
        computer: true,
    };
    let app = App::new(config).unwrap();
    paige_core::open_for_test(&app).unwrap();
    // One million characters and pictures: together more than 5 MB.
    let bytes = book(100, 10_000, 4_300_000);
    println!("the book has {:.1} MB", bytes.len() as f64 / 1e6);
    if let Some(path) = std::env::var_os("PAIGE_BOOK") {
        std::fs::write(path, &bytes).unwrap();
    }

    let imported = time("import", 1000, app.import("a.epub", bytes)).await.unwrap();
    let id = &imported["id"];
    let open = json!({ "id": id });
    let detail = time("open", 200, app.call("book.open", open.clone())).await.unwrap();
    let units = detail["units"].as_array().unwrap();
    let length: u64 = units.iter().map(|unit| unit["length"].as_u64().unwrap()).sum();
    println!("the book has {length} characters");
    assert!(length >= 1_000_000);
    time("open again", 20, app.call("book.open", open)).await.unwrap();
    let unit = json!({ "id": id, "unit": "c50.xhtml" });
    time("one chapter", 20, app.call("book.unit", unit)).await.unwrap();
    for query in ["古久先生", "没有这句话", "月光"] {
        let args = json!({ "id": id, "query": query });
        let hits: Value = time("search", 300, app.call("book.search", args)).await.unwrap();
        println!("  {query}: {} hits", hits.as_array().unwrap().len());
    }
}
