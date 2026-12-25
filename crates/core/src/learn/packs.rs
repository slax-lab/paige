//! Content packs: the official ones in the program, or the ones of a test. See packs/README.md.

use std::borrow::Cow;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{App, Error, Place, Result, book};

include!(concat!(env!("OUT_DIR"), "/packs.rs"));

/// The longest quote of a place, in characters.
const MAX_QUOTE: usize = 1000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pack {
    pub id: String,
    pub title: String,
    pub language: String,
    pub start_chapter: String,
    pub chapters: Vec<Chapter>,
}

#[derive(Debug, Deserialize)]
pub struct Chapter {
    pub id: String,
    pub title: String,
    pub units: Vec<String>,
    pub recap: String,
    pub ideas: Vec<Idea>,
    #[serde(default)]
    pub exercises: Vec<Exercise>,
}

#[derive(Debug, Deserialize)]
pub struct Idea {
    pub title: String,
    pub text: String,
    pub quote: String,
}

#[derive(Debug, Deserialize)]
pub struct Exercise {
    pub id: String,
    #[serde(flatten)]
    pub task: Task,
    pub question: String,
    pub explanation: String,
    pub quote: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Task {
    Choice { options: Vec<String>, answer: usize },
    Open { answer: String },
}

/// A pack and its book.
pub struct Bundle {
    pub pack: Pack,
    pub epub: Cow<'static, [u8]>,
    /// The ID that the library gives to this file.
    pub book_id: String,
}

impl Bundle {
    fn new(pack: &str, epub: Cow<'static, [u8]>) -> Result<Self> {
        let hash: String = Sha256::digest(&epub).iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(Self {
            pack: serde_json::from_str(pack)?,
            book_id: hash[..32].into(),
            epub,
        })
    }

    pub fn chapter(&self, id: &str) -> Option<&Chapter> {
        self.pack.chapters.iter().find(|chapter| chapter.id == id)
    }
}

fn official() -> Vec<Result<Bundle>> {
    let bundle = |(pack, epub): &(&str, &'static [u8])| Bundle::new(pack, Cow::Borrowed(*epub));
    OFFICIAL.iter().map(bundle).collect()
}

/// Reads the packs of a test. An empty path means no packs.
fn from_directory(directory: &Path) -> Vec<Result<Bundle>> {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut paths: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
    paths.sort();
    let read = |path: std::path::PathBuf| {
        let pack = std::fs::read_to_string(path.join("pack.json"))?;
        Bundle::new(&pack, std::fs::read(path.join("book.epub"))?.into())
    };
    paths.into_iter().filter(|path| path.is_dir()).map(read).collect()
}

/// All packs of this app. The first call reads them outside the async threads.
pub async fn all(app: &App) -> Result<Arc<Vec<Bundle>>> {
    let load = || async {
        let stand_ins = app.stand_ins();
        tokio::task::spawn_blocking(move || {
            let bundles = match &stand_ins.packs {
                Some(directory) => from_directory(directory),
                None => official(),
            };
            // `cargo test packs` finds a damaged pack. The app continues with the others.
            Arc::new(bundles.into_iter().flatten().collect())
        })
        .await
        .map_err(|_| Error::new("storage", "the packs could not be read"))
    };
    app.learn().packs.get_or_try_init(load).await.cloned()
}

/// Finds a quote in a chapter. Returns `None` while the book is still on another device.
pub async fn place(app: &App, book_id: &str, chapter: &Chapter, quote: &str) -> Option<Place> {
    for unit in &chapter.units {
        let text = book::text(app, book_id, unit).await.ok()?;
        if let Some(place) = find(unit, &text, quote) {
            return Some(place);
        }
    }
    None
}

fn find(unit: &str, text: &str, quote: &str) -> Option<Place> {
    let at = text.find(quote).filter(|_| !quote.is_empty())?;
    let start = text[..at].encode_utf16().count() as u32;
    Some(Place {
        unit: unit.into(),
        start,
        end: start + quote.encode_utf16().count() as u32,
        quote: quote.chars().take(MAX_QUOTE).collect(),
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::{Config, StandIns, open_for_test};

    /// Cuts `text` at the UTF-16 offsets of the place, as the interface does.
    fn is_at(place: &Place, text: &str, quote: &str) -> bool {
        let text: Vec<u16> = text.encode_utf16().collect();
        let part = text.get(place.start as usize..place.end as usize);
        place.quote == quote && part.is_some_and(|part| String::from_utf16_lossy(part) == quote)
    }

    /// Checks one pack with the rules of packs/README.md. Returns all problems.
    async fn problems(app: &App, bundle: &Bundle) -> Vec<String> {
        let pack = &bundle.pack;
        let mut problems = Vec::new();
        let mut check = |good: bool, text: String| {
            if !good {
                problems.push(format!("{}: {text}", pack.id));
            }
        };
        let book = app.import("book.epub", bundle.epub.to_vec()).await;
        check(
            book.is_ok(),
            format!("the book does not open: {:?}", book.as_ref().err()),
        );
        if let Ok(book) = &book {
            check(book["id"] == bundle.book_id.as_str(), "the book has another ID".into());
        }
        check(
            bundle.chapter(&pack.start_chapter).is_some(),
            "startChapter does not exist".into(),
        );

        let (mut chapters, mut exercises, mut units) = (HashSet::new(), HashSet::new(), HashSet::new());
        for (index, chapter) in pack.chapters.iter().enumerate() {
            let id = &chapter.id;
            check(chapters.insert(id), format!("{id}: the ID is not unique"));
            check(!chapter.title.trim().is_empty(), format!("{id}: no title"));
            check(!chapter.units.is_empty(), format!("{id}: no units"));
            check(
                chapter.recap.trim().is_empty() == (index == 0),
                format!("{id}: only the first recap is empty"),
            );
            check(
                (2..=4).contains(&chapter.ideas.len()),
                format!("{id}: {} ideas", chapter.ideas.len()),
            );
            check(
                (3..=5).contains(&chapter.exercises.len()),
                format!("{id}: {} exercises", chapter.exercises.len()),
            );
            let mut texts = Vec::new();
            for unit in &chapter.units {
                check(units.insert(unit), format!("{id}: {unit} is in two chapters"));
                match book::text(app, &bundle.book_id, unit).await {
                    Ok(text) => texts.push(text),
                    Err(error) => check(false, format!("{id}: {unit}: {}", error.code)),
                }
            }
            let ideas = chapter.ideas.iter().map(|idea| (&idea.title, &idea.quote));
            let quotes = ideas.chain(chapter.exercises.iter().map(|exercise| (&exercise.id, &exercise.quote)));
            for (name, quote) in quotes {
                let found = !quote.trim().is_empty() && texts.iter().any(|text| text.contains(quote.as_str()));
                check(found, format!("{id}: the quote of {name} is not in the chapter"));
                let count: usize = texts.iter().map(|text| text.matches(quote.as_str()).count()).sum();
                check(
                    count < 2,
                    format!("{id}: the quote of {name} is in the chapter {count} times"),
                );
                if let Some(place) = place(app, &bundle.book_id, chapter, quote).await {
                    let text = book::text(app, &bundle.book_id, &place.unit).await.unwrap_or_default();
                    check(
                        is_at(&place, &text, quote),
                        format!("{id}: the place of {name} is wrong"),
                    );
                }
            }
            for idea in &chapter.ideas {
                let full = !idea.title.trim().is_empty() && !idea.text.trim().is_empty();
                check(full, format!("{id}: an idea has no text"));
            }
            for exercise in &chapter.exercises {
                let id = &exercise.id;
                check(exercises.insert(id), format!("{id}: the ID is not unique"));
                check(
                    id.starts_with(&format!("{}-", pack.id)),
                    format!("{id}: the ID does not start with the pack ID"),
                );
                let full = !exercise.question.trim().is_empty() && !exercise.explanation.trim().is_empty();
                check(full, format!("{id}: no question or explanation"));
                match &exercise.task {
                    Task::Choice { options, answer } => {
                        let different: HashSet<_> = options.iter().map(|option| option.trim()).collect();
                        check(
                            different.len() == 4 && options.len() == 4,
                            format!("{id}: needs 4 different options"),
                        );
                        check(*answer < options.len(), format!("{id}: the answer is not an option"));
                    }
                    Task::Open { answer } => check(!answer.trim().is_empty(), format!("{id}: no answer")),
                }
            }
        }
        let answers = pack
            .chapters
            .iter()
            .flat_map(|chapter| &chapter.exercises)
            .filter_map(|exercise| match exercise.task {
                Task::Choice { answer, .. } => Some(answer),
                Task::Open { .. } => None,
            });
        let answers: Vec<usize> = answers.collect();
        for option in 0..4 {
            let count = answers.iter().filter(|answer| **answer == option).count();
            // With 4 options, an even spread is 25%.
            let spread = answers.len() < 8 || (count > 0 && count * 2 <= answers.len());
            check(
                spread,
                format!("option {option} is correct {count} times of {}", answers.len()),
            );
        }
        problems
    }

    fn app(directory: &Path) -> App {
        let app = App::new(Config {
            data: directory.into(),
            ..Config::default()
        })
        .unwrap();
        app.use_stand_ins(StandIns {
            packs: Some(Default::default()),
            ..StandIns::default()
        });
        open_for_test(&app).unwrap();
        app
    }

    #[tokio::test]
    async fn official_packs_follow_the_rules() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let mut found = Vec::new();
        for bundle in official() {
            found.extend(problems(&app, &bundle.unwrap()).await);
        }
        assert!(found.is_empty(), "{}", found.join("\n"));
    }

    #[tokio::test]
    async fn the_check_of_packs_finds_mistakes() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let mut bundles = from_directory(Path::new(super::super::TEST_PACKS));
        let mut bundle = bundles.remove(1).unwrap();
        assert_eq!(problems(&app, &bundle).await, Vec::<String>::new());

        bundle.pack.start_chapter = "none".into();
        bundle.pack.chapters[1].ideas[0].quote = "not in the book".into();
        bundle.pack.chapters[1].exercises[0].id = bundle.pack.chapters[0].exercises[0].id.clone();
        bundle.pack.chapters[1].exercises[1].id = "c2-2".into();
        bundle.pack.chapters[2].units = vec!["text/none.xhtml".into()];
        let found = problems(&app, &bundle).await.join("\n");
        for text in [
            "startChapter",
            "the quote of",
            "is not unique",
            "start with the pack",
            "notFound",
        ] {
            assert!(found.contains(text), "{text} is not in:\n{found}");
        }
    }

    #[test]
    fn a_place_counts_in_utf16() {
        let place = find("u", "😀 慢慢走", "慢走").unwrap();
        assert_eq!((place.start, place.end), (4, 6));
        assert_eq!(find("u", "abc", ""), None);

        assert!(is_at(&place, "😀 慢慢走", "慢走"));
        let wrong = Place {
            start: 3,
            end: 5,
            ..place
        };
        assert!(!is_at(&wrong, "😀 慢慢走", "慢走"));
    }
}
