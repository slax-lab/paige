//! Reads the files in an EPUB. All sizes have a limit, and names never touch the file system.

use std::collections::HashMap;
use std::io::{Read, Seek};

use encoding_rs::{Encoding, GB18030, UTF_8, UTF_16BE, UTF_16LE};
use zip::ZipArchive;
use zip::result::ZipError;

use crate::{Error, Result};

const MAX_ENTRIES: usize = 50_000;
/// One text file, for example a chapter or a style sheet.
pub const MAX_TEXT: u64 = 32 * 1024 * 1024;
/// One image or font.
pub const MAX_RESOURCE: u64 = 64 * 1024 * 1024;

/// Finds entries although the names in the book are often slightly wrong.
#[derive(Default)]
struct Names {
    exact: HashMap<String, usize>,
    /// From the name in lower case to the exact name.
    lower: HashMap<String, String>,
    ordered: Vec<String>,
}

pub struct Archive<R> {
    zip: ZipArchive<R>,
    names: Names,
}

impl From<ZipError> for Error {
    fn from(error: ZipError) -> Self {
        match error {
            ZipError::Io(error) if error.kind() != std::io::ErrorKind::UnexpectedEof => {
                Self::new("badBook", format!("cannot read the ZIP file: {}", error.kind()))
            }
            ZipError::UnsupportedArchive(ZipError::PASSWORD_REQUIRED) | ZipError::InvalidPassword => drm(),
            _ => Self::new("badBook", "the ZIP file is damaged"),
        }
    }
}

pub fn drm() -> Error {
    Error::new("drm", "the book is encrypted")
}

pub fn too_large() -> Error {
    Error::new("tooLarge", "a file in the book is too large")
}

impl<R: Read + Seek> Archive<R> {
    pub fn new(reader: R) -> Result<Self> {
        let mut zip = ZipArchive::new(reader)?;
        if zip.len() > MAX_ENTRIES {
            return Err(too_large());
        }
        let mut names = Names::default();
        for index in 0..zip.len() {
            let entry = zip.by_index_raw(index)?;
            if entry.is_dir() {
                continue;
            }
            let raw = entry.name_raw();
            // Old Chinese tools write names in GBK and do not set the UTF-8 flag.
            let name = match std::str::from_utf8(raw) {
                Ok(name) => normalize(name),
                Err(_) => normalize(&GB18030.decode(raw).0),
            };
            names.lower.entry(name.to_lowercase()).or_insert_with(|| name.clone());
            if names.exact.insert(name.clone(), index).is_none() {
                names.ordered.push(name);
            }
        }
        Ok(Self { zip, names })
    }

    pub fn names(&self) -> &[String] {
        &self.names.ordered
    }

    /// Returns the exact name of a file. The case of `name` can be wrong.
    pub fn name(&self, name: &str) -> Option<&str> {
        let names = &self.names;
        let name = match names.exact.contains_key(name) {
            true => name,
            false => names.lower.get(&name.to_lowercase())?,
        };
        names.exact.get_key_value(name).map(|(name, _)| name.as_str())
    }

    pub fn contains(&self, name: &str) -> bool {
        self.name(name).is_some()
    }

    fn find(&self, name: &str) -> Option<usize> {
        self.names.exact.get(self.name(name)?).copied()
    }

    /// Reads a whole file. Fails when the real size is over `limit`, whatever the ZIP header says.
    pub fn read(&mut self, name: &str, limit: u64) -> Result<Vec<u8>> {
        let bytes = self.read_start(name, limit + 1)?;
        if bytes.len() as u64 > limit {
            return Err(too_large());
        }
        Ok(bytes)
    }

    /// Reads at most `length` bytes from the start of a file.
    pub fn read_start(&mut self, name: &str, length: u64) -> Result<Vec<u8>> {
        let index = self
            .find(name)
            .ok_or_else(|| Error::not_found("the file in the book"))?;
        let mut bytes = Vec::new();
        self.zip
            .by_index(index)?
            .take(length)
            .read_to_end(&mut bytes)
            .map_err(|_| Error::new("badBook", "a file in the book is damaged"))?;
        Ok(bytes)
    }

    pub fn text(&mut self, name: &str) -> Result<String> {
        Ok(decode(&self.read(name, MAX_TEXT)?))
    }
}

/// Turns a path into its shortest form: no `.`, `..`, empty parts or backslashes.
/// A path that leaves the book stays at the root, as in a browser.
pub fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// Splits an address in the file `from` into the full path of the target and the fragment.
/// Returns `None` for an address outside the book.
pub fn resolve(from: &str, href: &str) -> Option<(String, Option<String>)> {
    let href = href.trim();
    let (path, fragment) = match href.split_once('#') {
        Some((path, fragment)) => (path, Some(percent_decode(fragment))),
        None => (href, None),
    };
    let fragment = fragment.filter(|fragment| !fragment.is_empty());
    if path.is_empty() {
        return Some((from.into(), fragment));
    }
    if scheme(path).is_some() || path.starts_with("//") {
        return None;
    }
    let path = percent_decode(path.split('?').next().unwrap_or_default());
    if path.starts_with('/') {
        return Some((normalize(&path), fragment));
    }
    let directory = from.rfind('/').map_or("", |end| &from[..end]);
    Some((normalize(&format!("{directory}/{path}")), fragment))
}

/// Returns the scheme of an absolute address in lower case.
pub fn scheme(address: &str) -> Option<String> {
    let (scheme, _) = address.split_once(':')?;
    let valid = scheme.starts_with(|first: char| first.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|next| next.is_ascii_alphanumeric() || "+-.".contains(next));
    valid.then(|| scheme.to_ascii_lowercase())
}

fn percent_decode(text: &str) -> String {
    let bytes: Vec<u8> = percent_encoding::percent_decode_str(text).collect();
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => GB18030.decode(error.as_bytes()).0.into_owned(),
    }
}

/// Decodes a text file. The label in the file can be wrong, so valid UTF-8 always wins.
pub fn decode(bytes: &[u8]) -> String {
    if let Some((encoding, length)) = Encoding::for_bom(bytes) {
        return encoding.decode_without_bom_handling(&bytes[length..]).0.into_owned();
    }
    // `<` as UTF-16 without a byte order mark.
    let encoding = match bytes {
        [b'<', 0, ..] => UTF_16LE,
        [0, b'<', ..] => UTF_16BE,
        _ => match std::str::from_utf8(bytes) {
            Ok(text) => return text.into(),
            Err(_) => declared_encoding(bytes)
                .filter(|encoding| *encoding != UTF_8)
                .unwrap_or_else(|| {
                    // A UTF-8 file with a few damaged bytes, or an old Chinese file without a label.
                    let damaged = String::from_utf8_lossy(bytes)
                        .matches(char::REPLACEMENT_CHARACTER)
                        .count();
                    if damaged * 50 < bytes.len() { UTF_8 } else { GB18030 }
                }),
        },
    };
    encoding.decode_without_bom_handling(bytes).0.into_owned()
}

fn declared_encoding(bytes: &[u8]) -> Option<&'static Encoding> {
    let start = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]).to_ascii_lowercase();
    ["encoding=", "charset="].iter().find_map(|key| {
        let rest = start.split_once(key)?.1.trim_start_matches(['"', '\'']);
        let label = rest.split(['"', '\'', ' ', ';', '>', '?', '/']).next()?;
        Encoding::for_label(label.as_bytes())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_addresses_inside_the_book() {
        let cases = [
            ("OEBPS/text/a.xhtml", "../images/b%20c.png", "OEBPS/images/b c.png"),
            ("OEBPS/a.xhtml", "../../../../etc/passwd", "etc/passwd"),
            ("OEBPS/a.xhtml", "/images/b.png", "images/b.png"),
            ("a.xhtml", "text\\b.xhtml?x=1", "text/b.xhtml"),
            ("a.xhtml", "%C4%C5%BA%B0.png", "呐喊.png"),
        ];
        for (from, href, expected) in cases {
            assert_eq!(resolve(from, href), Some((expected.into(), None)), "{href}");
        }
        assert_eq!(
            resolve("a.xhtml", "#n%201"),
            Some(("a.xhtml".into(), Some("n 1".into())))
        );
    }

    #[test]
    fn rejects_addresses_outside_the_book() {
        for href in [
            "https://a.example/b.png",
            "//a.example/b.png",
            "file:///etc/passwd",
            "JavaScript:x",
        ] {
            assert_eq!(resolve("a.xhtml", href), None, "{href}");
        }
    }

    #[test]
    fn decodes_old_chinese_files() {
        let (gbk, _, _) = GB18030.encode("<?xml version='1.0' encoding='gb2312'?><p>狂人日记</p>");
        assert!(decode(&gbk).contains("狂人日记"));
        let (no_label, _, _) = GB18030.encode("<p>今天晚上，很好的月光。</p>");
        assert!(decode(&no_label).contains("月光"));
        assert_eq!(
            decode("<?xml encoding='gbk'?>月光".as_bytes()),
            "<?xml encoding='gbk'?>月光"
        );
        assert_eq!(decode(b"\xef\xbb\xbfa"), "a");
        assert_eq!(decode(b"<\0p\0>\0"), "<p>");
    }
}
