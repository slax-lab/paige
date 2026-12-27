//! The two public services: Project Gutenberg for books and Open Library for book information.

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::fetch::Fetcher;
use super::opds::{self, OnlineBook, Page};
use crate::{App, Error, Result};

pub const GUTENBERG: &str = "gutenberg";
pub const OPEN_LIBRARY: &str = "openLibrary";
/// The source of a book that the AI found.
pub const WEB: &str = "web";

fn address(app: &App, public: &str) -> Result<Url> {
    let stand_ins = app.stand_ins();
    Url::parse(stand_ins.online.as_deref().unwrap_or(public))
        .map_err(|_| Error::new("badAddress", "the address of the service is wrong"))
}

pub fn gutenberg(app: &App) -> Result<Url> {
    address(app, "https://www.gutenberg.org")
}

/// The web has no catalog address. With this name, which never exists, a download can reach only public addresses.
pub fn web(app: &App) -> Result<Url> {
    address(app, "https://web.invalid")
}

pub fn open_library_covers(app: &App) -> Result<Url> {
    address(app, "https://covers.openlibrary.org")
}

/// Searches the OPDS feed of Project Gutenberg. Without a query it lists the popular books.
///
/// The feed gives one page for each request, and the interface asks for the next page only when the user wants it.
/// debt: Project Gutenberg plans to replace this feed with OPDS 2.0 in 2027. The new address is not public yet.
pub async fn search_gutenberg(app: &App, query: &str, url: Option<Url>) -> Result<Page> {
    let base = gutenberg(app)?;
    let url = match url {
        Some(url) if url.origin() == base.origin() => url,
        Some(_) => return Err(Error::new("addressBlocked", "the page is not from Project Gutenberg")),
        None if query.is_empty() => join(&base, "/ebooks/search.opds/?sort_order=downloads")?,
        None => join(&base, &format!("/ebooks/search.opds/?query={}", opds::encode(query)))?,
    };
    let reply = Fetcher::new(base.clone(), None).metadata(url).await?;
    let mut page = opds::parse(&reply.bytes, &reply.url)?;
    page.items = page
        .items
        .into_iter()
        .filter_map(|item| gutenberg_book(item, &base))
        .collect();
    Ok(page)
}

/// The list has only the number of each book. The addresses of the files follow from it, so no other request is necessary.
fn gutenberg_book(item: OnlineBook, base: &Url) -> Option<OnlineBook> {
    let page = item.catalog_url?;
    let number = page.rsplit('/').next()?.strip_suffix(".opds")?;
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(OnlineBook {
        title: item.title,
        // The feed puts the author in the content.
        author: item.description.unwrap_or_default(),
        download_url: Some(join(base, &format!("/ebooks/{number}.epub3.images")).ok()?.into()),
        cover_url: Some(
            join(base, &format!("/cache/epub/{number}/pg{number}.cover.medium.jpg"))
                .ok()?
                .into(),
        ),
        ..OnlineBook::default()
    })
}

fn join(base: &Url, path: &str) -> Result<Url> {
    base.join(path)
        .map_err(|_| Error::new("badAddress", "the address is wrong"))
}

/// The same shape as `BookInfo` in src/commands.ts.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookInfo {
    pub title: String,
    pub author: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i64>,
}

/// Asks Open Library. It sends the title and the author, and nothing else.
pub async fn lookup(app: &App, title: &str, author: &str) -> Result<Vec<BookInfo>> {
    let found = search_open_library(app, title, author).await?;
    if !found.is_empty() {
        return Ok(found);
    }
    // A subtitle or another spelling of the author hides many books.
    let short = title.split([':', '：', '(', '（']).next().unwrap_or_default().trim();
    if author.is_empty() && short == title {
        return Ok(found);
    }
    search_open_library(app, if short.is_empty() { title } else { short }, "").await
}

async fn search_open_library(app: &App, title: &str, author: &str) -> Result<Vec<BookInfo>> {
    let base = address(app, "https://openlibrary.org")?;
    let mut path = format!("/search.json?title={}", opds::encode(title));
    if !author.is_empty() {
        path += &format!("&author={}", opds::encode(author));
    }
    path += "&limit=8&fields=key,title,author_name,cover_i,first_publish_year,description";
    let reply = Fetcher::new(base.clone(), None).metadata(join(&base, &path)?).await?;
    let reply: Value = serde_json::from_slice(&reply.bytes)
        .map_err(|_| Error::new("catalogFailed", "the answer of Open Library is wrong"))?;
    let covers = open_library_covers(app)?;
    let books = reply["docs"].as_array().map_or(&[][..], Vec::as_slice);
    Ok(books.iter().filter_map(|book| book_info(book, &covers)).collect())
}

fn book_info(book: &Value, covers: &Url) -> Option<BookInfo> {
    let authors: Vec<&str> = book["author_name"]
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .filter_map(Value::as_str)
        .take(3)
        .collect();
    let cover = book["cover_i"].as_u64();
    Some(BookInfo {
        title: book["title"].as_str()?.into(),
        author: authors.join(", "),
        description: book["description"]
            .as_str()
            .map(opds::plain_if_html)
            .filter(|text| !text.is_empty()),
        cover_url: cover.and_then(|id| Some(join(covers, &format!("/b/id/{id}-L.jpg")).ok()?.into())),
        year: book["first_publish_year"].as_i64(),
    })
}
