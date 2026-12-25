//! The English dictionary in the app. It works without a network, and nobody gets the word.
//! scripts/dictionary.mjs builds the data and describes its format.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app::{args, reply, unknown};
use crate::{App, Result};

static WORDS: &str = include_str!("../data/dictionary.tsv");

#[derive(Debug, PartialEq, Serialize)]
struct Entry {
    /// The basic form: "go" for "went".
    word: &'static str,
    chinese: Vec<&'static str>,
    english: Vec<&'static str>,
}

pub async fn call(_app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "lookup" => {
            #[derive(Deserialize)]
            struct Lookup {
                word: String,
            }
            let Lookup { word } = args(value)?;
            reply(lookup(&word))
        }
        _ => Err(unknown(action)),
    }
}

fn lookup(word: &str) -> Option<Entry> {
    let word = word.replace('’', "'").to_ascii_lowercase();
    let owner = word.strip_suffix("'s").or(word.strip_suffix('\''));
    // Old books write "pine-apple" and "book-shelf".
    let (word, line) = find(&word)
        .or_else(|| find(owner?))
        .or_else(|| find(&word.replace('-', "")))?;
    let (word, line) = match line.strip_prefix('=') {
        Some(base) => find(base)?,
        None => (word, line),
    };
    let (chinese, english) = line.split_once('\t')?;
    let list = |text: &'static str| text.split(" | ").filter(|item| !item.is_empty()).collect();
    Some(Entry {
        word,
        chinese: list(chinese),
        english: list(english),
    })
}

/// A binary search in the text. Returns the word and the rest of its line.
fn find(word: &str) -> Option<(&'static str, &'static str)> {
    let bytes = WORDS.as_bytes();
    let (mut low, mut high) = (0, bytes.len());
    // Both ends are always the start of a line.
    while low < high {
        let middle = low + (high - low) / 2;
        let start = bytes[low..middle]
            .iter()
            .rposition(|&byte| byte == b'\n')
            .map_or(low, |at| low + at + 1);
        let end = middle + bytes[middle..].iter().position(|&byte| byte == b'\n')?;
        let (key, rest) = WORDS[start..end].split_once('\t')?;
        match key.cmp(word) {
            std::cmp::Ordering::Equal => return Some((key, rest)),
            std::cmp::Ordering::Less => low = end + 1,
            std::cmp::Ordering::Greater => high = start,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str) -> Option<&'static str> {
        lookup(text).map(|entry| entry.word)
    }

    #[test]
    fn a_word_has_both_languages() {
        let entry = lookup("doubtfully").unwrap();
        assert_eq!(entry.chinese, ["adv. 含糊地；怀疑地"]);
        assert_eq!(entry.english, ["adv. in a doubtful manner"]);
    }

    #[test]
    fn other_forms_lead_to_the_basic_form() {
        for (form, base) in [
            ("Went", "go"),
            ("children", "child"),
            ("WAS", "be"),
            ("does", "do"),
            ("largest", "large"),
            ("Pigeon’s", "pigeon"),
            ("to-day", "to-day"),
            ("pine-apple", "pineapple"),
        ] {
            assert_eq!(word(form), Some(base), "{form}");
        }
    }

    #[test]
    fn a_form_with_its_own_meaning_shows_both() {
        let entry = lookup("rose").unwrap();
        assert!(entry.chinese[0].starts_with("rise "), "{entry:?}");
        assert!(entry.chinese[1].contains("玫瑰"), "{entry:?}");
    }

    #[test]
    fn a_pronoun_has_no_wrong_english_meaning() {
        assert_eq!(lookup("it").unwrap().english, [""; 0]);
    }

    /// The limit of three lines must not remove the most usual meaning.
    #[test]
    fn a_common_word_keeps_its_usual_meaning() {
        for (word, meaning) in [
            ("well", "很好地"),
            ("still", "仍然"),
            ("even", "甚至"),
            ("like", "如同"),
            ("like", "喜欢"),
            ("mine", "我的"),
            ("close", "关"),
            ("now", "现在"),
        ] {
            let chinese = lookup(word).unwrap().chinese;
            assert!(chinese.concat().contains(meaning), "{word}: {chinese:?}");
        }
    }

    /// "wound" as a form of "wind" is not "air moving".
    #[test]
    fn a_form_of_a_verb_has_the_meaning_of_the_verb() {
        for word in ["wound", "boiling", "acting", "fishing", "blowing"] {
            let entry = lookup(word).unwrap();
            assert!(entry.chinese[0].ends_with(" 的变化形式"), "{entry:?}");
            assert!(entry.english[0].starts_with("v. "), "{entry:?}");
        }
    }

    #[test]
    fn unknown_text_has_no_entry() {
        for text in ["", "-", "'", "hjckrrh", "月光", "a\tb", "zzzzzz", "\n"] {
            assert_eq!(word(text), None, "{text}");
        }
    }

    #[test]
    fn the_data_is_complete_and_in_order() {
        let mut last = "";
        for line in WORDS.lines() {
            let (key, rest) = line.split_once('\t').unwrap();
            assert!(last < key, "{key}");
            last = key;
            match rest.strip_prefix('=') {
                Some(base) => assert!(!find(base).unwrap().1.starts_with('='), "{key}"),
                None => assert_eq!(rest.matches('\t').count(), 1, "{key}"),
            }
        }
        // The first and the last line are not special cases.
        assert!(find(WORDS.split('\t').next().unwrap()).is_some());
        assert!(find(last).is_some());
    }
}
