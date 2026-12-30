//! Opens EPUB files for the reader: structure, clean chapters, resources and search.

mod archive;
mod chapters;
mod css;
mod html;
pub mod lookup;
mod package;
mod search;
#[cfg(test)]
pub mod tests;
mod xml;

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::{Digest, Sha1};

use crate::app::{args, reply, unknown};
use crate::learn;
use crate::library::{self, Book};
use crate::store::now_ms;
use crate::{App, Error, Place, Result};
pub use chapters::{Chapter, Passages, letters, words};
pub use html::Paragraph;

use archive::{Archive, MAX_RESOURCE, too_large};
use html::{Slot, Style, Unit};
use package::{FontCipher, Package, TocEntry};

/// The books that stay in memory. A reader has one book open, and an AI answer can need another one.
const OPEN_BOOKS: usize = 3;
/// All chapters of a book together.
const MAX_BOOK_TEXT: u64 = 150 * 1024 * 1024;
const MAX_CSS: usize = 2 * 1024 * 1024;
const MAX_IMPORTS: usize = 30;
pub const MAX_QUOTE: usize = 1000;

/// What the library needs to know about a new file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Metadata {
    pub title: String,
    pub author: String,
    pub language: String,
    pub description: Option<String>,
    /// A path for `resource`.
    pub cover: Option<String>,
}

/// The data of a `progress` record. The ID is the ID of the book.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Progress {
    pub place: Option<Place>,
    /// From 0 to 1.
    pub progress: f64,
    /// The reading time that older versions counted. It has no dates, so the new time goes to `readingDay`.
    pub seconds: u64,
    /// The time of the last reading.
    pub opened_at: u64,
}

#[derive(Debug, Serialize)]
struct TocItem {
    title: String,
    unit: String,
    start: u32,
    children: Vec<TocItem>,
}

#[derive(Debug, Serialize)]
struct UnitInfo {
    unit: String,
    length: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

#[derive(Debug, Serialize)]
struct BookDetail {
    book: Book,
    units: Vec<UnitInfo>,
    toc: Vec<TocItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<Place>,
    direction: &'static str,
}

#[derive(Debug, Serialize)]
struct UnitContent {
    html: String,
    css: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    #[derive(Deserialize)]
    struct Id {
        id: String,
    }
    #[derive(Deserialize)]
    struct UnitArgs {
        id: String,
        unit: String,
    }
    #[derive(Deserialize)]
    struct Search {
        id: String,
        query: String,
    }
    #[derive(Deserialize)]
    struct SavePlace {
        id: String,
        place: Place,
        progress: f64,
    }

    match action {
        "open" => {
            let Id { id } = args(value)?;
            let book = library::book(app, &id)?;
            library::mark_opened(app, &id)?;
            let saved: Progress = app.store()?.get("progress", &id)?.unwrap_or_default();
            let result = work(app, &id, move |file| reply(file.detail(book, saved.place))).await;
            if matches!(&result, Err(error) if error.code == "notReady") {
                // The user waits for this book.
                crate::sync::look_for_books(app);
            }
            result
        }
        "unit" => {
            let UnitArgs { id, unit } = args(value)?;
            work(app, &id, move |file| reply(file.content(&unit)?)).await
        }
        "search" => {
            let Search { id, query } = args(value)?;
            let Some(query) = search::query(&query) else {
                return Ok(Value::Array(Vec::new()));
            };
            work(app, &id, move |file| {
                let mut hits = Vec::new();
                for (path, unit) in file.package.spine.iter().zip(&file.units) {
                    search::search(&file.package.relative(path), unit, &query, &mut hits);
                }
                reply(hits)
            })
            .await
        }
        "savePlace" => {
            let SavePlace {
                id,
                mut place,
                progress,
            } = args(value)?;
            if !progress.is_finite() {
                return Err(Error::new("badRequest", "progress is not a number"));
            }
            place.quote = place.quote.chars().take(MAX_QUOTE).collect();
            let store = app.store()?;
            // The place of a deleted book must not come back with a late call.
            library::book(app, &id)?;
            let old: Progress = store.get("progress", &id)?.unwrap_or_default();
            // A new user starts in the middle of a book. The place stays, but it is no progress before the first page turn.
            let unread = old.progress == 0.0 && learn::is_start(&store, &id, &place)?;
            let new = Progress {
                place: Some(place),
                progress: if unread { 0.0 } else { progress.clamp(0.0, 1.0) },
                seconds: old.seconds,
                opened_at: now_ms(),
            };
            app.put("progress", &id, &new)?;
            Ok(Value::Null)
        }
        _ => Err(unknown(action)),
    }
}

/// Reads an image or a font of a book. Returns the media type and the content.
pub async fn resource(app: &App, book_id: &str, path: &str) -> Result<(String, Vec<u8>)> {
    let (file, path) = (library::file(app, book_id)?, path.to_string());
    blocking(move || {
        // A list of covers must not push the open book out of memory, so it only reads the package.
        if let Some(book) = cached(&file) {
            return read_resource(&book.package, &mut open(&file)?, &path);
        }
        let mut archive = open(&file)?;
        let package = Package::read(&mut archive)?;
        read_resource(&package, &mut archive, &path)
    })
    .await
}

/// Checks an EPUB file and reads its metadata.
pub fn inspect(bytes: &[u8]) -> Result<Metadata> {
    let mut archive = Archive::new(Cursor::new(bytes))?;
    let package = Package::read(&mut archive)?;
    // A book is only useful when a chapter can be read.
    let readable = package.spine.iter().any(|path| archive.read_start(path, 1).is_ok());
    if !readable {
        return Err(Error::new("badBook", "the book has no readable chapter"));
    }
    Ok(package.metadata)
}

/// Returns the plain text of a unit. Places count in this text. See docs/spec.md section 3.
pub async fn text(app: &App, book_id: &str, unit: &str) -> Result<String> {
    let unit = unit.to_string();
    work(app, book_id, move |file| Ok(file.unit(&unit)?.text.clone())).await
}

/// Returns the chapters that a translation needs. A book without Latin text has none.
pub async fn chapters(app: &App, book_id: &str) -> Result<Arc<Vec<Chapter>>> {
    work(app, book_id, |file| {
        let chapters = file.chapters.get_or_init(|| {
            let units = file.package.spine.iter().zip(&file.units);
            Arc::new(chapters::chapters(
                units.map(|(path, unit)| (file.package.relative(path), unit)),
            ))
        });
        Ok(chapters.clone())
    })
    .await
}

/// Returns the text and the language of a book for the plugins. A book in any language has it.
pub async fn passages(app: &App, book_id: &str) -> Result<Arc<Passages>> {
    work(app, book_id, |file| {
        let passages = file.passages.get_or_init(|| {
            let units = file.package.spine.iter().zip(&file.units);
            Arc::new(chapters::passages(
                units.map(|(path, unit)| (file.package.relative(path), unit)),
                &file.package.metadata.language,
            ))
        });
        Ok(passages.clone())
    })
    .await
}

async fn blocking<T: Send + 'static>(run: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|_| Error::new("badBook", "the book reader stopped"))?
}

/// Opens the book and runs `run` outside the async threads.
async fn work<T: Send + 'static>(
    app: &App,
    id: &str,
    run: impl FnOnce(&BookFile) -> Result<T> + Send + 'static,
) -> Result<T> {
    let file = library::file(app, id)?;
    blocking(move || run(&*load(&file)?)).await
}

// ---- The books in memory ----

/// An open book, or one that another thread opens now.
type Entry = Arc<Mutex<Option<Arc<BookFile>>>>;

static CACHE: Mutex<Vec<(PathBuf, Entry)>> = Mutex::new(Vec::new());

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cached(file: &Path) -> Option<Arc<BookFile>> {
    let entry = lock(&CACHE).iter().find(|(path, _)| path == file)?.1.clone();
    let book = lock(&entry).clone();
    book.filter(|_| file.exists())
}

/// Reads a book without keeping it in memory, unless it is there already.
fn load_once(file: &Path) -> Result<Arc<BookFile>> {
    match cached(file) {
        Some(book) => Ok(book),
        None => Ok(Arc::new(BookFile::open(file)?)),
    }
}

fn load(file: &Path) -> Result<Arc<BookFile>> {
    let entry = {
        let mut cache = lock(&CACHE);
        let found = cache.iter().position(|(path, _)| path == file);
        let entry = found.map_or_else(|| (file.to_path_buf(), Entry::default()), |index| cache.remove(index));
        cache.push(entry.clone());
        if cache.len() > OPEN_BOOKS {
            cache.remove(0);
        }
        entry.1
    };
    // Two calls for the same book wait here, so the work happens once.
    let mut book = lock(&entry);
    if let Some(book) = book.as_ref().filter(|_| file.exists()) {
        return Ok(book.clone());
    }
    let new = Arc::new(BookFile::open(file)?);
    *book = Some(new.clone());
    Ok(new)
}

fn open(file: &Path) -> Result<Archive<BufReader<File>>> {
    let file = File::open(file).map_err(|_| Error::new("notReady", "the file of the book is not on this device"))?;
    Archive::new(BufReader::new(file))
}

struct BookFile {
    file: PathBuf,
    package: Package,
    /// In the order of `package.spine`.
    units: Vec<Unit>,
    /// The clean style sheets and their imports, by path.
    sheets: Mutex<HashMap<String, Arc<css::Sheet>>>,
    images: Mutex<HashMap<String, Option<(usize, usize)>>>,
    vertical: OnceLock<bool>,
    /// The text for a translation. Most books never need it.
    chapters: OnceLock<Arc<Vec<Chapter>>>,
    /// The text for plugins.
    passages: OnceLock<Arc<Passages>>,
}

impl BookFile {
    fn open(file: &Path) -> Result<Self> {
        let package = Package::read(&mut open(file)?)?;
        let units = read_units(file, &package.spine)?;
        Ok(Self {
            file: file.into(),
            package,
            units,
            sheets: Mutex::default(),
            images: Mutex::default(),
            vertical: OnceLock::new(),
            chapters: OnceLock::new(),
            passages: OnceLock::new(),
        })
    }

    fn unit(&self, unit: &str) -> Result<&Unit> {
        let path = self.package.full(unit);
        let index = self.package.spine.iter().position(|item| *item == path);
        index
            .map(|index| &self.units[index])
            .ok_or_else(|| Error::not_found("the chapter"))
    }

    fn detail(&self, book: Book, place: Option<Place>) -> BookDetail {
        let mut toc = self.toc(&self.package.toc);
        if toc.is_empty() {
            toc = self.toc_from_headings();
        }
        let mut titles: HashMap<&str, &str> = HashMap::new();
        let mut stack: Vec<&TocItem> = toc.iter().rev().collect();
        while let Some(item) = stack.pop() {
            titles.entry(&item.unit).or_insert(&item.title);
            stack.extend(item.children.iter().rev());
        }
        let units = self.package.spine.iter().zip(&self.units).map(|(path, unit)| {
            let name = self.package.relative(path);
            UnitInfo {
                title: titles
                    .get(name.as_str())
                    .map(|title| title.to_string())
                    .or_else(|| unit.heading.clone()),
                length: unit.length,
                unit: name,
            }
        });
        let units = units.collect();
        let place = place.and_then(|place| {
            let (start, end) = self.unit(&place.unit).ok()?.locate(&place);
            Some(Place { start, end, ..place })
        });
        BookDetail {
            direction: self.direction(&book.record.language),
            book,
            units,
            toc,
            place,
        }
    }

    /// The app shows vertical Chinese and Japanese books in horizontal lines, and those pages go from left to right.
    fn direction(&self, language: &str) -> &'static str {
        let vertical = || {
            *self.vertical.get_or_init(|| {
                let Ok(mut archive) = open(&self.file) else {
                    return false;
                };
                let sheets: Vec<String> = archive
                    .names()
                    .iter()
                    .filter(|name| name.to_lowercase().ends_with(".css"))
                    .cloned()
                    .collect();
                let mut contains = |path: &String| {
                    let text = archive.text(path).unwrap_or_default();
                    text.contains("vertical-rl") || text.contains("tb-rl")
                };
                sheets.iter().take(MAX_IMPORTS).any(&mut contains)
            })
        };
        let language = language.to_ascii_lowercase();
        let asian = ["zh", "ja", "ko"].iter().any(|code| language.starts_with(code));
        if self.package.rtl && !(asian && vertical()) {
            "rtl"
        } else {
            "ltr"
        }
    }

    fn position(&self, path: &str, fragment: Option<&str>) -> Option<(String, u32)> {
        let index = self.package.spine.iter().position(|item| item == path).or_else(|| {
            self.package
                .spine
                .iter()
                .position(|item| item.eq_ignore_ascii_case(path))
        })?;
        let unit = &self.units[index];
        let start = fragment.and_then(|fragment| unit.anchors.get(fragment.trim()).copied());
        // Some makers cut a book in the wrong place: the mark of a chapter is the last thing in the file before it.
        if let Some(next) = self.package.spine.get(index + 1)
            && start.is_some_and(|start| start > 0 && start >= unit.end)
        {
            return Some((self.package.relative(next), 0));
        }
        Some((self.package.relative(&self.package.spine[index]), start.unwrap_or(0)))
    }

    fn toc(&self, entries: &[TocEntry]) -> Vec<TocItem> {
        let mut items = Vec::new();
        for entry in entries {
            let children = self.toc(&entry.children);
            let target = entry.target.as_ref();
            let position = target.and_then(|(path, fragment)| self.position(path, fragment.as_deref()));
            // A part without a page of its own starts at its first chapter.
            let position = position.or_else(|| children.first().map(|child| (child.unit.clone(), child.start)));
            match position {
                Some((unit, start)) if !entry.title.is_empty() => items.push(TocItem {
                    title: entry.title.clone(),
                    unit,
                    start,
                    children,
                }),
                _ => items.extend(children),
            }
        }
        items
    }

    fn toc_from_headings(&self) -> Vec<TocItem> {
        let units = self.package.spine.iter().zip(&self.units);
        units
            .filter_map(|(path, unit)| {
                Some(TocItem {
                    title: unit.heading.clone()?,
                    unit: self.package.relative(path),
                    start: 0,
                    children: Vec::new(),
                })
            })
            .collect()
    }

    fn content(&self, name: &str) -> Result<UnitContent> {
        let unit = self.unit(name)?;
        let mut archive = open(&self.file)?;
        let mut html = String::with_capacity(unit.html.len() + unit.slots.len() * 60);
        let mut written = 0;
        for (position, slot) in &unit.slots {
            html.push_str(&unit.html[written..*position]);
            written = *position;
            match slot {
                Slot::Link { path, fragment } => {
                    if let Some((unit, start)) = self.position(path, fragment.as_deref()) {
                        html.push_str(" data-unit=\"");
                        html::escape(&mut html, &unit);
                        html.push_str(&format!("\" data-start=\"{start}\""));
                    }
                }
                Slot::Image { path } => {
                    let Some(path) = archive.name(path).map(str::to_string) else {
                        continue;
                    };
                    html.push_str(" data-src=\"");
                    html::escape(&mut html, &self.package.relative(&path));
                    html.push('"');
                    // With the size, the page does not move when the picture arrives.
                    if let Some((width, height)) = self.image_size(&mut archive, &path) {
                        html.push_str(&format!(" width=\"{width}\" height=\"{height}\""));
                    }
                }
            }
        }
        html.push_str(&unit.html[written..]);
        Ok(UnitContent {
            html,
            css: self.css(unit, &mut archive),
            language: unit.language.clone(),
        })
    }

    fn image_size<R: Read + Seek>(&self, archive: &mut Archive<R>, path: &str) -> Option<(usize, usize)> {
        if let Some(size) = lock(&self.images).get(path) {
            return *size;
        }
        let measure = |bytes: &[u8]| {
            imagesize::blob_size(bytes)
                .ok()
                .filter(|size| size.width > 0 && size.height > 0)
        };
        // The size is near the start, except after a long description in some photos.
        let size = archive
            .read_start(path, 64 * 1024)
            .ok()
            .and_then(|bytes| measure(&bytes).or_else(|| measure(&archive.read(path, MAX_RESOURCE).ok()?)));
        let size = size.map(|size| (size.width, size.height));
        lock(&self.images).insert(path.into(), size);
        size
    }

    fn css<R: Read + Seek>(&self, unit: &Unit, archive: &mut Archive<R>) -> String {
        let mut out = String::new();
        let mut seen = Vec::new();
        for style in &unit.styles {
            match style {
                Style::File(path) => self.sheet(path, archive, &mut seen, &mut out),
                Style::Text(text) => {
                    // The addresses in a style element are relative to the chapter.
                    let index = self.units.iter().position(|item| std::ptr::eq(item, unit)).unwrap_or(0);
                    let sheet = self.clean_sheet(&self.package.spine[index], text);
                    for import in &sheet.imports {
                        self.sheet(import, archive, &mut seen, &mut out);
                    }
                    out.push_str(&sheet.css);
                }
            }
            if out.len() > MAX_CSS {
                return String::new();
            }
        }
        out
    }

    fn clean_sheet(&self, from: &str, text: &str) -> css::Sheet {
        css::sheet(text, &|address| {
            let (path, _) = archive::resolve(from, address)?;
            Some(self.package.relative(&path))
        })
    }

    fn sheet<R: Read + Seek>(&self, path: &str, archive: &mut Archive<R>, seen: &mut Vec<String>, out: &mut String) {
        if seen.len() >= MAX_IMPORTS || seen.iter().any(|done| done == path) || out.len() > MAX_CSS {
            return;
        }
        seen.push(path.into());
        let known = lock(&self.sheets).get(path).cloned();
        let sheet = known.unwrap_or_else(|| {
            let text = archive.read(path, MAX_CSS as u64).map(|bytes| archive::decode(&bytes));
            let mut sheet = self.clean_sheet(path, &text.unwrap_or_default());
            sheet.imports = sheet.imports.iter().map(|import| self.package.full(import)).collect();
            let sheet = Arc::new(sheet);
            lock(&self.sheets).insert(path.into(), sheet.clone());
            sheet
        });
        for import in &sheet.imports {
            self.sheet(import, archive, seen, out);
        }
        out.push_str(&sheet.css);
    }
}

/// Reads all chapters. Several threads share the work, because a long book has hundreds of them.
fn read_units(file: &Path, spine: &[String]) -> Result<Vec<Unit>> {
    let next = AtomicUsize::new(0);
    let total = AtomicU64::new(0);
    let threads = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(4)
        .min(spine.len());
    let run = || -> Result<Vec<(usize, Unit)>> {
        let mut archive = open(file)?;
        let mut units = Vec::new();
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(path) = spine.get(index) else { return Ok(units) };
            // One missing or damaged chapter does not close the book.
            let source = chapter_source(&mut archive, path);
            let source = match source {
                Err(error) if matches!(error.code, "tooLarge" | "drm") => return Err(error),
                source => source.unwrap_or_default(),
            };
            let add = |bytes: usize| match total.fetch_add(bytes as u64, Ordering::Relaxed) + bytes as u64 {
                0..=MAX_BOOK_TEXT => Ok(()),
                _ => Err(too_large()),
            };
            add(source.len())?;
            let unit = html::clean(path, &source);
            // A chapter with many copies of one element is much larger than its file.
            add(unit.size().saturating_sub(source.len()))?;
            units.push((index, unit));
        }
    };
    let mut units = std::thread::scope(|scope| -> Result<Vec<(usize, Unit)>> {
        let workers: Vec<_> = (0..threads).map(|_| scope.spawn(run)).collect();
        let mut all = Vec::with_capacity(spine.len());
        for worker in workers {
            all.extend(
                worker
                    .join()
                    .map_err(|_| Error::new("badBook", "a chapter cannot be read"))??,
            );
        }
        Ok(all)
    })?;
    units.sort_by_key(|(index, _)| *index);
    Ok(units.into_iter().map(|(_, unit)| unit).collect())
}

fn chapter_source<R: Read + Seek>(archive: &mut Archive<R>, path: &str) -> Result<String> {
    let extension = path.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    if matches!(extension.as_str(), "jpg" | "jpeg" | "png" | "gif" | "webp") {
        // A picture can be a chapter. The page then only shows the picture.
        let name = path.rsplit('/').next().unwrap_or(path);
        let name = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
        return Ok(format!("<img src=\"{name}\">"));
    }
    archive.text(path)
}

impl Unit {
    /// Finds a place again. A lost quote keeps the old offsets, but inside the text.
    fn locate(&self, place: &Place) -> (u32, u32) {
        let found = place.locate(&self.text);
        found.unwrap_or((place.start.min(self.length), place.end.min(self.length)))
    }
}

// ---- Images and fonts ----

fn read_resource<R: Read + Seek>(package: &Package, archive: &mut Archive<R>, path: &str) -> Result<(String, Vec<u8>)> {
    let path = package.full(path);
    let mut bytes = archive.read(&path, MAX_RESOURCE)?;
    if let Some(cipher) = archive.name(&path).and_then(|name| package.fonts.get(name)) {
        decipher(&mut bytes, *cipher, &package.identifier);
    }
    // Only images and fonts leave the book. A chapter from here would skip the cleaning.
    let kind = media_type(&path, &bytes).ok_or_else(|| Error::not_found("the image or font"))?;
    Ok((kind.into(), bytes))
}

fn media_type(path: &str, bytes: &[u8]) -> Option<&'static str> {
    Some(match bytes {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [b'B', b'M', ..] => "image/bmp",
        [_, _, _, _, b'f', b't', b'y', b'p', b'a', b'v', b'i', ..] => "image/avif",
        [b'w', b'O', b'F', b'F', ..] => "font/woff",
        [b'w', b'O', b'F', b'2', ..] => "font/woff2",
        [b'O', b'T', b'T', b'O', ..] => "font/otf",
        [0, 1, 0, 0, ..] | [b't', b'r', b'u', b'e', ..] | [b't', b't', b'c', b'f', ..] => "font/ttf",
        _ if path.to_ascii_lowercase().ends_with(".svg") => "image/svg+xml",
        _ => return None,
    })
}

/// Undoes the simple change of embedded fonts. The standard describes it, and the key is in the book itself.
fn decipher(bytes: &mut [u8], cipher: FontCipher, identifier: &str) {
    let (key, length): (Vec<u8>, usize) = match cipher {
        FontCipher::Idpf => {
            let identifier: String = identifier.split_whitespace().collect();
            (Sha1::digest(identifier.as_bytes()).to_vec(), 1040)
        }
        FontCipher::Adobe => {
            let hex: Vec<u8> = identifier
                .rsplit(':')
                .next()
                .unwrap_or_default()
                .chars()
                .filter_map(|next| next.to_digit(16).map(|digit| digit as u8))
                .collect();
            (
                hex.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|[high, low]| high * 16 + low)
                    .collect(),
                1024,
            )
        }
    };
    if key.is_empty() {
        return;
    }
    for (index, byte) in bytes.iter_mut().take(length).enumerate() {
        *byte ^= key[index % key.len()];
    }
}
