//! Recaps, key ideas, exercises and the rings of the shell. See docs/spec.md sections 8 and 9.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OnceCell};

use crate::app::{args, reply, unknown};
use crate::{App, Error, Place, Result, Store, account, book, library};

mod packs;
mod schedule;
#[cfg(test)]
mod tests;

pub use packs::all as packs;
use packs::{Bundle, Chapter, Exercise, Task};
use schedule::Review;

#[cfg(test)]
pub const TEST_PACKS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/packs");

/// `true` on this device after the shelf got the books of the packs.
const INSTALLED: &str = "learn.installed";
/// The local value with the book and the unit of the first start.
const START: &str = "learn.start";
/// A shorter unit is a title page or a copyright page. It does not grow the shell.
const MIN_CHAPTER: usize = 200;
const DUE_LIMIT: usize = 20;

/// What the learning module keeps in memory for one app.
#[derive(Default)]
pub struct State {
    packs: OnceCell<Arc<Vec<Bundle>>>,
    installing: Mutex<()>,
}

/// The data of an `attempt` record.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    book_id: String,
    exercise_id: String,
    correct: bool,
    at: u64,
}

/// The data of a `chapter` record: a chapter that the user finished.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadChapter {
    book_id: String,
    chapter_id: String,
    title: String,
    read_at: u64,
}

#[derive(Serialize)]
struct PackView<'a> {
    id: &'a str,
    title: &'a str,
    chapters: Vec<ChapterView<'a>>,
}

#[derive(Serialize)]
struct ChapterView<'a> {
    id: &'a str,
    title: &'a str,
    units: &'a [String],
    recap: &'a str,
    ideas: Vec<IdeaView<'a>>,
}

#[derive(Serialize)]
struct IdeaView<'a> {
    title: &'a str,
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<Place>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExerciseView<'a> {
    id: &'a str,
    book_id: &'a str,
    chapter_id: &'a str,
    #[serde(flatten)]
    task: &'a Task,
    question: &'a str,
    explanation: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<Place>,
}

/// The same shape as `BookLearning` in src/commands.ts.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookLearning {
    book_id: String,
    chapters: Vec<ChapterLearning>,
    questions: usize,
    correct: usize,
    due: usize,
    weak: usize,
    #[serde(skip)]
    last_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChapterLearning {
    id: String,
    title: String,
    read: bool,
    exercises: usize,
    answered: usize,
    ring_done: bool,
    /// The time when the ring was complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    ring_at: Option<u64>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BookId {
        book_id: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Exercises {
        book_id: String,
        chapter_id: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Due {
        book_id: Option<String>,
        limit: Option<usize>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Weak {
        book_id: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Answer {
        exercise_id: String,
        correct: bool,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Read {
        book_id: String,
        chapter_id: String,
    }
    #[derive(Deserialize)]
    struct Start {
        language: String,
    }

    match action {
        "pack" => pack(app, &args::<BookId>(value)?.book_id).await,
        "exercises" => {
            let Exercises { book_id, chapter_id } = args(value)?;
            exercises(app, &book_id, chapter_id.as_deref()).await
        }
        "due" => {
            let Due { book_id, limit } = args(value)?;
            due(app, book_id.as_deref(), limit.unwrap_or(DUE_LIMIT)).await
        }
        "weak" => weak(app, args::<Weak>(value)?.book_id.as_deref()).await,
        "answer" => {
            let Answer { exercise_id, correct } = args(value)?;
            answer(app, &exercise_id, correct).await
        }
        "readChapter" => {
            let Read { book_id, chapter_id } = args(value)?;
            reply(read_chapter(app, &book_id, &chapter_id).await?)
        }
        "overview" => reply(overview(app).await?),
        "start" => reply(start(app, &args::<Start>(value)?.language).await?),
        _ => Err(unknown(action)),
    }
}

fn of_book<'a>(packs: &'a [Bundle], book_id: &str) -> Option<&'a Bundle> {
    packs.iter().find(|bundle| bundle.book_id == book_id)
}

async fn pack(app: &App, book_id: &str) -> Result<Value> {
    let packs = packs::all(app).await?;
    let Some(bundle) = of_book(&packs, book_id) else {
        return Ok(Value::Null);
    };
    let mut chapters = Vec::new();
    for chapter in &bundle.pack.chapters {
        let mut ideas = Vec::new();
        for idea in &chapter.ideas {
            ideas.push(IdeaView {
                title: &idea.title,
                text: &idea.text,
                place: packs::place(app, book_id, chapter, &idea.quote).await,
            });
        }
        chapters.push(ChapterView {
            id: &chapter.id,
            title: &chapter.title,
            units: &chapter.units,
            recap: &chapter.recap,
            ideas,
        });
    }
    reply(PackView {
        id: &bundle.pack.id,
        title: &bundle.pack.title,
        chapters,
    })
}

async fn view<'a>(app: &App, bundle: &'a Bundle, chapter: &'a Chapter, exercise: &'a Exercise) -> ExerciseView<'a> {
    ExerciseView {
        id: &exercise.id,
        book_id: &bundle.book_id,
        chapter_id: &chapter.id,
        task: &exercise.task,
        question: &exercise.question,
        explanation: &exercise.explanation,
        place: packs::place(app, &bundle.book_id, chapter, &exercise.quote).await,
    }
}

async fn exercises(app: &App, book_id: &str, chapter_id: Option<&str>) -> Result<Value> {
    let packs = packs::all(app).await?;
    let mut found = Vec::new();
    if let Some(bundle) = of_book(&packs, book_id) {
        for chapter in &bundle.pack.chapters {
            if chapter_id.is_none_or(|id| id == chapter.id) {
                for exercise in &chapter.exercises {
                    found.push(view(app, bundle, chapter, exercise).await);
                }
            }
        }
    }
    reply(found)
}

/// The ID of a `chapter` record. The path of a unit can be too long for an ID.
fn chapter_record(book_id: &str, chapter_id: &str) -> String {
    let hash = Sha256::digest(chapter_id);
    let hash: String = hash[..16].iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{book_id}/{hash}")
}

/// Everything that the user did, read once for one command.
struct History {
    books: Vec<String>,
    /// All attempts by exercise, the oldest first.
    attempts: HashMap<String, Vec<Attempt>>,
    reviews: HashMap<String, Review>,
    chapters: HashMap<String, ReadChapter>,
}

impl History {
    fn read(store: &Store) -> Result<Self> {
        let mut attempts: HashMap<String, Vec<Attempt>> = HashMap::new();
        for (_, attempt) in store.list::<Attempt>("attempt")? {
            attempts.entry(attempt.exercise_id.clone()).or_default().push(attempt);
        }
        for attempts in attempts.values_mut() {
            attempts.sort_by_key(|attempt| attempt.at);
        }
        Ok(Self {
            books: store.list::<Value>("book")?.into_iter().map(|(id, _)| id).collect(),
            attempts,
            reviews: store.list("review")?.into_iter().collect(),
            chapters: store.list("chapter")?.into_iter().collect(),
        })
    }

    fn chapter(&self, book_id: &str, chapter_id: &str) -> Option<&ReadChapter> {
        self.chapters.get(&chapter_record(book_id, chapter_id))
    }

    /// A chapter gives a ring when the user has read it and answered all its exercises.
    fn has_ring(&self, bundle: &Bundle, chapter: &Chapter) -> bool {
        self.chapter(&bundle.book_id, &chapter.id).is_some()
            && chapter
                .exercises
                .iter()
                .all(|exercise| self.attempts.contains_key(&exercise.id))
    }

    fn rings(&self, bundle: &Bundle) -> usize {
        let chapters = bundle.pack.chapters.iter();
        chapters.filter(|chapter| self.has_ring(bundle, chapter)).count()
    }

    /// The time since when the exercise waits. A new exercise waits from the end of its chapter.
    fn due_since(&self, bundle: &Bundle, chapter: &Chapter, exercise: &Exercise, now: u64) -> Option<u64> {
        let since = match self.reviews.get(&exercise.id) {
            Some(review) => review.next_at,
            None => self.chapter(&bundle.book_id, &chapter.id)?.read_at,
        };
        (since <= now).then_some(since)
    }
}

async fn due(app: &App, book_id: Option<&str>, limit: usize) -> Result<Value> {
    let packs = packs::all(app).await?;
    let history = History::read(&*app.store()?)?;
    let now = app.now();
    let mut found = Vec::new();
    for bundle in packs.iter().filter(|bundle| history.books.contains(&bundle.book_id)) {
        if book_id.is_some_and(|id| id != bundle.book_id) {
            continue;
        }
        for chapter in &bundle.pack.chapters {
            for exercise in &chapter.exercises {
                if let Some(since) = history.due_since(bundle, chapter, exercise, now) {
                    // An exercise that comes back is more urgent than a new one.
                    let new = !history.reviews.contains_key(&exercise.id);
                    found.push(((new, since), bundle, chapter, exercise));
                }
            }
        }
    }
    found.sort_by_key(|(order, ..)| *order);
    let mut views = Vec::new();
    for (_, bundle, chapter, exercise) in found.into_iter().take(limit) {
        views.push(view(app, bundle, chapter, exercise).await);
    }
    reply(views)
}

/// The exercises whose last answer was wrong, the latest mistake first.
async fn weak(app: &App, book_id: Option<&str>) -> Result<Value> {
    let packs = packs::all(app).await?;
    let history = History::read(&*app.store()?)?;
    let mut found = Vec::new();
    for bundle in packs.iter() {
        if !history.books.contains(&bundle.book_id) || book_id.is_some_and(|id| id != bundle.book_id) {
            continue;
        }
        for chapter in &bundle.pack.chapters {
            for exercise in &chapter.exercises {
                let last = history.attempts.get(&exercise.id).and_then(|all| all.last());
                if let Some(last) = last.filter(|last| !last.correct) {
                    found.push((last.at, bundle, chapter, exercise));
                }
            }
        }
    }
    found.sort_by_key(|(at, ..)| std::cmp::Reverse(*at));
    let mut views = Vec::new();
    for (_, bundle, chapter, exercise) in found {
        views.push(view(app, bundle, chapter, exercise).await);
    }
    reply(views)
}

async fn answer(app: &App, exercise_id: &str, correct: bool) -> Result<Value> {
    let packs = packs::all(app).await?;
    let bundle = packs
        .iter()
        .find(|bundle| {
            let mut exercises = bundle.pack.chapters.iter().flat_map(|chapter| &chapter.exercises);
            exercises.any(|exercise| exercise.id == exercise_id)
        })
        .ok_or_else(|| Error::not_found("the exercise"))?;
    let store = app.store()?;
    if store.get::<Value>("book", &bundle.book_id)?.is_none() {
        return Err(Error::not_found("the book"));
    }
    let at = app.now();
    let attempt = Attempt {
        book_id: bundle.book_id.clone(),
        exercise_id: exercise_id.into(),
        correct,
        at,
    };
    let rings = History::read(&store)?.rings(bundle);
    let old: Option<Review> = store.get("review", exercise_id)?;
    let review = schedule::next(&bundle.book_id, old.as_ref(), correct, at);
    app.put("attempt", &library::new_id()?, &attempt)?;
    if old.as_ref() != Some(&review) {
        app.put("review", exercise_id, &review)?;
    }
    let ring = History::read(&store)?.rings(bundle) > rings;
    Ok(json!({ "nextAt": review.next_at, "ring": ring }))
}

/// `chapter_id` is a chapter of the pack, or a unit that the user finished. The first time stays.
async fn read_chapter(app: &App, book_id: &str, chapter_id: &str) -> Result<()> {
    let packs = packs::all(app).await?;
    let store = app.store()?;
    if store.get::<Value>("book", book_id)?.is_none() {
        return Err(Error::not_found("the book"));
    }
    let (id, title) = match of_book(&packs, book_id) {
        Some(bundle) => {
            let mut chapters = bundle.pack.chapters.iter();
            // A chapter with more than one unit ends with its last unit.
            let ends = |chapter: &&Chapter| {
                chapter.id == chapter_id || chapter.units.last().is_some_and(|unit| unit == chapter_id)
            };
            match chapters.find(ends) {
                Some(chapter) => (chapter.id.clone(), chapter.title.clone()),
                None => return Ok(()),
            }
        }
        None => match title_of(app, book_id, chapter_id).await? {
            Some(title) => (chapter_id.to_string(), title),
            None => return Ok(()),
        },
    };
    let record = chapter_record(book_id, &id);
    if store.get::<ReadChapter>("chapter", &record)?.is_none() {
        let read = ReadChapter {
            book_id: book_id.into(),
            chapter_id: id,
            title,
            read_at: app.now(),
        };
        app.put("chapter", &record, &read)?;
    }
    Ok(())
}

/// The title of a unit in a book without a pack. `None` if the unit is not a chapter.
async fn title_of(app: &App, book_id: &str, unit: &str) -> Result<Option<String>> {
    #[derive(Deserialize)]
    struct Detail {
        units: Vec<Unit>,
    }
    #[derive(Deserialize)]
    struct Unit {
        unit: String,
        length: usize,
        title: Option<String>,
    }
    let detail = book::call(app, "open", json!({ "id": book_id })).await?;
    let detail: Detail = serde_json::from_value(detail)?;
    let found = detail.units.into_iter().find(|item| item.unit == unit);
    let unit = found.ok_or_else(|| Error::not_found("the chapter"))?;
    Ok(unit.title.filter(|_| unit.length >= MIN_CHAPTER))
}

async fn overview(app: &App) -> Result<Vec<BookLearning>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Question {
        book_id: String,
        created_at: u64,
    }
    let packs = packs::all(app).await?;
    let store = app.store()?;
    let history = History::read(&store)?;
    let questions = store.list::<Question>("qa")?;
    let now = app.now();

    let mut books = Vec::new();
    for book_id in &history.books {
        let asked = questions.iter().filter(|(_, question)| question.book_id == *book_id);
        let mut book = BookLearning {
            book_id: book_id.clone(),
            questions: asked.clone().count(),
            last_at: asked.map(|(_, question)| question.created_at).max().unwrap_or(0),
            ..BookLearning::default()
        };
        if let Some(bundle) = of_book(&packs, book_id) {
            for chapter in &bundle.pack.chapters {
                book.add(bundle, chapter, &history, now);
            }
        } else {
            let mut chapters: Vec<_> = history
                .chapters
                .values()
                .filter(|chapter| chapter.book_id == *book_id)
                .collect();
            chapters.sort_by_key(|chapter| chapter.read_at);
            for chapter in chapters {
                book.last_at = book.last_at.max(chapter.read_at);
                book.chapters.push(ChapterLearning {
                    id: chapter.chapter_id.clone(),
                    title: chapter.title.clone(),
                    read: true,
                    exercises: 0,
                    answered: 0,
                    ring_done: true,
                    ring_at: Some(chapter.read_at),
                });
            }
            if book.last_at == 0 {
                continue;
            }
        }
        books.push(book);
    }
    books.sort_by_key(|book| std::cmp::Reverse(book.last_at));
    Ok(books)
}

impl BookLearning {
    fn add(&mut self, bundle: &Bundle, chapter: &Chapter, history: &History, now: u64) {
        let read_at = history
            .chapter(&bundle.book_id, &chapter.id)
            .map(|chapter| chapter.read_at);
        let mut answered = 0;
        let mut ring_at = read_at.unwrap_or(0);
        for exercise in &chapter.exercises {
            if history.due_since(bundle, chapter, exercise, now).is_some() {
                self.due += 1;
            }
            let attempts = history.attempts.get(&exercise.id);
            let Some((first, last)) = attempts.and_then(|all| Some((all.first()?, all.last()?))) else {
                continue;
            };
            answered += 1;
            ring_at = ring_at.max(first.at);
            self.last_at = self.last_at.max(last.at);
            if last.correct {
                self.correct += 1;
            } else {
                self.weak += 1;
            }
        }
        self.last_at = self.last_at.max(read_at.unwrap_or(0));
        let ring_done = history.has_ring(bundle, chapter);
        self.chapters.push(ChapterLearning {
            id: chapter.id.clone(),
            title: chapter.title.clone(),
            read: read_at.is_some(),
            exercises: chapter.exercises.len(),
            answered,
            ring_done,
            ring_at: ring_done.then_some(ring_at),
        });
    }
}

/// Puts the books of the packs on the shelf, once for each account on this device.
pub async fn install(app: App, store: Arc<Store>) -> Result<()> {
    let _one = app.learn().installing.lock().await;
    if store.local::<bool>(INSTALLED)?.unwrap_or_default() {
        return Ok(());
    }
    for bundle in packs::all(&app).await?.iter() {
        let current = app.store()?;
        if !Arc::ptr_eq(&current, &store) {
            return Err(Error::new("signedOut", "the account changed"));
        }
        // A deleted book stays deleted, also when the user deleted it on another device.
        library::import_default(&app, &bundle.pack.title, bundle.epub.to_vec()).await?;
    }
    store.set_local(INSTALLED, &true)
}

/// The book and the place for the first start of a new user. `None` if the user already reads something,
/// or if another approved device exists: its books and places arrive by sync.
async fn start(app: &App, language: &str) -> Result<Option<Value>> {
    let store = app.store()?;
    install(app.clone(), store.clone()).await?;
    if !store.list::<Value>("progress")?.is_empty() {
        return Ok(None);
    }
    let devices = account::call(app, "devices", Value::Null).await?;
    let is_other = |device: &Value| device["approved"] == true && device["current"] == false;
    if devices.as_array().is_some_and(|all| all.iter().any(is_other)) {
        return Ok(None);
    }
    let packs = packs::all(app).await?;
    let mut books: Vec<&Bundle> = Vec::new();
    for bundle in packs.iter() {
        if store.get::<Value>("book", &bundle.book_id)?.is_some() {
            books.push(bundle);
        }
    }
    let same_language = books.iter().find(|bundle| bundle.pack.language.starts_with(language));
    let Some(bundle) = same_language.or(books.first()) else {
        return Ok(None);
    };
    let unit = bundle
        .chapter(&bundle.pack.start_chapter)
        .and_then(|chapter| chapter.units.first());
    let place = match unit {
        Some(unit) => {
            let text = book::text(app, &bundle.book_id, unit).await?;
            let quote = text.chars().take(40).collect();
            Some(Place {
                unit: unit.clone(),
                start: 0,
                end: 0,
                quote,
            })
        }
        None => None,
    };
    store.set_local(START, &(&bundle.book_id, unit))?;
    Ok(Some(json!({ "bookId": bundle.book_id, "place": place })))
}

/// `true` for the place where the app opened the first book of a new user.
pub fn is_start(store: &Store, book: &str, place: &Place) -> Result<bool> {
    let start: Option<(String, Option<String>)> = store.local(START)?;
    Ok(place.start == 0 && start.is_some_and(|(id, unit)| id == book && unit.as_ref() == Some(&place.unit)))
}
