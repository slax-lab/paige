//! Tests with small synthetic books. `book()` builds an EPUB in memory.

use std::io::{Cursor, Write};

use serde_json::{Value, json};
use zip::write::{SimpleFileOptions, ZipWriter};

use super::html::clean;
use super::*;
use crate::Config;

const CONTAINER: &str = r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;

fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in files {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(content).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// A package with one chapter for each file that ends with `html`.
fn opf(metadata: &str, spine: &str, files: &[(&str, &[u8])]) -> String {
    let mut manifest = String::new();
    let mut refs = String::new();
    for (index, (name, _)) in files.iter().enumerate() {
        let kind = match name.rsplit('.').next().unwrap() {
            "xhtml" => "application/xhtml+xml",
            "ncx" => "application/x-dtbncx+xml",
            "css" => "text/css",
            "png" => "image/png",
            _ => "application/octet-stream",
        };
        let nav = if *name == "nav.xhtml" { "properties=\"nav\"" } else { "" };
        manifest += &format!("<item id=\"i{index}\" href=\"{name}\" media-type=\"{kind}\" {nav}/>");
        if name.ends_with("xhtml") && *name != "nav.xhtml" {
            refs += &format!("<itemref idref=\"i{index}\"/>");
        }
    }
    format!(
        "<?xml version=\"1.0\"?><package unique-identifier=\"uid\"><metadata>{metadata}</metadata>\
         <manifest>{manifest}</manifest><spine {spine}>{refs}</spine></package>"
    )
}

fn book_with(metadata: &str, spine: &str, files: &[(&str, &[u8])]) -> Vec<u8> {
    let package = opf(metadata, spine, files);
    let mut all: Vec<(String, &[u8])> = vec![
        ("META-INF/container.xml".into(), CONTAINER.as_bytes()),
        ("OEBPS/content.opf".into(), package.as_bytes()),
    ];
    all.extend(files.iter().map(|(name, content)| (format!("OEBPS/{name}"), *content)));
    let all: Vec<(&str, &[u8])> = all.iter().map(|(name, content)| (name.as_str(), *content)).collect();
    zip(&all)
}

fn book(files: &[(&str, &[u8])]) -> Vec<u8> {
    book_with("<dc:title>T</dc:title>", "", files)
}

/// A small real book for the tests of other modules.
pub fn titled(title: &str) -> Vec<u8> {
    let chapter: &[u8] = b"<html><body><p>Text</p></body></html>";
    book_with(&format!("<dc:title>{title}</dc:title>"), "", &[("a.xhtml", chapter)])
}

/// A book with this image as its cover, `c.png`.
pub fn with_cover(image: &[u8]) -> Vec<u8> {
    let metadata = "<dc:title>Cover</dc:title><meta name='cover' content='i1'/>";
    let chapter: &[u8] = b"<html><body><p>Text</p></body></html>";
    book_with(metadata, "", &[("a.xhtml", chapter), ("c.png", image)])
}

/// A book with these chapters, for the tests of other modules. The files are `0.xhtml`, `1.xhtml` and so on.
pub fn with_chapters(bodies: &[String]) -> Vec<u8> {
    let files: Vec<(String, String)> = bodies
        .iter()
        .enumerate()
        .map(|(index, body)| (format!("{index}.xhtml"), format!("<html><body>{body}</body></html>")))
        .collect();
    let files: Vec<(&str, &[u8])> = files
        .iter()
        .map(|(name, text)| (name.as_str(), text.as_bytes()))
        .collect();
    book(&files)
}

fn app() -> (tempfile::TempDir, App) {
    let dir = tempfile::tempdir().unwrap();
    let config = Config {
        data: dir.path().into(),
        device_name: "test".into(),
        computer: true,
        ..Config::default()
    };
    let app = App::new(config).unwrap();
    crate::open_for_test(&app).unwrap();
    (dir, app)
}

async fn import(app: &App, bytes: Vec<u8>) -> String {
    app.import("a.epub", bytes).await.unwrap()["id"]
        .as_str()
        .unwrap()
        .into()
}

// ---- Clean HTML and plain text ----

fn body(source: &str) -> String {
    let html = clean("a.xhtml", source).html;
    html.strip_prefix("<div class=\"book-body\">")
        .unwrap()
        .strip_suffix("</div>")
        .unwrap()
        .into()
}

#[test]
fn hostile_html_leaves_nothing_that_can_run() {
    let cases = [
        "<script>alert(1)</script><p onclick='x()' onerror=x>a</p>",
        "<img src=x onerror=alert(1)><img src='javascript:alert(1)'>",
        "<a href='javascript:alert(1)'>a</a><a href=' java\nscript:alert(1)'>a</a><a href='vbscript:x'>a</a>",
        "<iframe src='https://a.example'></iframe><object data='x.swf'><param></object><embed src=x>",
        "<form action='https://a.example'><input name=a><button formaction=x>go</button></form>",
        "<svg><script>alert(1)</script><style>*{}</style><foreignObject><p onclick=x>a</p></foreignObject></svg>",
        "<svg><a xlink:href='javascript:x'><text>t</text></a><set attributeName=onload to=x /></svg>",
        "<svg><use href='https://a.example/a.svg#x'/><path fill='url(https://a.example/)'/><rect/></svg>",
        "<math><mtext><table><mglyph><style><img src onerror=alert(1)></style></mglyph></table></mtext></math>",
        "<math><annotation-xml encoding='text/html'><img src=x onerror=alert(1)></annotation-xml><mi>x</mi></math>",
        "<noscript><p title='</noscript><img src=x onerror=alert(1)>'></noscript>",
        "<p style='background:url(https://a.example/x)' srcset='https://a.example/y'>a</p>",
        "<img src='https://a.example/track.png'><img src='//a.example/track.png'><img src='file:///etc/passwd'>",
        "<img src='data:image/svg+xml;base64,PHN2Zz4='><img src='data:text/html;base64,PHN2Zz4='>",
        "<base href='https://a.example/'><meta http-equiv=refresh content='0;url=https://a.example'>",
        "<p title='\"><img src=x onerror=alert(1)>'>a</p><p class='\"><script>'>b</p>",
        "<textarea></textarea><xmp><img onerror=x></xmp><plaintext><img onerror=x>",
        "<template><img src=x onerror=alert(1)></template><video src=x onerror=x></video>",
    ];
    for case in cases {
        // A quoted attribute value cannot start an element, so only look outside the quotes.
        let html = body(case);
        let outside: String = html.split('"').step_by(2).collect();
        let lower = outside.to_lowercase();
        for bad in [
            "<script", "onerror", "onclick", "onload", "srcset", "<iframe", "<object", "<embed", "<form", "<style",
        ] {
            assert!(!lower.contains(bad), "{case}\n{html}");
        }
        assert!(
            !html.contains("javascript:") && !html.contains(" src=\"http") && !html.contains("url(h"),
            "{html}"
        );
        assert!(!html.contains("a.example"), "{case}\n{html}");
    }
}

#[test]
fn a_drawing_cannot_name_a_file_outside_the_book() {
    let hidden = [
        r"\75rl(https://a.example/x.svg#a)",
        r"\000075 rl(https://a.example/x.svg#a)",
        r"u\72l('https://a.example/x.svg#a')",
        "url(https://a.example/x.svg#a)",
        "URL( 'https://a.example/x.svg#a' )",
        "url(//a.example/x.svg#a)",
        "url(#a) url(https://a.example/x.svg#a)",
        "url(#a),url(//a.example/x.svg#a)",
        "url(#a/**/)url(//a.example/x.svg)",
        "/**/url(https://a.example/x.svg#a)",
        "image-set('https://a.example/x.png' 1x)",
        "-webkit-image-set(url(https://a.example/x.png) 1x)",
        "image('https://a.example/x.png')",
        "src('https://a.example/x.png')",
        "cross-fade(url(//a.example/x.png), red)",
        "element(#a)",
        "var(--x, url(https://a.example/x.png))",
        "paint(x)",
        "path('M0 0')",
        "'https://a.example/x.png'",
        "https://a.example/x.png",
        "translate(url(//a.example/x))",
        "rgb(url(//a.example/x))",
    ];
    for key in super::html::FOREIGN_ATTRIBUTES {
        for value in hidden {
            let html = body(&format!("<svg><rect {key}=\"{value}\"/></svg>"));
            assert!(!html.contains("a.example"), "{key}={value}\n{html}");
            if !matches!(*key, "open" | "close" | "separators") {
                assert_eq!(html, "<svg><rect></rect></svg>", "{key}={value}");
            }
        }
    }
    for value in hidden {
        for name in ["mask", "fill", "clip-path", "background", "marker-end"] {
            let html = body(&format!("<svg><rect style=\"{name}:{value}\"/></svg>"));
            assert!(!html.contains("a.example"), "{html}");
        }
    }
    let style = r"<svg><style>rect{fill:\75rl(https://a.example/x.svg#a)}</style><rect/></svg>";
    assert_eq!(body(style), "<svg><rect></rect></svg>");
}

#[test]
fn normal_drawings_and_formulas_do_not_change() {
    let normal = [
        ("viewBox", "0 0 100.5 -20"),
        ("preserveAspectRatio", "xMidYMid meet"),
        ("width", "100%"),
        ("height", "1.5em"),
        ("d", "M10-20.5L.5,3e-2\n A1 1 0 0 1 5+5z"),
        ("points", "0,0 10,5.5 -3,4"),
        (
            "transform",
            "translate(10, -5.5) rotate(45 5 5),scale(.5)\n matrix(1 0 0 1 2 3) skewX(3)",
        ),
        ("gradientTransform", "matrix(1,0,0,-1,0,5e2)"),
        ("fill", "none"),
        ("fill", "currentColor"),
        ("fill", "#1A2b3c"),
        ("stroke", "rgb(10, 20%, 30.5)"),
        ("stroke", "hsla(120deg 50% 50% / 0.5)"),
        ("stop-color", "red"),
        ("stroke-dasharray", "4 2,1"),
        ("stroke-linejoin", "round"),
        ("text-anchor", "middle"),
        ("orient", "auto-start-reverse"),
        ("offset", "50%"),
        ("display", "none"),
        ("clip-path", "none"),
        ("open", "("),
        ("close", "⟩"),
        ("separators", ";,"),
        ("mathvariant", "bold-italic"),
        ("notation", "updiagonalstrike box"),
        ("columnalign", "left center"),
        ("lspace", "0.278em"),
    ];
    for (key, value) in normal {
        let source = format!("<svg><rect {key}=\"{value}\"/></svg>");
        assert_eq!(body(&source), format!("<svg><rect {key}=\"{value}\"></rect></svg>"));
    }
    let references = [
        ("url(#a)", "url(#b-a)"),
        ("url( '#a.1' )", "url(#b-a.1)"),
        ("URL(&quot;#图&quot;)", "url(#b-图)"),
    ];
    for key in [
        "fill",
        "stroke",
        "mask",
        "clip-path",
        "marker-start",
        "marker-mid",
        "marker-end",
    ] {
        for (value, clean) in references {
            assert_eq!(
                body(&format!("<svg><rect {key}=\"{value}\"/></svg>")),
                format!("<svg><rect {key}=\"{clean}\"></rect></svg>")
            );
        }
    }
    assert_eq!(
        body("<svg><text font-family=\"'Songti SC', 宋体, serif\">a</text></svg>"),
        "<svg><text font-family=\"&quot;b-Songti SC&quot;,&quot;Songti SC&quot;,&quot;b-宋体&quot;,&quot;宋体&quot;,serif\">a</text></svg>"
    );
    assert_eq!(
        body("<svg><rect fill='url(#a) #fff'/></svg>"),
        "<svg><rect fill=\"url(#b-a) #fff\"></rect></svg>"
    );
}

#[test]
fn web_links_stay_as_data() {
    assert_eq!(
        body("<a href='https://a.example/?a=1&amp;b=2' target=_blank>x</a>"),
        "<a data-href=\"https://a.example/?a=1&amp;b=2\">x</a>"
    );
}

#[test]
fn xhtml_can_close_any_element_with_a_slash() {
    let unit = clean(
        "a.xhtml",
        "<html><head><title/><script src='x'/><style/></head><body><p><a id='x'/>one<i/> two</p><div/><p>three</p></body></html>",
    );
    assert_eq!(unit.text, "one two\u{0}three".replace('\u{0}', ""));
    assert_eq!(unit.html.matches("<i>").count(), 1);
    assert_eq!(unit.anchors["x"], 0);
}

#[test]
fn reads_entities_and_cdata() {
    let source = "<!DOCTYPE html [ <!ENTITY pub \"A &amp; B\"> ]><html><body><p>&pub;&nbsp;&mdash;<![CDATA[<x> & y]]></p></body></html>";
    assert_eq!(clean("a", source).text, "A & B\u{a0}—<x> & y");
}

#[test]
fn a_cover_drawing_becomes_a_picture() {
    let unit = clean(
        "text/a.xhtml",
        "<svg viewBox='0 0 1 1'><image xlink:href='../c.jpg' width='1'/></svg>",
    );
    assert_eq!(unit.slots[0].1, Slot::Image { path: "c.jpg".into() });
    assert!(unit.html.contains("<img>"));
}

#[test]
fn very_deep_and_unclosed_files_stay_fast() {
    let start = std::time::Instant::now();
    for tag in [
        "<div>",
        "<b>",
        "<span><p>",
        "<table><tr><td>",
        "<ul><li>",
        "<svg><g>",
        "<a id=x href=y>",
    ] {
        let unit = clean("a", &format!("{}end", tag.repeat(60_000)));
        assert!(unit.text.ends_with("end"), "{tag}");
    }
    assert!(start.elapsed().as_secs() < 30, "{:?}", start.elapsed());
}

/// Awkward chapters. The browser test e2e/reader-text.spec.ts reads the same file and compares the text.
const TEXT_CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/plain-text.json");

fn text_case(source: &str) -> Value {
    let unit = clean("a.xhtml", source);
    assert_eq!(unit.length as usize, unit.text.encode_utf16().count());
    json!({ "source": source, "html": unit.html, "text": unit.text })
}

#[test]
fn the_text_of_awkward_chapters_is_known() {
    // `PAIGE_UPDATE=1 cargo test awkward` writes the expected values again.
    let saved: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(TEXT_CASES).unwrap()).unwrap();
    let new: Vec<Value> = saved
        .iter()
        .map(|case| text_case(case["source"].as_str().unwrap()))
        .collect();
    if std::env::var_os("PAIGE_UPDATE").is_some() {
        std::fs::write(TEXT_CASES, serde_json::to_string_pretty(&new).unwrap() + "\n").unwrap();
        return;
    }
    for (old, new) in saved.iter().zip(&new) {
        assert_eq!(old, new);
    }
}

/// Writes many random chapters for a comparison in the browser:
/// `PAIGE_RANDOM=/tmp/random.json cargo test -p paige-core random_chapters -- --ignored`
#[test]
#[ignore = "only for a manual comparison with browsers"]
fn random_chapters() {
    const PARTS: &[&str] = &[
        "<p>",
        "</p>",
        "<div>",
        "</div>",
        "<b>",
        "</b>",
        "<i>",
        "</i>",
        "<a href='#x'>",
        "</a>",
        "<a id='y'/>",
        "<table>",
        "</table>",
        "<tr>",
        "</tr>",
        "<td>",
        "</td>",
        "<caption>",
        "<col>",
        "<ul>",
        "</ul>",
        "<li>",
        "</li>",
        "<pre>",
        "</pre>",
        "<br/>",
        "<hr/>",
        "<ruby>",
        "</ruby>",
        "<rt>",
        "<rp>",
        "<h1>",
        "</h1>",
        "<h2>",
        "<svg>",
        "</svg>",
        "<g>",
        "<text>",
        "</text>",
        "<math>",
        "</math>",
        "<mi>",
        "</mi>",
        "<mtext>",
        "</mtext>",
        "<span/>",
        "<span>",
        "</span>",
        "<font color=red>",
        "</font>",
        "<form>",
        "</form>",
        "<select><option>",
        "</select>",
        "<button>",
        "<dl>",
        "<dt>",
        "<dd>",
        "</dl>",
        "<center>",
        "<nobr>",
        "<section>",
        "</section>",
        "<x-a>",
        "</x-a>",
        "<title/>",
        "<!-- c -->",
        "<![CDATA[ <q> ]]>",
        "&nbsp;",
        "&amp;",
        "&lt;",
        "&#13;",
        "&#0;",
        "&copy",
        "&bogus;",
        "\r\n",
        "\n",
        " ",
        "\t",
        "月光",
        "😀",
        "a",
        "b c",
        "\u{3000}",
        "<",
        ">",
        "&",
        "\"",
        "\u{0}",
        "\u{feff}",
        "\u{ad}",
        "e\u{301}",
    ];
    let mut state: u64 = 88_172_645_463_325_252;
    let mut next = |limit: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % limit as u64) as usize
    };
    let cases: Vec<Value> = (0..20_000)
        .map(|_| {
            let count = 1 + next(40);
            let source: String = (0..count).map(|_| PARTS[next(PARTS.len())]).collect();
            text_case(&source)
        })
        .collect();
    std::fs::write(
        std::env::var("PAIGE_RANDOM").unwrap(),
        serde_json::to_string(&cases).unwrap(),
    )
    .unwrap();
}

// ---- Packages ----

#[test]
fn reads_the_metadata() {
    let metadata = r##"<dc:title id="t">呐喊 &amp; 彷徨</dc:title><dc:language>zh-CN</dc:language>
        <dc:creator id="a">鲁迅</dc:creator><dc:creator id="b">译者</dc:creator><dc:creator>周树人</dc:creator>
        <meta refines="#b" property="role">trl</meta><meta name="cover" content="i1"/>
        <dc:description>&lt;p&gt;短篇&lt;/p&gt;&lt;p&gt;小说集&lt;/p&gt;</dc:description>"##;
    let bytes = book_with(metadata, "", &[("a.xhtml", b"<p>a</p>"), ("i/c.png", b"x")]);
    let expected = Metadata {
        title: "呐喊 & 彷徨".into(),
        author: "鲁迅、周树人".into(),
        language: "zh-CN".into(),
        description: Some("短篇 小说集".into()),
        cover: Some("i/c.png".into()),
    };
    assert_eq!(inspect(&bytes).unwrap(), expected);
}

#[test]
fn opens_books_without_metadata_or_container() {
    let bytes = zip(&[
        (
            "x/book.opf",
            b"<package><manifest><item id=a href=A.HTML /></manifest></package>",
        ),
        ("x/a.html", b"<p>a"),
    ]);
    assert_eq!(inspect(&bytes).unwrap(), Metadata::default());
}

#[test]
fn rejects_files_that_are_not_books() {
    let text: Vec<u8> = b"hello".to_vec();
    for bytes in [
        text,
        Vec::new(),
        zip(&[("a.txt", b"x")]),
        zip(&[("a.opf", b"<package/>")]),
    ] {
        assert_eq!(inspect(&bytes).unwrap_err().code, "badBook");
    }
    let whole = book(&[("a.xhtml", b"<p>a</p>")]);
    assert_eq!(inspect(&whole[..whole.len() / 2]).unwrap_err().code, "badBook");
}

#[test]
fn a_damaged_file_does_not_panic() {
    let whole = book(&[("a.xhtml", "<p>月光</p>".repeat(50).as_bytes()), ("toc.ncx", b"<ncx/>")]);
    for index in (0..whole.len()).step_by(3) {
        let mut damaged = whole.clone();
        damaged[index] ^= 0xff;
        let _ = inspect(&damaged);
    }
}

fn with_encryption(algorithm: &str) -> Vec<u8> {
    let package = opf("", "", &[("a.xhtml", b"")]);
    let encryption = format!(
        "<encryption><enc:EncryptedData><enc:EncryptionMethod Algorithm=\"{algorithm}\"/><enc:CipherData>\
         <enc:CipherReference URI=\"OEBPS/f.otf\"/></enc:CipherData></enc:EncryptedData></encryption>"
    );
    zip(&[
        ("META-INF/container.xml", CONTAINER.as_bytes()),
        ("META-INF/encryption.xml", encryption.as_bytes()),
        ("OEBPS/content.opf", package.as_bytes()),
        ("OEBPS/a.xhtml", b"<p>a</p>"),
    ])
}

#[test]
fn finds_copy_protection_but_accepts_changed_fonts() {
    let aes = with_encryption("http://www.w3.org/2001/04/xmlenc#aes128-cbc");
    assert_eq!(inspect(&aes).unwrap_err().code, "drm");
    assert!(inspect(&with_encryption("http://www.idpf.org/2008/embedding")).is_ok());
}

#[test]
fn restores_changed_fonts() {
    let mut bytes = b"OTTO font".to_vec();
    decipher(&mut bytes, FontCipher::Idpf, " urn:uuid:1 ");
    assert_ne!(bytes, b"OTTO font");
    decipher(&mut bytes, FontCipher::Idpf, "urn:uuid:1");
    assert_eq!(bytes, b"OTTO font");
    let mut bytes = vec![0; 2000];
    decipher(
        &mut bytes,
        FontCipher::Adobe,
        "urn:uuid:01020304-0506-0708-090a-0b0c0d0e0f10",
    );
    assert_eq!(
        (bytes[0], bytes[15], bytes[16], bytes[1023], bytes[1024]),
        (1, 16, 1, 16, 0)
    );
}

#[test]
fn a_zip_bomb_stops_at_the_limit() {
    let zeros = vec![b' '; archive::MAX_TEXT as usize + 1];
    let bytes = book(&[("a.xhtml", &zeros)]);
    assert!(bytes.len() < 100_000);
    let mut archive = Archive::new(Cursor::new(&bytes)).unwrap();
    assert_eq!(archive.text("OEBPS/a.xhtml").unwrap_err().code, "tooLarge");
}

// ---- Commands ----

const NCX: &[u8] = br##"<ncx><navMap>
    <navPoint><navLabel><text>Part 1</text></navLabel>
        <navPoint><navLabel><text>One</text></navLabel><content src="text/a%20b.xhtml"/></navPoint>
        <navPoint><navLabel><text>Two &amp; more</text></navLabel><content src="Text/C.xhtml#s2"/></navPoint>
    </navPoint>
    <navPoint><navLabel><text>Lost</text></navLabel><content src="gone.xhtml"/></navPoint>
</navMap></ncx>"##;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x05\0\0\0\x07\x08\x06\0\0\0\0\0\0\0";

fn normal() -> Vec<u8> {
    book_with(
        "<dc:title>T</dc:title>",
        "toc=\"i4\"",
        &[
            (
                "text/a b.xhtml",
                b"<html lang='en'><head><link rel='stylesheet' href='../s/a.css'/></head><body class='x'>\
                  <p>One <a href='c.xhtml#s2'>link</a></p><img src='../i/p.png' alt='P'/><img src='gone.png'/></body></html>",
            ),
            ("text/c.xhtml", b"<h2>Two</h2><p>start</p><p id='s2'>second</p>"),
            ("s/a.css", b"@import 'b.css'; .x p{color:red} @font-face{font-family:F;src:url(../f.ttf)}"),
            ("s/b.css", b"@import 'a.css'; p{margin:0}"),
            ("toc.ncx", NCX),
            ("i/p.png", PNG),
        ],
    )
}

#[tokio::test]
async fn opens_a_book() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
    assert_eq!(detail["direction"], "ltr");
    assert_eq!(detail["book"]["ready"], true);
    assert_eq!(
        detail["units"],
        json!([
            { "unit": "text/a b.xhtml", "length": 8, "title": "Part 1" },
            { "unit": "text/c.xhtml", "length": 14, "title": "Two & more" },
        ])
    );
    assert_eq!(
        detail["toc"],
        json!([{ "title": "Part 1", "unit": "text/a b.xhtml", "start": 0, "children": [
            { "title": "One", "unit": "text/a b.xhtml", "start": 0, "children": [] },
            { "title": "Two & more", "unit": "text/c.xhtml", "start": 8, "children": [] },
        ]}])
    );
    assert_eq!(text(&app, &id, "text/c.xhtml").await.unwrap(), "Twostartsecond");
}

#[tokio::test]
async fn returns_a_clean_unit() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    let unit = app
        .call("book.unit", json!({ "id": id, "unit": "text/a b.xhtml" }))
        .await
        .unwrap();
    assert_eq!(
        unit["html"],
        "<div class=\"book-body b-x\" lang=\"en\"><p>One <a data-unit=\"text/c.xhtml\" data-start=\"8\">link</a></p>\
         <img alt=\"P\" data-src=\"i/p.png\" width=\"5\" height=\"7\"><img></div>"
    );
    assert_eq!(
        unit["css"],
        ".book-text p{margin:0;}\n.book-text .b-x p{color:red;}\n\
         @font-face{font-family:\"b-F\";src:url(\"paige:f.ttf\");}\n"
    );
    let missing = app.call("book.unit", json!({ "id": id, "unit": "../../../a" })).await;
    assert_eq!(missing.unwrap_err().code, "notFound");
}

/// Some makers cut a book into files of one size, so the mark of a chapter can be the last thing in the file before it.
#[tokio::test]
async fn a_link_to_the_empty_end_of_a_file_opens_the_next_file() {
    let (_dir, app) = app();
    let contents = b"<a href='b.xhtml#two'>2</a><a href='b.xhtml#one'>1</a><a href='b.xhtml#cut'>c</a>\
        <a href='c.xhtml#p'>p</a><a href='c.xhtml#end'>e</a>";
    let files: [(&str, &[u8]); 3] = [
        ("a.xhtml", contents),
        (
            "b.xhtml",
            b"<p>First</p><p id='one'>last</p><hr/><p><a id='two'> </a></p> <p id='cut'/>\n",
        ),
        (
            "c.xhtml",
            b"<h2>Two</h2><p id='p'><img src='p.png'/></p><p id='end'></p>",
        ),
    ];
    let id = import(&app, book(&files)).await;
    let unit = app
        .call("book.unit", json!({ "id": id, "unit": "a.xhtml" }))
        .await
        .unwrap();
    let html = unit["html"].as_str().unwrap();
    let targets: Vec<&str> = html
        .split("data-unit=")
        .skip(1)
        .filter_map(|part| part.split('>').next())
        .collect();
    assert_eq!(
        targets,
        [
            r#""c.xhtml" data-start="0""#,
            r#""b.xhtml" data-start="5""#,
            r#""c.xhtml" data-start="0""#,
            // A picture has no text, but there is something to see.
            r#""c.xhtml" data-start="3""#,
            r#""c.xhtml" data-start="3""#,
        ]
    );
}

#[tokio::test]
async fn resources_are_only_pictures_and_fonts_of_the_book() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    assert_eq!(
        app.resource(&id, "i/p.png").await.unwrap(),
        ("image/png".into(), PNG.to_vec())
    );
    for path in [
        "text/c.xhtml",
        "content.opf",
        "/META-INF/container.xml",
        "../../../../etc/passwd",
        "gone.png",
    ] {
        assert_eq!(app.resource(&id, path).await.unwrap_err().code, "notFound", "{path}");
    }
}

#[tokio::test]
async fn saves_the_place_and_finds_it_again() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    let place = json!({ "unit": "text/c.xhtml", "start": 3, "end": 3, "quote": "second" });
    app.put("progress", &id, &json!({ "seconds": 40 })).unwrap();
    let args = json!({ "id": id, "place": place, "progress": 1.5 });
    app.call("book.savePlace", args.clone()).await.unwrap();
    app.call("book.savePlace", args).await.unwrap();
    let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
    assert_eq!(
        detail["place"],
        json!({ "unit": "text/c.xhtml", "start": 8, "end": 8, "quote": "second" })
    );
    assert_eq!(detail["book"]["progress"], 1.0);
    let saved: Progress = app.store().unwrap().get("progress", &id).unwrap().unwrap();
    assert_eq!(saved.seconds, 40, "the time of an older version stays");
}

#[tokio::test]
async fn an_opening_changes_the_shelf_and_no_synced_record() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    let store = app.store().unwrap();
    let place = json!({ "unit": "text/c.xhtml", "start": 3, "end": 3, "quote": "" });
    store
        .put(
            "progress",
            &id,
            &json!({ "place": place, "progress": 0.5, "openedAt": 7 }),
        )
        .unwrap();
    let before = store.changes(0, 100).unwrap();
    let opened = |detail: &Value| detail["book"]["openedAt"].as_u64().unwrap();

    // The reader needs the time of the last reading, also when it asks two times.
    for _ in 0..2 {
        let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
        assert_eq!(opened(&detail), 7);
    }
    assert_eq!(store.changes(0, 100).unwrap(), before);
    let books = app.call("library.list", Value::Null).await.unwrap();
    assert!(books[0]["openedAt"].as_u64().unwrap() > 7);
    assert_eq!(books[0]["progress"], 0.5);

    // A later reading on another device counts too.
    let later = super::now_ms() + 60_000;
    store.put("progress", &id, &json!({ "openedAt": later })).unwrap();
    let books = app.call("library.list", Value::Null).await.unwrap();
    assert_eq!(books[0]["openedAt"], later);
}

#[tokio::test]
async fn searches_all_chapters() {
    let (_dir, app) = app();
    let id = import(&app, normal()).await;
    let hits = app
        .call("book.search", json!({ "id": id, "query": "S" }))
        .await
        .unwrap();
    assert_eq!(hits.as_array().unwrap().len(), 2);
    assert_eq!(
        hits[1]["place"],
        json!({ "unit": "text/c.xhtml", "start": 8, "end": 9, "quote": "s" })
    );
    assert_eq!(
        app.call("book.search", json!({ "id": id, "query": " " }))
            .await
            .unwrap(),
        json!([])
    );
}

#[tokio::test]
async fn the_same_file_is_the_same_book() {
    let (_dir, app) = app();
    let first = app.import("a.epub", normal()).await.unwrap();
    let second = app.import("b.epub", normal()).await.unwrap();
    assert_eq!(first, second);
    let untitled = book_with("", "", &[("a.xhtml", b"<p>a</p>")]);
    assert_eq!(
        app.import("dir/我的书.epub", untitled).await.unwrap()["title"],
        "我的书"
    );
    assert_eq!(app.import("a.epub", b"x".to_vec()).await.unwrap_err().code, "badBook");
}

#[tokio::test]
async fn reads_epub_3_contents_and_direction() {
    let nav =
        br##"<html xmlns:epub="x"><body><nav epub:type="landmarks"><ol><li><a href="b.xhtml">no</a></li></ol></nav>
        <nav epub:type="toc"><h1>Contents</h1><ol><li><a href="a.xhtml">A <b>one</b></a></li>
        <li><span>Group</span><ol><li><a href="b.xhtml#x">B</a></li></ol></li></ol></nav></body></html>"##;
    let files: &[(&str, &[u8])] = &[
        ("nav.xhtml", nav),
        ("a.xhtml", b"<p>a</p>"),
        ("b.xhtml", b"<p>bb</p><p id='x'>c</p>"),
    ];
    let (_dir, app) = app();
    let bytes = book_with(
        "<dc:language>ar</dc:language>",
        "page-progression-direction=\"rtl\"",
        files,
    );
    let id = import(&app, bytes).await;
    let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
    assert_eq!(detail["direction"], "rtl");
    assert_eq!(detail["toc"][0]["title"], "A one");
    assert_eq!(detail["toc"][1]["start"], 2);
    assert_eq!(detail["toc"][1]["children"][0]["title"], "B");
}

#[tokio::test]
async fn vertical_chinese_books_turn_from_left_to_right() {
    let files: &[(&str, &[u8])] = &[
        ("a.xhtml", b"<p>a</p>"),
        ("a.css", b"body{-epub-writing-mode:vertical-rl}"),
    ];
    let (_dir, app) = app();
    let bytes = book_with(
        "<dc:language>zh-TW</dc:language>",
        "page-progression-direction=\"rtl\"",
        files,
    );
    let id = import(&app, bytes).await;
    let detail = app.call("book.open", json!({ "id": id })).await.unwrap();
    assert_eq!(detail["direction"], "ltr");
}

#[tokio::test]
async fn reads_old_chinese_books_with_gbk_text_and_names() {
    let (chapter, _, _) = encoding_rs::GB18030
        .encode("<?xml version='1.0' encoding='gb2312'?><html><body><p>今天晚上，很好的月光。</p></body></html>");
    let (_dir, app) = app();
    let id = import(&app, book(&[("a.xhtml", &chapter)])).await;
    assert_eq!(text(&app, &id, "a.xhtml").await.unwrap(), "今天晚上，很好的月光。");
}

// ---- Small files that need much memory or time ----

#[test]
fn unclosed_formatting_does_not_multiply_the_chapter() {
    // The HTML algorithm opens each unclosed element again in every later paragraph.
    let paragraphs = |count: usize, start: &str| -> String {
        (0..count)
            .map(|id| format!("{start}<p><b id=x{id}><i class=y{id}>字</p>"))
            .collect()
    };
    let sources = [
        (0..1000).map(|id| format!("<p><b id=x{id}></p>")).collect(),
        paragraphs(8000, ""),
        format!(
            "<table><tr><td>{}</table>{}",
            paragraphs(3000, ""),
            paragraphs(3000, "")
        ),
        format!("{}{}", paragraphs(3000, "<table><tr><td>"), "<p>字</p>".repeat(3000)),
        format!("{}{}", "<b><i><font size=2><u>".repeat(5000), "<p>字".repeat(20_000)),
    ];
    for source in sources {
        let tree = super::html::parse(&source);
        assert!(tree.below(0).count() < source.len(), "{}", &source[..60]);
        let unit = clean("a", &source);
        assert!(
            unit.html.len() < source.len() * 10,
            "{} bytes became {} bytes",
            source.len(),
            unit.html.len()
        );
        // The text stays complete.
        assert_eq!(unit.text.matches('字').count(), source.matches('字').count());
    }
}

#[test]
fn a_few_unclosed_elements_work_as_in_a_browser() {
    let html = body("<p><b>a<p>b<p><i>c</b>d");
    assert_eq!(html, "<p><b>a</b></p><p><b>b</b></p><p><b><i>c</i></b><i>d</i></p>");
    // An old book with one element that stays open for the whole chapter.
    let long = body(&format!("<p><font class=k></p>{}", "<p>a</p>".repeat(5000)));
    assert_eq!(long.matches("<span class=\"b-k\">").count(), 5001);
}

#[test]
fn an_id_stays_unique() {
    assert_eq!(body("<p id=a>1</p><p id=a>2</p>"), "<p id=\"b-a\">1</p><p>2</p>");
}

#[test]
fn many_authors_do_not_stop_the_import() {
    let creators: String = (0..50_000)
        .map(|id| format!("<dc:creator id='c{id}'>a</dc:creator><meta refines='#c{id}' property='role'>aut</meta>"))
        .collect();
    let bytes = book_with(&creators, "", &[("a.xhtml", b"<p>a</p>")]);
    let start = std::time::Instant::now();
    let author = inspect(&bytes).unwrap().author;
    assert_eq!(author.matches('a').count(), 50);
    // The old way compared each author with each role and needed minutes.
    assert!(start.elapsed().as_secs() < 20);
}

#[test]
fn end_tags_without_effect_do_not_remove_the_limit() {
    // In a table cell, the parser ignores the end tag of an element that started outside the table.
    // The elements stay open, but the counter of the limit goes back to zero.
    let source = format!(
        "<p>{}</p><table><tr><td>{}</table>{}",
        (0..300).map(|id| format!("<b id=x{id}>")).collect::<String>(),
        "</b>".repeat(300),
        "<p>字".repeat(1000)
    );
    let made = super::html::parse(&source).below(0).count();
    assert!(made < source.len(), "{} bytes became {made} elements", source.len());
}

#[test]
fn a_chapter_has_an_absolute_limit_and_keeps_its_text() {
    let count = super::html::MAX_NODES;
    let sources = [
        "<p>字".repeat(count),
        "字<!---->".repeat(count),
        // The limit comes inside an element whose content stays out. The text after it is not a part of that element.
        "<style></style>字".repeat(count),
        format!("<br>{}", "<style></style>字".repeat(count)),
        format!("<video>{}</video>{}", "<i></i>".repeat(count), "字".repeat(count)),
    ];
    for (index, source) in sources.iter().enumerate() {
        let nodes = super::html::parse(source).below(0).count();
        assert!(nodes < count + 1000, "source {index}: {nodes} nodes");
        let text = clean("a", source).text;
        assert_eq!(text.matches('字').count(), count, "source {index}");
    }
    let words = format!("{}<p>one<p>t<b>w</b>o", "<br>".repeat(count));
    assert_eq!(clean("a", &words).text.trim(), "one\ntwo");
}

#[test]
fn copies_of_a_long_attribute_have_a_limit() {
    // One unclosed element, and a copy of it in each paragraph.
    let long = "k".repeat(100_000);
    let paragraphs = "<p>字".repeat(20_000);
    let unit = clean("a", &format!("<p><font class={long}>{paragraphs}"));
    assert!(unit.size() < 100_000_000, "{} bytes", unit.size());
    assert_eq!(unit.text.matches('字').count(), 20_000);
    let unit = clean("a", &format!("<p><a href={long}>{paragraphs}"));
    assert!(unit.size() < 100_000_000, "{} bytes", unit.size());

    let contents = format!("<nav><ol><p><a href={long}>{}</ol></nav>", "<li>字".repeat(20_000));
    let toc = super::package::nav_toc(&contents, "nav.xhtml");
    let size: usize = toc
        .iter()
        .filter_map(|entry| entry.target.as_ref())
        .map(|target| target.0.len())
        .sum();
    assert!(!toc.is_empty() && size < 100_000_000, "{size} bytes");
}

#[test]
fn many_chapters_with_copies_are_too_large_for_one_book() {
    let chapter = format!("<p><font class={}>{}", "k".repeat(100_000), "<p>字".repeat(1000));
    let names: Vec<String> = (0..24).map(|id| format!("{id}.xhtml")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|name| (name.as_str(), chapter.as_bytes())).collect();
    let bytes = book(&files);
    assert!(bytes.len() < 1_000_000);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a.epub");
    std::fs::write(&file, bytes).unwrap();
    let spine: Vec<String> = names.iter().map(|name| format!("OEBPS/{name}")).collect();
    assert_eq!(super::read_units(&file, &spine).unwrap_err().code, "tooLarge");
    assert_eq!(super::read_units(&file, &spine[..1]).unwrap().len(), 1);
}

#[test]
fn attributes_without_a_value_do_not_multiply() {
    // Each paragraph opens `<b>` again, with a copy of all its attributes. The byte limit counts only the values.
    let names: String = (0..2000).map(|id| format!(" a{id}")).collect();
    let source = format!("<p><b{names}></p>{}", "<p>字</p>".repeat(1000));
    let tree = super::html::parse(&source);
    let copies = tree
        .below(0)
        .filter(|node| tree.attribute(*node, "a1999").is_some())
        .count();
    assert!(
        copies * 2000 < source.len() * 10,
        "{} bytes became {} attributes",
        source.len(),
        copies * 2000
    );
}

#[tokio::test]
async fn chapters_with_the_same_start_have_text() {
    let nav = br##"<html xmlns:epub="x"><body><nav epub:type="toc"><ol><li><a href="a.xhtml">Part One</a></li>
        <li><a href="a.xhtml">Chapter 1</a></li><li><a href="b.xhtml">Chapter 2</a></li></ol></nav></body></html>"##;
    let files: [(&str, &[u8]); 3] = [
        ("nav.xhtml", nav),
        ("a.xhtml", b"<html><body><p>first</p></body></html>"),
        ("b.xhtml", b"<html><body><p>second</p></body></html>"),
    ];
    let (_dir, app) = app();
    let imported = app.import("t.epub", book(&files)).await.unwrap();
    let id = imported["id"].as_str().unwrap();
    let chapters = lookup::read(&app, id, &[1, 2, 3], None, 300).await.unwrap();
    let texts: Vec<&str> = chapters.iter().map(|chapter| chapter.text.as_str()).collect();
    assert_eq!(texts, ["first", "first", "second"]);
}
