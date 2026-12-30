//! Cuts a book into the parts that go to a model for a translation. The same file always gives the same parts.
//! The rules come from https://github.com/wulujia/ebook-bilingual.

use super::html::{Paragraph, Unit};

/// A part is one request. A small part is ready soon and loses little when the work stops.
const PART_WORDS: usize = 1000;
/// The size of one request for a plugin. Its answer is much shorter than the text, so a large part uses less quota.
const PASSAGE_WORDS: usize = 3000;
/// A longer paragraph is not normal text, and the answer would not fit.
const MAX_PARAGRAPH: usize = 20_000;

/// The start of the title of a chapter that is not worth a translation.
const EXTRA_TITLES: &[&str] = &[
    "index",
    "copyright",
    "acknowledgment",
    "acknowledgement",
    "bibliography",
    "references",
    "recommended reading",
    "contents",
    "table of contents",
    "about the author",
    "also by",
    "by the same author",
    "colophon",
    "credits",
    "permissions",
    "praise for",
    "title page",
];
const EXTRA_TEXT: &[&str] = &[
    "all rights reserved",
    "library of congress",
    "isbn",
    "no part of this book",
    "no part of this publication",
    "catalogue record for this book",
];

#[derive(Debug)]
pub struct Chapter {
    pub unit: String,
    /// Empty for a picture, a copyright page or an index.
    pub parts: Vec<Vec<Paragraph>>,
}

pub fn words(text: &str) -> usize {
    text.split_whitespace().count()
}

fn is_han(letter: char) -> bool {
    matches!(letter, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

/// The numbers of Latin letters and Chinese characters.
pub fn letters(text: &str) -> (usize, usize) {
    let latin = |letter: char| letter.is_alphabetic() && letter < '\u{250}';
    text.chars().fold((0, 0), |(a, b), letter| {
        (a + usize::from(latin(letter)), b + usize::from(is_han(letter)))
    })
}

pub fn chapters<'a>(units: impl Iterator<Item = (String, &'a Unit)>) -> Vec<Chapter> {
    let units: Vec<_> = units.collect();
    // The language in the file is often wrong, so the text decides. The same rule as `isHanText` in src/reader/typeset.ts.
    let (latin, han) = units.iter().fold((0, 0), |sum, (_, unit)| {
        let (latin, han) = letters(&unit.text);
        (sum.0 + latin, sum.1 + han)
    });
    let all: usize = units
        .iter()
        .map(|(_, unit)| unit.text.chars().filter(|next| next.is_alphabetic()).count())
        .sum();
    if latin <= han * 5 || latin * 2 <= all {
        return Vec::new();
    }
    units
        .into_iter()
        .map(|(name, unit)| Chapter {
            unit: name,
            parts: parts(unit),
        })
        .collect()
}

fn parts(unit: &Unit) -> Vec<Vec<Paragraph>> {
    let mut paragraphs = unit.paragraphs();
    paragraphs.retain(|paragraph| {
        let (latin, han) = letters(&paragraph.text);
        latin > 1 && latin > han && paragraph.text.len() <= MAX_PARAGRAPH
    });
    if is_extra(&paragraphs, unit.heading.as_deref()) {
        return Vec::new();
    }
    cut(paragraphs, PART_WORDS, words)
}

pub fn cut(paragraphs: Vec<Paragraph>, limit: usize, measure: impl Fn(&str) -> usize) -> Vec<Vec<Paragraph>> {
    let mut parts: Vec<Vec<Paragraph>> = Vec::new();
    let mut size = 0;
    for paragraph in paragraphs {
        let count = measure(&paragraph.text);
        match parts.last_mut().filter(|_| size + count <= limit) {
            Some(part) => {
                part.push(paragraph);
                size += count;
            }
            None => {
                parts.push(vec![paragraph]);
                size = count;
            }
        }
    }
    parts
}

/// The text of a book for the plugins.
#[derive(Debug)]
pub struct Passages {
    /// A code such as "en", without a region.
    pub language: String,
    pub chapters: Vec<Chapter>,
}

pub fn passages<'a>(units: impl Iterator<Item = (String, &'a Unit)>, declared: &str) -> Passages {
    // A Chinese character counts as one word.
    let size = |text: &str| words(text) + letters(text).1;
    let (mut latin, mut han) = (0, 0);
    let chapters = units
        .map(|(name, unit)| {
            let count = letters(&unit.text);
            latin += count.0;
            han += count.1;
            let mut paragraphs = unit.paragraphs();
            paragraphs.retain(|paragraph| {
                paragraph.text.contains(char::is_alphabetic) && paragraph.text.len() <= MAX_PARAGRAPH
            });
            let is_extra = is_extra(&paragraphs, unit.heading.as_deref());
            Chapter {
                unit: name,
                parts: if is_extra {
                    Vec::new()
                } else {
                    cut(paragraphs, PASSAGE_WORDS, size)
                },
            }
        })
        .collect();
    let declared = declared
        .split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    // The language in the file is often wrong, so the letters decide between Chinese and the other languages.
    let language = match (han * 5 > latin, declared.as_str()) {
        (true, "ja") => "ja",
        (true, _) => "zh",
        (false, "" | "zh" | "ja" | "und" | "eng" | "english") => "en",
        (false, other) => other,
    };
    Passages {
        language: language.into(),
        chapters,
    }
}

/// `true` for a contents page, a copyright page, an index and similar pages.
fn is_extra(paragraphs: &[Paragraph], heading: Option<&str>) -> bool {
    let Some(first) = paragraphs.first() else { return true };
    let title = heading.unwrap_or(&first.text).trim().to_lowercase();
    let is_title = |start: &str| {
        title
            .strip_prefix(start)
            .is_some_and(|rest| !rest.trim_start_matches('s').starts_with(char::is_alphanumeric))
    };
    // A long first line is text and not a title.
    if words(&title) <= 8 && EXTRA_TITLES.iter().any(|start| is_title(start)) {
        return true;
    }
    let count: usize = paragraphs.iter().map(|paragraph| words(&paragraph.text)).sum();
    if count < 300 {
        let start: Vec<String> = paragraphs.iter().take(8).map(|item| item.text.to_lowercase()).collect();
        if EXTRA_TEXT
            .iter()
            .any(|text| start.iter().any(|line| line.contains(text)))
        {
            return true;
        }
    }
    // An index has many short lines with page numbers and no real text.
    let digits = |text: &str| text.chars().filter(char::is_ascii_digit).count();
    let short: Vec<&Paragraph> = paragraphs.iter().filter(|item| words(&item.text) <= 7).collect();
    let numbered = short.iter().filter(|item| digits(&item.text) > 0).count();
    let real = paragraphs
        .iter()
        .filter(|item| words(&item.text) >= 25 && digits(&item.text) * 20 < item.text.len());
    paragraphs.len() >= 12 && short.len() * 5 >= paragraphs.len() * 3 && numbered * 2 >= short.len() && real.count() < 3
}

#[cfg(test)]
mod tests {
    use super::super::html::clean;
    use super::*;

    fn unit(body: &str) -> Unit {
        clean("a.xhtml", &format!("<html><body>{body}</body></html>"))
    }

    fn texts(body: &str) -> Vec<String> {
        unit(body).paragraphs().into_iter().map(|item| item.text).collect()
    }

    #[test]
    fn a_paragraph_is_the_innermost_element() {
        assert_eq!(
            texts("<blockquote><p>One</p><p>Two</p></blockquote><ul><li>Three</li></ul><div>Four <b>bold</b></div>"),
            ["One", "Two", "Three", "Four bold"]
        );
    }

    #[test]
    fn footnote_numbers_tables_and_code_stay_out() {
        assert_eq!(
            texts(
                "<p>A word<sup><a href=\"#n\">1</a></sup> more.</p><div><table><tr><td>cell</td></tr></table></div><div><pre>x = 1</pre></div>"
            ),
            ["A word more."]
        );
    }

    #[test]
    fn only_a_line_break_of_the_book_is_a_line_feed() {
        assert_eq!(
            texts("<p>One\n  line<br/>Two\n<br/><br/>Three</p>"),
            ["One line\nTwo\nThree"]
        );
    }

    #[test]
    fn the_offsets_name_the_text_of_the_unit() {
        let unit = unit("<h1>😀 Title</h1>\n<p>\n  First <i>words</i>. </p><p><sup>1</sup> Note</p>");
        let text: Vec<u16> = unit.text.encode_utf16().collect();
        let quotes: Vec<String> = unit
            .paragraphs()
            .iter()
            .map(|item| String::from_utf16(&text[item.start as usize..item.end as usize]).unwrap())
            .collect();
        assert_eq!(quotes, ["😀 Title", "First words.", "Note"]);
    }

    #[test]
    fn parts_have_a_limited_size_and_keep_all_paragraphs() {
        let body = format!("<p>{}</p>", "word ".repeat(300)).repeat(10);
        let parts = parts(&unit(&body));
        assert_eq!(parts.iter().map(Vec::len).collect::<Vec<_>>(), [3, 3, 3, 1]);
    }

    #[test]
    fn extra_pages_have_no_parts() {
        let index = "<p>Alice, 12, 40</p>".repeat(20);
        for body in [
            "<h1>Contents</h1><p>One</p>",
            "<p>All rights reserved.</p>",
            "<img src=\"a.png\"/>",
            &index,
        ] {
            assert!(parts(&unit(body)).is_empty(), "{body}");
        }
        for body in [
            "<h1>Indexical truth</h1><p>One</p>",
            "<h1>One</h1><p>Creditors came.</p>",
        ] {
            assert!(!parts(&unit(body)).is_empty(), "{body}");
        }
    }

    #[test]
    fn a_chinese_book_has_no_chapters() {
        let (chinese, english) = (
            unit("<p>今天晚上，很好的月光。He said OK.</p>"),
            unit("<p>A fine moon tonight.</p>"),
        );
        assert!(chapters([("a".to_string(), &chinese)].into_iter()).is_empty());
        assert_eq!(chapters([("a".to_string(), &english)].into_iter()).len(), 1);
        let russian = unit("<p>Сегодня вечером луна</p>");
        assert!(chapters([("a".to_string(), &russian)].into_iter()).is_empty());
    }

    #[test]
    fn plugins_get_the_text_of_a_book_in_any_language() {
        let chinese = unit(&format!("<p>{}</p>", "月".repeat(2000)).repeat(3));
        let found = passages([("a".to_string(), &chinese)].into_iter(), "en");
        assert_eq!((found.language.as_str(), found.chapters[0].parts.len()), ("zh", 3));
        for (text, declared, language) in [
            ("A fine moon tonight.", "zh-CN", "en"),
            ("Une belle lune.", "fr-FR", "fr"),
            ("A fine moon tonight.", "eng", "en"),
            ("A fine moon tonight.", "English", "en"),
            ("今夜の月", "ja", "ja"),
        ] {
            let unit = unit(&format!("<p>{text}</p>"));
            assert_eq!(
                passages([("a".to_string(), &unit)].into_iter(), declared).language,
                language
            );
        }
    }
}
