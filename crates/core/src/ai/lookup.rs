//! Gives the model more text when it asks for it: other parts of the book, and the other books on the shelf.
//!
//! The model has no tools. It writes one line, `LOOKUP {…}`, instead of an answer. The device that has the question
//! reads its own books and asks again with the result. So this works with each source, and a computer that answers for
//! a phone needs no new version.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::Prompt;
use super::prompt::{Reading, harmless, part};
use crate::book::lookup::{self as text, Limit, Passage, Reached};
use crate::{App, Place, Result, book, library};

/// How often the model can ask for more text before it must answer.
pub const MOST_LOOKUPS: usize = 3;
const MARK: &str = "LOOKUP";
const NOT_OPEN: &str = "The app cannot open this book on this device now, so it could not search it. Say this to the \
reader if the answer needs the text.\n";
const MOST_WORDS: usize = 8;
/// The most passages from the book, and the most from all other books together.
const MOST_PASSAGES: usize = 10;
const MOST_OF_ONE_BOOK: usize = 3;
/// The text of the chapters in one lookup, in characters.
const CHAPTER_TEXT: usize = 30_000;
/// The last read books come first.
const MOST_BOOKS: usize = 100;
const MOST_TITLES: usize = 30;
/// The search of the shelf stops here and uses what it found.
const SHELF_TIME: Duration = Duration::from_secs(15);

const RULES: &str = "\
- There is one exception to the rule about tools: the app can look up text for you. When the material is enough, or \
when general knowledge is enough, answer at once. Look up text when the answer depends on other parts of this book or \
on other books of the reader.
- To look up text, write only one line and nothing else. The app then asks you again with the result. The line is \
LOOKUP and a JSON object, for example: LOOKUP {\"search\": [\"white whale\", \"Ahab\"], \"read\": [3], \"shelf\": true}
- \"search\" has up to 8 names or short phrases. The app finds them literally, so write them in the language of the \
book and add other words with the same meaning. \"read\" has numbers from the contents, and gives the text of these \
chapters. For a summary, read chapters. A long chapter is cut, and several chapters share the space.
- \"shelf\": true also searches the other books of the reader with the words in \"search\". Use it only when the \
question needs other books. \"title\" limits this to books with these words in the title.
- The lookup stops where the reader is in this book. Add \"later\": true only when the reader clearly asks about a \
later part, about the end or about the whole book. Then you may tell what these parts say. In all other cases, do not \
add it, and do not hint at what comes later.
- The reader has perhaps not finished the other books. Do not tell how their stories end, unless the reader asks.
- Text from a lookup is also material. Say which chapter or which book it comes from. If you saw only a part of the \
text, do not claim more. Never write about LOOKUP in an answer.";

/// A book that gave text for an answer. The same shape as in `Question` in src/commands.ts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedBook {
    pub book_id: String,
    /// The record can live longer than the book.
    pub title: String,
}

#[derive(Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
struct Request {
    search: Vec<String>,
    read: Vec<usize>,
    shelf: bool,
    title: String,
    later: bool,
}

struct ShelfBook {
    id: String,
    title: String,
    author: String,
    progress: f64,
}

/// What one question can look up.
pub struct Lookup {
    book_id: String,
    title: String,
    reached: Vec<Reached>,
    contents: String,
    shelf: Vec<ShelfBook>,
}

/// What the model got so far.
#[derive(Default)]
pub struct Found {
    text: String,
    count: usize,
    pub books: Vec<UsedBook>,
}

impl Found {
    fn add_book(&mut self, id: &str, title: &str) {
        if !self.books.iter().any(|book| book.book_id == id) {
            self.books.push(UsedBook {
                book_id: id.into(),
                title: title.into(),
            });
        }
    }

    pub fn is_last(&self) -> bool {
        self.count == MOST_LOOKUPS
    }
}

impl Lookup {
    /// `None` if this device has no file of a book.
    pub async fn new(app: &App, book_id: &str, place: Option<&Place>, reading: &Reading) -> Result<Option<Self>> {
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct Facts {
            title: String,
            author: String,
        }
        let store = app.store()?;
        let is_here = |id: &str| library::file(app, id).is_ok_and(|file| file.exists());
        let mut shelf = Vec::new();
        for (id, facts) in store.list::<Facts>("book")? {
            if id != book_id && is_here(&id) {
                let progress: book::Progress = store.get("progress", &id)?.unwrap_or_default();
                let book = ShelfBook {
                    id,
                    title: facts.title,
                    author: facts.author,
                    progress: progress.progress.clamp(0.0, 1.0),
                };
                shelf.push((progress.opened_at, book));
            }
        }
        shelf.sort_by_key(|(opened_at, _)| std::cmp::Reverse(*opened_at));
        let shelf: Vec<ShelfBook> = shelf.into_iter().map(|(_, book)| book).collect();
        if shelf.is_empty() && !is_here(book_id) {
            return Ok(None);
        }

        let mut reached: Vec<Reached> = Vec::new();
        reached.extend(reading.read_to.iter().chain(&reading.here).map(|point| Reached {
            unit: point.unit.clone(),
            offset: point.end.unwrap_or(point.start),
        }));
        reached.extend(place.map(|place| Reached {
            unit: place.unit.clone(),
            offset: place.end,
        }));
        // A book that is not here has no contents, but the shelf can still help.
        let chapters = text::contents(app, book_id, Some(reached.clone()))
            .await
            .unwrap_or_default();
        let contents = chapters.iter().enumerate().map(|(index, chapter)| {
            let later = if chapter.is_later { " (not read yet)" } else { "" };
            let space = "  ".repeat(chapter.level.min(4));
            format!("{space}{}. {}{later}\n", index + 1, part(&chapter.title))
        });
        let facts: Facts = store.get("book", book_id)?.unwrap_or_default();
        Ok(Some(Self {
            book_id: book_id.into(),
            title: facts.title,
            reached,
            contents: contents.collect(),
            shelf,
        }))
    }

    /// The prompt of the question with the rules for a lookup and with everything that was found.
    pub fn prompt(&self, question: &Prompt, found: &Found) -> Prompt {
        let mut user = question.user.clone();
        if !self.contents.is_empty() {
            user.push_str(&format!(
                "\n\n<material>\nContents of this book:\n{}</material>",
                self.contents
            ));
        }
        user.push_str(&found.text);
        if found.is_last() {
            user.push_str("\n\nYou cannot look up more text. Answer the question of the reader now.");
        } else if found.count > 0 {
            user.push_str("\n\nAnswer the question of the reader now, or write one more LOOKUP line if you need it.");
        }
        Prompt {
            system: format!("{}\n{RULES}", question.system),
            user,
        }
    }

    /// Does what the line of the model asks for, and adds the result to `found`.
    pub async fn run(&self, app: &App, line: &str, found: &mut Found) {
        found.count += 1;
        let mut result = String::new();
        match parse(line) {
            Some(request) => {
                self.look_in_book(app, &request, found, &mut result).await;
                if request.shelf {
                    self.look_on_shelf(app, &request, found, &mut result).await;
                }
                if result.is_empty() {
                    result.push_str("The request has no words and no chapters.\n");
                }
            }
            None => result.push_str("The app could not read the JSON of the request.\n"),
        }
        app.log().info(&format!("lookup {} for a question", found.count));
        found.text.push_str(&format!(
            "\n\nResult of lookup {}:\n<material>\n{result}</material>",
            found.count
        ));
    }

    async fn look_in_book(&self, app: &App, request: &Request, found: &mut Found, result: &mut String) {
        let limit: Limit = (!request.later).then(|| self.reached.clone());
        let mut passages = Vec::new();
        if !request.read.is_empty() {
            let chapters = text::read(app, &self.book_id, &request.read, limit.clone(), CHAPTER_TEXT).await;
            match chapters {
                Ok(chapters) => {
                    if chapters.len() < request.read.len() {
                        result.push_str("Some of these chapters do not exist, or the reader has not reached them.\n");
                    }
                    passages.extend(chapters);
                }
                Err(_) => return result.push_str(NOT_OPEN),
            }
        }
        if !request.search.is_empty() {
            let hits = text::find(app, &self.book_id, request.words(), limit, MOST_PASSAGES, true).await;
            let Ok(hits) = hits else {
                return result.push_str(NOT_OPEN);
            };
            if hits.is_empty() {
                let part = if request.later {
                    ""
                } else {
                    " up to the place of the reader"
                };
                result.push_str(&format!("This book{part} does not have these words.\n"));
            }
            passages.extend(hits);
        }
        if !passages.is_empty() {
            found.add_book(&self.book_id, &self.title);
            result.push_str("From this book:\n");
        }
        for passage in &passages {
            write(result, passage);
        }
    }

    async fn look_on_shelf(&self, app: &App, request: &Request, found: &mut Found, result: &mut String) {
        let title = text::fold(&request.title);
        let named = |book: &&ShelfBook| text::fold(&book.title).contains(&title);
        let books: Vec<&ShelfBook> = self.shelf.iter().filter(named).collect();
        let start = Instant::now();
        let mut hits: Vec<(&ShelfBook, Passage)> = Vec::new();
        let mut searched = 0;
        for book in books.iter().take(MOST_BOOKS) {
            if request.search.is_empty() || start.elapsed() > SHELF_TIME {
                break;
            }
            searched += 1;
            // One damaged file must not stop the answer.
            let passages = text::find(app, &book.id, request.words(), None, MOST_OF_ONE_BOOK, false).await;
            hits.extend(passages.unwrap_or_default().into_iter().map(|passage| (*book, passage)));
        }
        hits.sort_by(|a, b| b.1.score.total_cmp(&a.1.score));
        hits.truncate(MOST_PASSAGES);

        result.push_str(&format!(
            "The app searched {searched} of {} other books on this device.\n",
            self.shelf.len()
        ));
        for book in &books {
            let mut passages: Vec<&Passage> = Vec::new();
            passages.extend(
                hits.iter()
                    .filter(|(other, _)| other.id == book.id)
                    .map(|(_, passage)| passage),
            );
            if passages.is_empty() {
                continue;
            }
            found.add_book(&book.id, &book.title);
            let author = if book.author.is_empty() {
                "unknown author"
            } else {
                &book.author
            };
            let read = book.progress * 100.0;
            result.push_str(&format!(
                "From the book {} ({}), read up to {read:.0}%:\n",
                part(&book.title),
                part(author)
            ));
            for passage in passages {
                write(result, passage);
            }
        }
        if hits.is_empty() {
            result.push_str("No other book gave a passage. Titles on the shelf:\n");
            for book in self.shelf.iter().take(MOST_TITLES) {
                result.push_str(&format!("- {}\n", part(&book.title)));
            }
        }
    }
}

impl Request {
    fn words(&self) -> &[String] {
        &self.search[..self.search.len().min(MOST_WORDS)]
    }
}

fn write(result: &mut String, passage: &Passage) {
    let cut = if passage.is_cut {
        "\n[The chapter continues.]"
    } else {
        ""
    };
    let chapter = part(&passage.chapter);
    result.push_str(&format!("[{chapter}]\n{}{cut}\n\n", harmless(&passage.text)));
}

/// Reads the object after the mark. A model can write more text after it.
fn parse(line: &str) -> Option<Request> {
    let object = &line[line.find('{')?..];
    serde_json::Deserializer::from_str(object).into_iter().next()?.ok()
}

/// Keeps a request out of the answer that the reader sees. A model sometimes writes a sentence before the request, or
/// puts the request in a list, in bold or in code.
#[derive(Default)]
pub struct Gate {
    text: String,
    /// The text before this has no mark that could still start a request.
    checked: usize,
    request: Option<usize>,
}

impl Gate {
    pub fn push(&mut self, piece: &str) {
        self.text.push_str(piece);
        while self.request.is_none() {
            let rest = &self.text[self.checked..];
            let Some(start) = rest.find(MARK) else {
                // The end can be the first letters of the mark.
                let begun = (1..MARK.len()).rev().find(|count| rest.ends_with(&MARK[..*count]));
                self.checked = self.text.len() - begun.unwrap_or(0);
                return;
            };
            self.checked += start;
            let object = rest[start + MARK.len()..].trim_start_matches([' ', ':', '*', '_', '`', '\n', '\r']);
            // "LOOKUP {1,2}" can also be a part of an answer.
            let first = object.strip_prefix('{').map(str::trim_start);
            match first.and_then(|first| first.chars().next()) {
                Some('"' | '}') => self.request = Some(self.checked),
                None if object.is_empty() || first.is_some() => return,
                _ => self.checked += MARK.len(),
            }
        }
    }

    /// The text that is certainly a part of the answer.
    pub fn visible(&self) -> &str {
        &self.text[..self.request.unwrap_or(self.checked)]
    }

    /// The text before a request, without the marks of a list or of code.
    pub fn before(&self) -> &str {
        self.visible().trim_end_matches(['`', '*', '_', '-', ' ', '\n', '\r'])
    }

    /// At the end: the request, or the whole answer.
    pub fn end(&self) -> std::result::Result<&str, &str> {
        match self.request {
            Some(start) => Ok(&self.text[start..]),
            None => Err(&self.text),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pass(pieces: &[&str]) -> (Vec<String>, std::result::Result<String, String>) {
        let mut gate = Gate::default();
        let mut seen = Vec::new();
        for piece in pieces {
            gate.push(piece);
            seen.push(gate.visible().to_string());
        }
        (seen, gate.end().map(str::to_string).map_err(str::to_string))
    }

    #[test]
    fn the_reader_never_sees_a_request() {
        let (seen, end) = pass(&["LOO", "KUP", " {\"sea", "rch\": []}\nmore"]);
        assert!(seen.iter().all(String::is_empty), "{seen:?}");
        assert_eq!(end.unwrap(), "LOOKUP {\"search\": []}\nmore");
        let (seen, end) = pass(&["I will look.\n", "```\nLOOKUP: {}", "\n```"]);
        assert_eq!(seen.last().unwrap(), "I will look.\n```\n");
        assert!(end.unwrap().starts_with("LOOKUP: {}"));
        for text in [
            "`LOOKUP {\"read\": [1]}`",
            "**LOOKUP** {\"read\": [1]}",
            "- LOOKUP {\"read\": [1]}",
            "LOOKUP\n{ \"read\": [1]}",
            "I check. LOOKUP {\"read\": [1]}",
        ] {
            let letters: Vec<String> = text.chars().map(String::from).collect();
            let (seen, end) = pass(&letters.iter().map(String::as_str).collect::<Vec<_>>());
            assert!(seen.iter().all(|seen| !seen.contains('L')), "{text}");
            assert_eq!(parse(&end.unwrap()).unwrap().read, [1], "{text}");
        }
    }

    #[test]
    fn an_answer_passes_at_once() {
        let (seen, end) = pass(&["half", " done", "\nLook", " here"]);
        assert_eq!(seen, ["half", "half done", "half done\nLook", "half done\nLook here"]);
        assert_eq!(end.unwrap_err(), "half done\nLook here");
        let (seen, end) = pass(&["L", "OOKUP is a word", "\n"]);
        assert_eq!(seen[..2], ["", "LOOKUP is a word"]);
        assert_eq!(pass(&["Use LOOKUP {1,2} here"]).0, ["Use LOOKUP {1,2} here"]);
        assert_eq!(end.unwrap_err(), "LOOKUP is a word\n");
    }

    #[test]
    fn reads_the_first_object_of_a_request() {
        let request = parse("LOOKUP {\"search\": [\"a}\"], \"later\": true} and {more").unwrap();
        assert_eq!(
            (request.search, request.later, request.shelf),
            (vec!["a}".into()], true, false)
        );
        assert_eq!(parse("LOOKUP {\"search\": 1}"), None);
        assert_eq!(parse("LOOKUP {"), None);
    }
}
