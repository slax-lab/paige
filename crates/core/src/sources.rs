//! Online books: Project Gutenberg, the catalogs of the user, and book information. See docs/spec.md section 11.

mod fetch;
mod opds;
mod services;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::app::{args, reply, unknown};
use crate::library::{self, image_type};
use crate::{App, Error, Result};
use fetch::{Fetcher, Login};
use opds::{OnlineBook, Page, Search};
use services::{BookInfo, GUTENBERG};

/// Covers go to the other devices in a record, so they must be small.
const COVER_LIMIT: usize = 1024 * 1024;
/// The interface does not need an event for each network packet.
const PROGRESS_STEP: u64 = 128 * 1024;

/// What this module keeps in memory for one app.
pub struct State {
    /// The addresses of the downloads that the user cancels. Each running download listens.
    cancels: broadcast::Sender<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            cancels: broadcast::channel(64).0,
        }
    }
}

/// The data of a `source` record. The other devices receive it, so it has no password.
#[derive(Serialize, Deserialize)]
struct SourceRecord {
    name: String,
    url: String,
}

/// The value in the key store. `origin` protects the password: another device can change the address of the source.
#[derive(Serialize, Deserialize)]
struct SavedLogin {
    origin: String,
    username: String,
    password: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchArgs {
    source_id: String,
    #[serde(default)]
    query: String,
    url: Option<String>,
}

#[derive(Deserialize)]
struct Download {
    book: OnlineBook,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cancel {
    download_url: String,
}

#[derive(Deserialize)]
struct Save {
    id: Option<String>,
    name: String,
    url: String,
    username: Option<String>,
    password: Option<String>,
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
struct Lookup {
    title: String,
    author: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyInfo {
    book_id: String,
    info: BookInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cover {
    source_id: String,
    url: String,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "search" => search(app, args(value)?).await,
        "download" => download(app, args::<Download>(value)?.book).await,
        "cancel" => {
            // No receiver means that no download runs.
            let _ = app.sources().cancels.send(args::<Cancel>(value)?.download_url);
            Ok(Value::Null)
        }
        "cover" => cover(app, args(value)?).await,
        "list" => list(app).await,
        "save" => save(app, args(value)?).await,
        "delete" => delete(app, &args::<Id>(value)?.id).await,
        "lookup" => {
            let Lookup { title, author } = args(value)?;
            reply(services::lookup(app, title.trim(), author.trim()).await?)
        }
        "applyInfo" => apply_info(app, args(value)?).await,
        _ => Err(unknown(action)),
    }
}

fn parse(address: &str) -> Result<Url> {
    Url::parse(address).map_err(|_| Error::new("badAddress", "the address is wrong"))
}

fn secret_name(id: &str) -> String {
    format!("source-{id}")
}

async fn login(app: &App, id: &str, url: &Url) -> Result<Option<Login>> {
    let Some(text) = app.secrets()?.get(&secret_name(id)).await? else {
        return Ok(None);
    };
    let saved: SavedLogin = serde_json::from_str(&text)?;
    Ok((saved.origin == url.origin().ascii_serialization()).then_some(Login {
        username: saved.username,
        password: saved.password,
    }))
}

/// The address and the client of a source.
async fn open(app: &App, source_id: &str) -> Result<(Url, Fetcher)> {
    if source_id == GUTENBERG {
        let url = services::gutenberg(app)?;
        return Ok((url.clone(), Fetcher::new(url, None)));
    }
    let source: SourceRecord = app
        .store()?
        .get("source", source_id)?
        .ok_or_else(|| Error::not_found("the catalog"))?;
    let url = parse(&source.url)?;
    let login = login(app, source_id, &url).await?;
    Ok((url.clone(), Fetcher::new(url, login)))
}

async fn search(app: &App, search: SearchArgs) -> Result<Value> {
    let query = search.query.trim();
    let url = search.url.as_deref().map(parse).transpose()?;
    let mut page = if search.source_id == GUTENBERG {
        services::search_gutenberg(app, query, url).await?
    } else {
        search_catalog(app, &search.source_id, query, url).await?
    };
    for item in &mut page.items {
        item.source_id = search.source_id.clone();
    }
    Ok(json!({ "items": page.items, "next": page.next.map(String::from) }))
}

async fn search_catalog(app: &App, id: &str, query: &str, url: Option<Url>) -> Result<Page> {
    let (home, fetcher) = open(app, id).await?;
    let asked_for_page = url.is_some();
    let reply = fetcher.metadata(url.unwrap_or(home)).await?;
    let page = opds::parse(&reply.bytes, &reply.url)?;
    if asked_for_page || query.is_empty() {
        return Ok(page);
    }
    let (template, base) = match page.search {
        Some(Search::Template(template)) => (template, reply.url),
        Some(Search::Description(url)) => {
            let description = fetcher.metadata(url).await?;
            (opds::search_template(&description.bytes)?, description.url)
        }
        None => return Err(opds::no_search()),
    };
    let url = base
        .join(&opds::expand(&template, query))
        .map_err(|_| opds::no_search())?;
    let reply = fetcher.metadata(url).await?;
    opds::parse(&reply.bytes, &reply.url)
}

async fn download(app: &App, book: OnlineBook) -> Result<Value> {
    let address = book.download_url.ok_or_else(|| Error::not_found("the file"))?;
    let mut cancels = app.sources().cancels.subscribe();
    let (_, fetcher) = open(app, &book.source_id).await?;
    let mut shown = 0;
    let report = |received: u64, total: Option<u64>| {
        if shown == 0 || received >= shown + PROGRESS_STEP || Some(received) == total {
            shown = received;
            app.emit(
                "sources.progress",
                json!({ "downloadUrl": address, "received": received, "total": total }),
            );
        }
    };
    let cancelled = async { while cancels.recv().await.as_ref() != Ok(&address) {} };
    // The file is only in memory until the import. After that, the book is complete and a cancel is too late.
    let reply = tokio::select! {
        reply = fetcher.book(parse(&address)?, report) => reply?,
        () = cancelled => return Err(Error::new("cancelled", "the user cancelled the download")),
    };
    app.import(&format!("{}.epub", book.title), reply.bytes).await
}

/// Loads a cover for the interface. The interface cannot send the password or use `http`.
async fn cover(app: &App, cover: Cover) -> Result<Value> {
    let (_, fetcher) = open(app, &cover.source_id).await?;
    let (kind, bytes) = image(&fetcher, &cover.url).await?;
    Ok(format!("data:{kind};base64,{}", BASE64_STANDARD.encode(bytes)).into())
}

async fn image(fetcher: &Fetcher, url: &str) -> Result<(&'static str, Vec<u8>)> {
    let bytes = fetcher.metadata(parse(url)?).await?.bytes;
    let kind = image_type(&bytes).ok_or_else(|| Error::new("notImage", "the cover is not an image"))?;
    Ok((kind, bytes))
}

async fn list(app: &App) -> Result<Value> {
    let mut sources = app.store()?.list::<SourceRecord>("source")?;
    sources.sort_by(|a, b| (&a.1.name, &a.0).cmp(&(&b.1.name, &b.0)));
    let mut result = Vec::new();
    for (id, source) in sources {
        result.push(to_source(app, &id, &source).await?);
    }
    reply(result)
}

async fn to_source(app: &App, id: &str, source: &SourceRecord) -> Result<Value> {
    let has_password = match parse(&source.url) {
        Ok(url) => login(app, id, &url).await?.is_some(),
        Err(_) => false,
    };
    Ok(json!({ "id": id, "name": source.name, "url": source.url, "hasPassword": has_password }))
}

/// Completes an address without a scheme, and checks that the app can use it.
fn catalog_address(text: &str) -> Result<Url> {
    let text = text.trim();
    let url = if text.contains("://") {
        parse(text)?
    } else {
        let local = parse(&format!("http://{text}"))?;
        if fetch::is_local_host(&local) {
            local
        } else {
            parse(&format!("https://{text}"))?
        }
    };
    if !url.username().is_empty() || url.password().is_some() {
        // The address goes to the other devices.
        return Err(Error::new("passwordInAddress", "the address contains a password"));
    }
    match url.scheme() {
        "https" => Ok(url),
        "http" if fetch::is_local_host(&url) => Ok(url),
        "http" => Err(Error::new("needHttps", "http is only for the local network")),
        _ => Err(Error::new("badAddress", "the address is wrong")),
    }
}

async fn save(app: &App, save: Save) -> Result<Value> {
    let url = catalog_address(&save.url)?;
    let name = Some(save.name.trim())
        .filter(|name| !name.is_empty())
        .or(url.host_str())
        .unwrap_or_default()
        .to_string();
    let id = match save.id {
        Some(id) => {
            let old: Option<SourceRecord> = app.store()?.get("source", &id)?;
            old.ok_or_else(|| Error::not_found("the catalog"))?;
            id
        }
        None => library::new_id()?,
    };

    let secrets = app.secrets()?;
    if save.username.is_some() || save.password.is_some() {
        let login = SavedLogin {
            origin: url.origin().ascii_serialization(),
            username: save.username.unwrap_or_default(),
            password: save.password.unwrap_or_default(),
        };
        if login.username.is_empty() && login.password.is_empty() {
            secrets.delete(&secret_name(&id)).await?;
        } else {
            secrets.set(&secret_name(&id), &serde_json::to_string(&login)?).await?;
        }
    } else if login(app, &id, &url).await?.is_none() {
        // The address has a new origin. The old password must not stay.
        secrets.delete(&secret_name(&id)).await?;
    }

    let source = SourceRecord { name, url: url.into() };
    app.put("source", &id, &source)?;
    to_source(app, &id, &source).await
}

async fn delete(app: &App, id: &str) -> Result<Value> {
    app.secrets()?.delete(&secret_name(id)).await?;
    app.delete("source", id)?;
    Ok(Value::Null)
}

async fn apply_info(app: &App, apply: ApplyInfo) -> Result<Value> {
    let ApplyInfo { book_id, info } = apply;
    let cover = match &info.cover_url {
        Some(url) => {
            let fetcher = Fetcher::new(services::open_library_covers(app)?, None);
            let (kind, bytes) = image(&fetcher, url).await?;
            if bytes.len() > COVER_LIMIT {
                return Err(Error::new("tooLarge", "the cover is too large"));
            }
            Some((kind, bytes))
        }
        None => None,
    };
    let info = library::Info {
        title: info.title,
        author: info.author,
        description: info.description,
        cover,
    };
    let app = app.clone();
    tokio::task::spawn_blocking(move || library::apply(&app, &book_id, info))
        .await
        .map_err(|_| Error::new("storage", "the library stopped"))?
}

#[cfg(test)]
mod tests;
