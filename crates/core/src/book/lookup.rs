//! Finds text in a book for an answer: the parts that match some words, or whole chapters.

use super::chapters::cut;
use super::html::Paragraph;
pub use super::search::fold_text as fold;
use super::search::query;
use super::{BookFile, TocItem, load_once, work};
use crate::{App, Result};

/// Short paragraphs, such as a dialogue, go together up to this size, in characters.
const PART: usize = 500;
/// The longest text of one hit, in characters.
const MAX_HIT: usize = 1200;
const MAX_CHAPTERS: usize = 200;

/// A position that the reader has reached.
#[derive(Clone, Debug, PartialEq)]
pub struct Reached {
    pub unit: String,
    /// A UTF-16 offset, like in a `Place`.
    pub offset: u32,
}

/// How much of a book a lookup can use: all of it, or the text before the last of these positions. Without a known
/// position, that is nothing.
pub type Limit = Option<Vec<Reached>>;

/// One entry of the contents. The number of a chapter is its position in the list, from 1.
#[derive(Clone, Debug, PartialEq)]
pub struct Chapter {
    pub title: String,
    pub level: usize,
    /// The limit does not allow this chapter.
    pub is_later: bool,
    /// The number of the unit and the offset.
    start: (usize, u32),
    end: (usize, u32),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Passage {
    pub chapter: String,
    pub text: String,
    /// The rarer the words in it, the higher.
    pub score: f64,
    /// The text goes on in the book after this.
    pub is_cut: bool,
}

/// The parts of an open book with the best match, in the order of the book.
pub async fn find(
    app: &App,
    id: &str,
    words: &[String],
    limit: Limit,
    most: usize,
    keep_open: bool,
) -> Result<Vec<Passage>> {
    let words = words.to_vec();
    let run = move |file: &BookFile| Ok(file.find(&words, &limit, most));
    if keep_open {
        return work(app, id, run).await;
    }
    // A search of the shelf must not push the book of the reader out of memory.
    let path = crate::library::file(app, id)?;
    super::blocking(move || run(&*load_once(&path)?)).await
}

pub async fn contents(app: &App, id: &str, limit: Limit) -> Result<Vec<Chapter>> {
    work(app, id, move |file| {
        let border = file.border(&limit);
        let mut all = file.contents();
        all.truncate(MAX_CHAPTERS);
        for chapter in &mut all {
            chapter.is_later = chapter.start >= border;
        }
        Ok(all)
    })
    .await
}

/// The text of chapters by their numbers. Each one gets the same part of `most` characters.
pub async fn read(app: &App, id: &str, numbers: &[usize], limit: Limit, most: usize) -> Result<Vec<Passage>> {
    let numbers = numbers.to_vec();
    work(app, id, move |file| Ok(file.read(&numbers, &limit, most))).await
}

impl BookFile {
    fn contents(&self) -> Vec<Chapter> {
        fn collect(file: &BookFile, items: &[TocItem], level: usize, all: &mut Vec<Chapter>) {
            for item in items {
                let path = file.package.full(&item.unit);
                if let Some(index) = file.package.spine.iter().position(|unit| *unit == path) {
                    all.push(Chapter {
                        title: item.title.split_whitespace().collect::<Vec<_>>().join(" "),
                        level,
                        is_later: false,
                        start: (index, item.start),
                        end: (file.units.len(), 0),
                    });
                }
                collect(file, &item.children, level + 1, all);
            }
        }
        let mut toc = self.toc(&self.package.toc);
        if toc.is_empty() {
            toc = self.toc_from_headings();
        }
        let mut all = Vec::new();
        collect(self, &toc, 0, &mut all);
        // A chapter contains its parts, so it ends where the next one of the same or a higher level starts. Entries with
        // the same start, for example from broken links, all get the text.
        for index in 0..all.len() {
            let (level, start) = (all[index].level, all[index].start);
            let next = all[index + 1..]
                .iter()
                .find(|next| next.level <= level && next.start > start);
            if let Some(next) = next.map(|next| next.start) {
                all[index].end = next;
            }
        }
        all
    }

    /// Where the text ends that a lookup can use. A unit can be missing, because the file is another version of the book.
    fn border(&self, limit: &Limit) -> (usize, u32) {
        let Some(reached) = limit else {
            return (self.units.len(), 0);
        };
        let positions = reached.iter().filter_map(|reached| {
            let path = self.package.full(&reached.unit);
            let index = self.package.spine.iter().position(|unit| *unit == path)?;
            Some((index, reached.offset))
        });
        positions.max().unwrap_or_default()
    }

    /// The paragraphs between two positions. The paragraph at the end loses its rest.
    fn between(&self, from: (usize, u32), to: (usize, u32)) -> Vec<(usize, Vec<Paragraph>)> {
        let units = self.units.iter().enumerate().skip(from.0);
        units
            .take_while(|(index, _)| (*index, 0) < to)
            .map(|(index, unit)| {
                let mut paragraphs = unit.paragraphs();
                paragraphs.retain(|one| (index, one.start) >= from && (index, one.start) < to);
                if let Some(last) = paragraphs.last_mut().filter(|last| (index, last.end) > to) {
                    let all: Vec<u16> = unit.text.encode_utf16().collect();
                    let text = all.get(last.start as usize..to.1 as usize).unwrap_or_default();
                    last.text = String::from_utf16_lossy(text)
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    last.end = to.1;
                }
                (index, paragraphs)
            })
            .collect()
    }

    fn find(&self, words: &[String], limit: &Limit, most: usize) -> Vec<Passage> {
        let words = terms(words);
        let contents = self.contents();
        let mut parts: Vec<((usize, u32), String, String)> = Vec::new();
        for (index, paragraphs) in self.between((0, 0), self.border(limit)) {
            for part in cut(paragraphs, PART, |text| text.chars().count()) {
                let text = part.iter().map(|one| one.text.as_str()).collect::<Vec<_>>().join("\n");
                let start = part.first().map_or(0, |one| one.start);
                let folded = fold(&text);
                parts.push(((index, start), text, folded));
            }
        }
        let weights: Vec<f64> = words
            .iter()
            .map(|word| {
                let count = parts.iter().filter(|part| part.2.contains(word.as_str())).count();
                (1.0 + parts.len() as f64 / count.max(1) as f64).ln()
            })
            .collect();
        let mut hits: Vec<(usize, f64)> = parts
            .iter()
            .enumerate()
            .map(|(index, part)| {
                let found = words
                    .iter()
                    .zip(&weights)
                    .filter(|(word, _)| part.2.contains(word.as_str()));
                (index, found.map(|(_, weight)| weight).sum())
            })
            .filter(|(_, score)| *score > 0.0)
            .collect();
        // The sort is stable, so the first of two equal parts stays first.
        hits.sort_by(|a, b| b.1.total_cmp(&a.1));
        hits.truncate(most);
        hits.sort_by_key(|hit| hit.0);
        hits.into_iter()
            .map(|(index, score)| {
                let (start, text, _) = &parts[index];
                let chapter = contents.iter().rfind(|chapter| chapter.start <= *start);
                let text = around(text, &words);
                Passage {
                    chapter: chapter.map(|chapter| chapter.title.clone()).unwrap_or_default(),
                    is_cut: false,
                    text,
                    score,
                }
            })
            .collect()
    }

    fn read(&self, numbers: &[usize], limit: &Limit, most: usize) -> Vec<Passage> {
        let contents = self.contents();
        let border = self.border(limit);
        let chapters: Vec<&Chapter> = numbers
            .iter()
            .filter_map(|number| contents.get(number.checked_sub(1)?))
            .filter(|chapter| chapter.start < border)
            .collect();
        let each = most / chapters.len().max(1);
        chapters
            .into_iter()
            .map(|chapter| {
                let units = self.between(chapter.start, chapter.end.min(border));
                let paragraphs = units.iter().flat_map(|(_, paragraphs)| paragraphs);
                let all = paragraphs.map(|one| one.text.as_str()).collect::<Vec<_>>().join("\n");
                let text: String = all.chars().take(each).collect();
                Passage {
                    chapter: chapter.title.clone(),
                    is_cut: text.len() < all.len() || border < chapter.end,
                    text,
                    score: 0.0,
                }
            })
            .collect()
    }
}

/// A model often gives a phrase that is not in the book word for word, so its longer words also count.
fn terms(words: &[String]) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for phrase in words.iter().filter_map(|word| query(word)) {
        let parts = phrase
            .split(' ')
            .filter(|part| part.chars().count() > 3 && *part != phrase);
        all.extend(parts.map(str::to_string));
        all.push(phrase);
    }
    all.sort_unstable();
    all.dedup();
    all
}

/// The part of a long text around the first word.
fn around(text: &str, words: &[String]) -> String {
    let count = text.chars().count();
    if count <= MAX_HIT {
        return text.into();
    }
    let folded = fold(text);
    let first = words
        .iter()
        .filter_map(|word| folded.find(word.as_str()))
        .min()
        .unwrap_or(0);
    // The folded text can be a little shorter, and the space before the word is much longer than that.
    let first = folded[..first].chars().count();
    let from = first.saturating_sub(MAX_HIT / 3).min(count - MAX_HIT);
    text.chars().skip(from).take(MAX_HIT).collect()
}
