//! Reads OPDS 1.2 (Atom) and OPDS 2.0 (JSON) catalogs. All values are data from a stranger.

use reqwest::Url;
use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Error, Result};

const MAX_ITEMS: usize = 500;
const MAX_TITLE: usize = 500;
const MAX_DESCRIPTION: usize = 5000;
const ACQUISITION: &str = "http://opds-spec.org/acquisition";
const IMAGE: &str = "http://opds-spec.org/image";

/// The same shape as `OnlineBook` in src/commands.ts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineBook {
    #[serde(default)]
    pub source_id: String,
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_url: Option<String>,
}

#[derive(Debug, Default)]
pub struct Page {
    pub items: Vec<OnlineBook>,
    pub next: Option<Url>,
    pub search: Option<Search>,
}

#[derive(Debug, PartialEq)]
pub enum Search {
    /// An address with a place for the search text.
    Template(String),
    /// An OpenSearch description that contains the template.
    Description(Url),
}

fn not_a_catalog() -> Error {
    Error::new("notCatalog", "the address is not an OPDS catalog")
}

pub fn parse(bytes: &[u8], base: &Url) -> Result<Page> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| not_a_catalog())?
        .trim_start_matches('\u{feff}')
        .trim_start();
    let mut page = if text.starts_with('{') {
        parse_json(&serde_json::from_str(text).map_err(|_| not_a_catalog())?, base)?
    } else {
        parse_atom(&document(text)?, base)?
    };
    page.items.retain(|item| !item.title.is_empty());
    page.items.truncate(MAX_ITEMS);
    Ok(page)
}

/// roxmltree reads no external entities, and it refuses a DTD.
fn document(text: &str) -> Result<Document<'_>> {
    Document::parse(text).map_err(|_| not_a_catalog())
}

// ---- OPDS 1.2 ----

fn children<'a, 'input: 'a>(node: Node<'a, 'input>, name: &'static str) -> impl Iterator<Item = Node<'a, 'input>> {
    node.children().filter(move |child| child.tag_name().name() == name)
}

fn child_text(node: Node, name: &'static str) -> String {
    children(node, name).next().map(all_text).unwrap_or_default()
}

fn all_text(node: Node) -> String {
    node.descendants()
        .filter(Node::is_text)
        .filter_map(|part| part.text())
        .collect()
}

fn parse_atom(document: &Document, base: &Url) -> Result<Page> {
    let root = document.root_element();
    match root.tag_name().name() {
        "feed" => {}
        "entry" => {
            return Ok(Page {
                items: vec![atom_entry(root, base)],
                ..Page::default()
            });
        }
        _ => return Err(not_a_catalog()),
    }
    let mut page = Page {
        items: children(root, "entry")
            .take(MAX_ITEMS)
            .map(|entry| atom_entry(entry, base))
            .collect(),
        ..Page::default()
    };
    for link in children(root, "link") {
        let (rel, kind, href) = attributes(link);
        match rel {
            "next" => page.next = base.join(href).ok(),
            "search" if kind.contains("opensearchdescription") => {
                // A direct template is better, because it needs one request less.
                if page.search.is_none() {
                    page.search = base.join(href).ok().map(Search::Description);
                }
            }
            "search" if href.contains("{searchTerms") => page.search = Some(Search::Template(href.into())),
            _ => {}
        }
    }
    Ok(page)
}

fn attributes<'a>(link: Node<'a, '_>) -> (&'a str, &'a str, &'a str) {
    let get = |name| link.attribute(name).unwrap_or_default();
    (get("rel"), get("type"), get("href"))
}

fn atom_entry(entry: Node, base: &Url) -> OnlineBook {
    let authors: Vec<String> = children(entry, "author")
        .map(|author| child_text(author, "name"))
        .collect();
    let description = children(entry, "summary")
        .chain(children(entry, "content"))
        .map(|node| match node.attribute("type") {
            Some("xhtml") => plain(node.document().input_text().get(node.range()).unwrap_or_default()),
            Some("html" | "text/html") => plain(&all_text(node)),
            _ => plain_if_html(&all_text(node)),
        })
        .find(|text| !text.is_empty());
    let mut book = OnlineBook {
        title: line(&child_text(entry, "title")),
        author: line(&authors.join(", ")),
        language: Some(line(&child_text(entry, "language"))).filter(|text| !text.is_empty()),
        description,
        ..OnlineBook::default()
    };
    let mut thumbnail = None;
    for link in children(entry, "link") {
        let (rel, kind, href) = attributes(link);
        let address = || base.join(href).ok().map(String::from);
        if is_download(rel, kind) {
            book.download_url = book.download_url.or_else(address);
        } else if rel == format!("{IMAGE}/thumbnail") {
            thumbnail = thumbnail.or_else(address);
        } else if rel == IMAGE {
            book.cover_url = book.cover_url.or_else(address);
        } else if kind.contains("application/atom+xml") && is_folder(rel, kind) {
            book.catalog_url = book.catalog_url.or_else(address);
        }
    }
    finish(book, thumbnail)
}

fn is_download(rel: &str, kind: &str) -> bool {
    kind.starts_with("application/epub+zip")
        && rel
            .strip_prefix(ACQUISITION)
            .is_some_and(|rest| matches!(rest, "" | "/open-access"))
}

/// The links `related` and `up` do not describe the entry itself.
fn is_folder(rel: &str, kind: &str) -> bool {
    matches!(rel, "" | "subsection" | "collection" | "http://opds-spec.org/featured")
        || rel.starts_with("http://opds-spec.org/sort/")
        || (rel == "alternate" && kind.contains("type=entry"))
}

fn finish(mut book: OnlineBook, thumbnail: Option<String>) -> OnlineBook {
    book.cover_url = thumbnail
        .or(book.cover_url)
        .filter(|address| address.starts_with("https:") || address.starts_with("http:"));
    if book.download_url.is_some() {
        book.catalog_url = None;
    }
    book
}

// ---- OPDS 2.0 ----

fn parse_json(root: &Value, base: &Url) -> Result<Page> {
    let known = ["navigation", "publications", "groups", "links"];
    if !root.is_object() || !known.iter().any(|name| root[name].is_array()) {
        return Err(not_a_catalog());
    }
    let mut page = Page::default();
    if root["publications"].is_null() && root["navigation"].is_null() && has_download(root) {
        page.items.push(publication(root, base));
    }
    section(root, base, &mut page.items);
    for group in array(&root["groups"]) {
        section(group, base, &mut page.items);
    }
    for link in array(&root["links"]) {
        let href = text(&link["href"]);
        if has_rel(link, "next") {
            page.next = base.join(href).ok();
        } else if has_rel(link, "search") && link["templated"] == true {
            page.search = Some(Search::Template(href.into()));
        }
    }
    Ok(page)
}

fn section(node: &Value, base: &Url, items: &mut Vec<OnlineBook>) {
    for link in array(&node["navigation"]) {
        items.push(OnlineBook {
            title: line(text(&link["title"])),
            catalog_url: base.join(text(&link["href"])).ok().map(String::from),
            ..OnlineBook::default()
        });
    }
    for item in array(&node["publications"]) {
        items.push(publication(item, base));
    }
}

fn has_download(publication: &Value) -> bool {
    array(&publication["links"]).iter().any(is_json_download)
}

fn is_json_download(link: &Value) -> bool {
    rels(link).any(|rel| is_download(rel, text(&link["type"])))
}

fn publication(item: &Value, base: &Url) -> OnlineBook {
    let metadata = &item["metadata"];
    let links = array(&item["links"]);
    let address = |link: &Value| base.join(text(&link["href"])).ok().map(String::from);
    let book = OnlineBook {
        title: line(name(&metadata["title"])),
        author: line(&names(&metadata["author"]).join(", ")),
        language: names(&metadata["language"]).first().map(|language| line(language)),
        description: Some(plain_if_html(text(&metadata["description"]))).filter(|text| !text.is_empty()),
        download_url: links.iter().find(|link| is_json_download(link)).and_then(address),
        catalog_url: links
            .iter()
            .find(|link| has_rel(link, "self") && text(&link["type"]).starts_with("application/opds-publication+json"))
            .and_then(address),
        ..OnlineBook::default()
    };
    // The smallest image that is large enough for a list.
    let images = array(&item["images"]);
    let width = |image: &&Value| image["width"].as_u64().unwrap_or(u64::MAX);
    let image = images
        .iter()
        .filter(|image| width(image) >= 200)
        .min_by_key(width)
        .or(images.first())
        .and_then(address);
    finish(book, image)
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn rels(link: &Value) -> impl Iterator<Item = &str> {
    let rel = &link["rel"];
    rel.as_str().into_iter().chain(array(rel).iter().map(text))
}

fn has_rel(link: &Value, wanted: &str) -> bool {
    rels(link).any(|rel| rel == wanted)
}

/// A name is a text, a text for each language, or an object with a `name`.
fn name(value: &Value) -> &str {
    match value {
        Value::Object(map) => map
            .get("name")
            .or_else(|| map.values().find(|value| value.is_string()))
            .map_or("", name),
        _ => text(value),
    }
}

fn names(value: &Value) -> Vec<&str> {
    let all = match value {
        Value::Array(items) => items.iter().map(name).collect(),
        _ => vec![name(value)],
    };
    all.into_iter().filter(|name| !name.is_empty()).collect()
}

// ---- Search ----

/// Reads the template for catalogs from an OpenSearch description.
pub fn search_template(bytes: &[u8]) -> Result<String> {
    let text = std::str::from_utf8(bytes).map_err(|_| no_search())?;
    let document = document(text.trim_start_matches('\u{feff}').trim_start()).map_err(|_| no_search())?;
    children(document.root_element(), "Url")
        .filter(|url| {
            url.attribute("type")
                .is_some_and(|kind| kind.contains("application/atom+xml"))
        })
        .find_map(|url| url.attribute("template"))
        .map(String::from)
        .ok_or_else(no_search)
}

pub fn no_search() -> Error {
    Error::new("noSearch", "the catalog has no search")
}

/// Puts the search text into a template of OpenSearch or OPDS 2.0.
pub fn expand(template: &str, query: &str) -> String {
    let query = encode(query);
    let mut result = String::new();
    let mut rest = template;
    while let Some((before, after)) = rest.split_once('{') {
        let Some((names, after)) = after.split_once('}') else {
            break;
        };
        result.push_str(before);
        rest = after;
        let form = names.chars().next().filter(|first| matches!(first, '?' | '&'));
        let mut names = names
            .trim_start_matches(['?', '&'])
            .split(',')
            .map(|name| name.trim_end_matches(['?', '*']));
        match form {
            Some(first) => {
                let name = names
                    .clone()
                    .find(|name| matches!(*name, "query" | "q" | "searchTerms"));
                if let Some(name) = name.or_else(|| names.next()) {
                    result.push_str(&format!("{first}{name}={query}"));
                }
            }
            None => match names.next() {
                Some("searchTerms" | "query" | "q") => result.push_str(&query),
                Some("startPage" | "startIndex") => result.push('1'),
                _ => {}
            },
        }
    }
    result + rest
}

pub fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

// ---- Text ----

fn line(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    words.join(" ").chars().take(MAX_TITLE).collect()
}

/// Some catalogs send HTML and say that it is plain text.
pub fn plain_if_html(text: &str) -> String {
    let html = ["</", "<br", "<p>"].iter().any(|mark| text.contains(mark));
    if html { plain(text) } else { paragraphs(text) }
}

/// Turns HTML into plain text. The interface shows the result as text, so this is not a security filter.
fn plain(html: &str) -> String {
    let mut result = String::new();
    let mut rest = html;
    while let Some((before, after)) = rest.split_once('<') {
        result.push_str(before);
        if let Some(comment) = after.strip_prefix("!--") {
            rest = comment.split_once("-->").map_or("", |(_, after)| after);
            continue;
        }
        let Some((tag, after)) = after.split_once('>') else {
            rest = "";
            break;
        };
        rest = after;
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        match name.as_str() {
            "script" | "style" if !tag.starts_with('/') => {
                rest = closing_tag(rest, &name).map_or("", |index| &rest[index..]);
            }
            "p" | "br" | "div" | "li" | "ul" | "ol" | "tr" | "blockquote" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                result.push('\n');
            }
            _ => {}
        }
    }
    result.push_str(rest);
    paragraphs(&entities(&result))
}

/// Makes no copy of the text, because a description can contain very many scripts.
fn closing_tag(html: &str, name: &str) -> Option<usize> {
    let is_end = |index: &usize| {
        let tag = html.as_bytes()[index + 2..].get(..name.len());
        tag.is_some_and(|tag| tag.eq_ignore_ascii_case(name.as_bytes()))
    };
    html.match_indices("</").map(|(index, _)| index).find(is_end)
}

fn paragraphs(text: &str) -> String {
    let lines: Vec<String> = text
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect();
    lines.join("\n").chars().take(MAX_DESCRIPTION).collect()
}

fn entities(text: &str) -> String {
    let mut result = String::new();
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('&') {
        result.push_str(before);
        // A name is short. A search in the whole text for each `&` takes too long.
        let end = after.bytes().take(9).position(|byte| byte == b';');
        let found = end.and_then(|end| Some((entity(&after[..end])?, end)));
        match found {
            Some((letter, end)) => {
                result.push(letter);
                rest = &after[end + 1..];
            }
            None => {
                result.push('&');
                rest = after;
            }
        }
    }
    result + rest
}

fn entity(name: &str) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        "ndash" => '–',
        "mdash" => '—',
        "hellip" => '…',
        "lsquo" => '‘',
        "rsquo" => '’',
        "ldquo" => '“',
        "rdquo" => '”',
        _ => {
            let number = name.strip_prefix('#')?;
            let code = match number.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => number.parse().ok()?,
            };
            char::from_u32(code)?
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Url {
        Url::parse("https://books.example.org/opds/root").unwrap()
    }

    fn page(text: &str) -> Page {
        parse(text.as_bytes(), &base()).unwrap()
    }

    #[test]
    fn reads_an_atom_catalog() {
        let page = page(
            r#"<?xml version="1.0"?>
            <feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/">
              <link rel="search" type="application/opensearchdescription+xml" href="/search.xml"/>
              <link rel="next" type="application/atom+xml" href="?page=2"/>
              <entry><title>New  books</title>
                <link rel="subsection" type="application/atom+xml;profile=opds-catalog" href="new"/></entry>
              <entry><title>呐喊</title><author><name>鲁迅</name></author><dc:language>zh</dc:language>
                <summary type="html">&lt;p&gt;One &amp;amp; two&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;p&gt;Three</summary>
                <link rel="http://opds-spec.org/image" type="image/jpeg" href="/large.jpg"/>
                <link rel="http://opds-spec.org/image/thumbnail" type="image/jpeg" href="/small.jpg"/>
                <link rel="related" type="application/atom+xml" href="/author"/>
                <link rel="http://opds-spec.org/acquisition/buy" type="application/epub+zip" href="/buy.epub"/>
                <link rel="http://opds-spec.org/acquisition" type="application/pdf" href="/1.pdf"/>
                <link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="/1.epub"/></entry>
              <entry><title>Only PDF</title>
                <link rel="http://opds-spec.org/acquisition" type="application/pdf" href="/2.pdf"/></entry>
            </feed>"#,
        );
        assert_eq!(
            page.next.unwrap().as_str(),
            "https://books.example.org/opds/root?page=2"
        );
        assert_eq!(
            page.search,
            Some(Search::Description(
                Url::parse("https://books.example.org/search.xml").unwrap()
            ))
        );
        let [folder, book, pdf] = &page.items[..] else {
            panic!("{:?}", page.items)
        };
        assert_eq!(folder.title, "New books");
        assert_eq!(
            folder.catalog_url.as_deref(),
            Some("https://books.example.org/opds/new")
        );
        assert_eq!(
            *book,
            OnlineBook {
                title: "呐喊".into(),
                author: "鲁迅".into(),
                language: Some("zh".into()),
                description: Some("One & two\nThree".into()),
                cover_url: Some("https://books.example.org/small.jpg".into()),
                download_url: Some("https://books.example.org/1.epub".into()),
                ..OnlineBook::default()
            }
        );
        assert_eq!((&pdf.download_url, &pdf.catalog_url), (&None, &None));
    }

    #[test]
    fn reads_an_xhtml_description_as_text() {
        let page = page(
            r#"<entry xmlns="http://www.w3.org/2005/Atom"><title>A</title><content type="xhtml">
            <div xmlns="http://www.w3.org/1999/xhtml"><p>One</p><p>Two <b>three</b></p></div></content></entry>"#,
        );
        assert_eq!(page.items[0].description.as_deref(), Some("One\nTwo three"));
    }

    #[test]
    fn reads_a_json_catalog() {
        let page = page(
            r#"{"metadata": {"title": "Home"},
            "links": [{"rel": "search", "href": "/s{?query,title}", "type": "application/opds+json", "templated": true},
                      {"rel": ["next"], "href": "/p2"}],
            "navigation": [{"title": "New", "href": "/new", "type": "application/opds+json"}],
            "groups": [{"publications": [{"metadata": {"title": {"en": "Diary"}, "author": [{"name": "A"}, "B"],
                "language": ["en"], "description": "<p>Text</p>"},
              "links": [{"rel": "http://opds-spec.org/acquisition/open-access", "href": "1.epub", "type": "application/epub+zip"}],
              "images": [{"href": "/big.jpg", "width": 1400}, {"href": "/tiny.jpg", "width": 50}, {"href": "/ok.jpg", "width": 300}]}]}]}"#,
        );
        assert_eq!(page.next.unwrap().path(), "/p2");
        assert_eq!(page.search, Some(Search::Template("/s{?query,title}".into())));
        assert_eq!(
            page.items[0].catalog_url.as_deref(),
            Some("https://books.example.org/new")
        );
        assert_eq!(
            page.items[1],
            OnlineBook {
                title: "Diary".into(),
                author: "A, B".into(),
                language: Some("en".into()),
                description: Some("Text".into()),
                cover_url: Some("https://books.example.org/ok.jpg".into()),
                download_url: Some("https://books.example.org/opds/1.epub".into()),
                ..OnlineBook::default()
            }
        );
    }

    #[test]
    fn refuses_pages_that_are_not_catalogs() {
        for text in [
            "",
            "<!doctype html><html></html>",
            "<html><body/></html>",
            "{}",
            "[]",
            "{\"links\": 1}",
            "\u{0}",
            r#"<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><feed><title>&x;</title></feed>"#,
        ] {
            assert_eq!(
                parse(text.as_bytes(), &base()).unwrap_err().code,
                "notCatalog",
                "{text}"
            );
        }
    }

    #[test]
    fn deep_nesting_does_not_stop_the_app() {
        let (open, close) = ("<a>".repeat(700_000), "</a>".repeat(700_000));
        let _ = parse(
            format!("<feed><entry><title>{open}x{close}</title></entry></feed>").as_bytes(),
            &base(),
        );
        let _ = parse(format!("<feed>{open}").as_bytes(), &base());
        let _ = parse("{\"links\":[".repeat(400_000).as_bytes(), &base());
    }

    #[test]
    fn unsafe_addresses_do_not_become_covers() {
        let page = page(
            r#"<feed><entry><title>A</title>
            <link rel="http://opds-spec.org/image" href="javascript:alert(1)"/></entry></feed>"#,
        );
        assert_eq!(page.items[0].cover_url, None);
    }

    #[test]
    fn puts_the_query_into_templates() {
        for (template, expected) in [
            (
                "/s?q={searchTerms}&p={startPage?}&n={count?}",
                "/s?q=a%26%E4%B9%A6&p=1&n=",
            ),
            ("/s{?query,title}", "/s?query=a%26%E4%B9%A6"),
            ("/s?x=1{&title}", "/s?x=1&title=a%26%E4%B9%A6"),
            ("/s/{searchTerms}", "/s/a%26%E4%B9%A6"),
        ] {
            assert_eq!(expand(template, "a&书"), expected);
        }
    }

    #[test]
    fn finds_the_catalog_template_in_a_description() {
        let text = r#"<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
            <Url type="text/html" template="/html?q={searchTerms}"/>
            <Url type="application/atom+xml;profile=opds-catalog" template="/opds?q={searchTerms}"/>
            </OpenSearchDescription>"#;
        assert_eq!(search_template(text.as_bytes()).unwrap(), "/opds?q={searchTerms}");
        assert_eq!(search_template(b"<a/>").unwrap_err().code, "noSearch");
    }

    #[test]
    fn plain_text_keeps_letters_that_look_like_html() {
        assert_eq!(plain_if_html("1 < 2 & 3"), "1 < 2 & 3");
        assert_eq!(plain("a &unknown; &#20070; <b"), "a &unknown; 书");
    }

    #[test]
    fn a_large_description_does_not_stop_the_app() {
        // Each text has the size limit of a feed. The work must grow with the size, and not with its square.
        for part in [
            "<script></script>",
            "<script></SCRIPT x>",
            "<style></</</style>",
            "&",
            "&#",
            "<!---->",
            "<",
        ] {
            let text = part.repeat(5 * 1024 * 1024 / part.len());
            let start = std::time::Instant::now();
            plain(&text);
            assert!(start.elapsed().as_secs() < 10, "{part}: {:?}", start.elapsed());
        }
        assert_eq!(plain("a<script>x</b></ScRiPt>b<STYLE>书</style>c"), "abc");
    }
}
