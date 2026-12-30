//! Finds text in a book. A search ignores the case, the width of letters and the kind of white space.

use serde::Serialize;

use super::html::Unit;
use crate::Place;

/// More results than this do not help a reader, and a list of them is slow.
pub const MAX_HITS: usize = 1000;
const CONTEXT: usize = 30;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub place: Place,
    pub before: String,
    pub after: String,
}

fn fold(character: char) -> char {
    match character {
        '\u{ff01}'..='\u{ff5e}' => fold(char::from_u32(character as u32 - 0xfee0).unwrap_or(character)),
        '\u{2018}' | '\u{2019}' => '\'',
        '\u{201c}' | '\u{201d}' => '"',
        character if character.is_ascii_uppercase() => character.to_ascii_lowercase(),
        character if character.is_whitespace() => ' ',
        // Letters without a case are the most frequent ones in Chinese books.
        '\u{2e80}'..='\u{ffff}' => character,
        character => {
            let mut lower = character.to_lowercase();
            match (lower.next(), lower.next()) {
                (Some(lower), None) => lower,
                _ => character,
            }
        }
    }
}

/// Calls `each` for each folded character with its byte position and its UTF-16 position in the text.
/// White space becomes one space. A line feed marks the border of a block, so a search does not cross it.
fn folded(unit: &Unit, mut each: impl FnMut(char, usize, u32)) {
    let mut breaks = unit.breaks.iter().copied().peekable();
    let mut offset = 0;
    let mut space = true;
    for (byte, character) in unit.text.char_indices() {
        while breaks.next_if(|at| *at <= offset).is_some() {
            each('\n', byte, offset);
            space = true;
        }
        let next = fold(character);
        if next != ' ' || !space {
            each(next, byte, offset);
        }
        space = next == ' ';
        offset += character.len_utf16() as u32;
    }
}

/// The text in the form that a query has.
pub fn fold_text(text: &str) -> String {
    text.split_whitespace()
        .map(|word| word.chars().map(fold).collect())
        .collect::<Vec<String>>()
        .join(" ")
}

/// Prepares a query. Returns `None` for an empty one.
pub fn query(text: &str) -> Option<String> {
    Some(fold_text(text)).filter(|query| !query.is_empty())
}

/// Adds the hits of one unit. `query` comes from the function `query`.
pub fn search(name: &str, unit: &Unit, query: &str, hits: &mut Vec<SearchHit>) {
    let mut text = String::with_capacity(unit.text.len());
    folded(unit, |character, _, _| text.push(character));
    let mut found = text
        .match_indices(query)
        .take(MAX_HITS.saturating_sub(hits.len()))
        .map(|(start, _)| (start, start + query.len()))
        .peekable();
    if found.peek().is_none() {
        return;
    }

    // Walk again to find the original positions of the hits.
    let mut position = 0;
    let mut start = None;
    let mut ranges = Vec::new();
    folded(unit, |character, byte, offset| {
        let Some((from, to)) = found.peek().copied() else {
            return;
        };
        if position == from {
            start = Some((byte, offset));
        }
        position += character.len_utf8();
        if position >= to {
            if let Some((start_byte, start_offset)) = start.take() {
                let length = unit.text[byte..].chars().next().map_or(0, char::len_utf8);
                let units = unit.text[byte..byte + length].encode_utf16().count() as u32;
                ranges.push((start_byte..byte + length, start_offset..offset + units));
            }
            found.next();
        }
    });
    for (bytes, offsets) in ranges {
        let before = unit.text[..bytes.start].chars().rev().take(CONTEXT);
        let before = snippet(before, offsets.start, false, unit);
        let after = snippet(unit.text[bytes.end..].chars().take(CONTEXT), offsets.end, true, unit);
        hits.push(SearchHit {
            place: Place {
                unit: name.into(),
                start: offsets.start,
                end: offsets.end,
                quote: unit.text[bytes].chars().take(super::MAX_QUOTE).collect(),
            },
            before: before.chars().rev().collect(),
            after,
        });
    }
}

/// Collects characters from `offset` on, forwards or backwards, with a space between blocks.
fn snippet(characters: impl Iterator<Item = char>, mut offset: u32, forwards: bool, unit: &Unit) -> String {
    let mut text = String::new();
    for character in characters {
        let gap = character.is_whitespace() || unit.breaks.binary_search(&offset).is_ok();
        if gap && !text.ends_with(' ') {
            text.push(' ');
        }
        if !character.is_whitespace() {
            text.push(character);
        }
        let units = character.len_utf16() as u32;
        offset = if forwards {
            offset + units
        } else {
            offset.saturating_sub(units)
        };
    }
    text
}

#[cfg(test)]
mod tests {
    use super::super::html::clean;
    use super::*;

    fn find(html: &str, text: &str) -> Vec<(u32, u32, String, String, String)> {
        let mut hits = Vec::new();
        search("a", &clean("a", html), &query(text).unwrap(), &mut hits);
        let parts = |hit: SearchHit| (hit.place.start, hit.place.end, hit.place.quote, hit.before, hit.after);
        hits.into_iter().map(parts).collect()
    }

    #[test]
    fn ignores_case_width_and_white_space() {
        let hits = find("<p>A big \n <b>Ｗhale</b>.</p>", "BIG whale");
        assert_eq!(hits, [(2, 13, "big \n Ｗhale".into(), "A ".into(), ".".into())]);
    }

    #[test]
    fn counts_in_utf16() {
        assert_eq!(find("<p>😀月光😀</p>", "月光")[0].0, 2);
        assert_eq!(find("<p>a😀</p>", "😀")[0].1, 3);
    }

    #[test]
    fn does_not_join_words_of_two_paragraphs() {
        assert!(find("<p>月</p><p>光</p>", "月光").is_empty());
        let hits = find("<p>one</p><p>two</p><p>three</p>", "two");
        assert_eq!((hits[0].3.as_str(), hits[0].4.as_str()), ("one ", " three"));
    }

    #[test]
    fn finds_all_hits_in_order() {
        let hits = find("<p>aXa</p><p>axa a</p>", "a");
        assert_eq!(hits.iter().map(|hit| hit.0).collect::<Vec<_>>(), [0, 2, 3, 5, 7]);
        assert!(query(" \n").is_none());
    }
}
