//! The plugin file. plugins/README.md describes it for the authors. plugins/check.mjs has the same rules, and
//! plugins/cases.json tests both.

use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

const FORMAT: u64 = 1;
const MAX_BYTES: usize = 64 * 1024;
/// Only plugins in the app have IDs with this start.
const OFFICIAL: &str = "paige.";
const FIELDS: &[&str] = &[
    "paigePlugin",
    "id",
    "version",
    "name",
    "description",
    "author",
    "icon",
    "books",
    "show",
    "prompt",
];
const ICONS: &[&str] = &["plugin", "people", "place", "idea", "time"];
const DISPLAYS: &[&str] = &["marks", "below", "list"];

/// A text of the author in the languages of the interface.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Local {
    zh: String,
    en: String,
}

/// The same shape as `Plugin` in src/commands.ts.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Plugin {
    pub id: String,
    version: u64,
    name: Local,
    description: Local,
    author: String,
    icon: String,
    /// Empty for all books.
    languages: Vec<String>,
    show: Vec<String>,
    pub prompt: String,
    /// It is a part of the app.
    pub official: bool,
}

impl Plugin {
    /// Names the task that the user agreed to. Another task needs a new start.
    pub fn task(&self) -> String {
        let hash = Sha256::digest(self.prompt.as_bytes());
        hash.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    pub fn fits(&self, language: &str) -> bool {
        self.languages.is_empty() || self.languages.iter().any(|code| code == language)
    }

    /// All results go below a paragraph, so the exact words in it are not important.
    pub fn is_below_only(&self) -> bool {
        self.show == ["below"]
    }
}

/// The message is the name of the field and never text from the file, because it goes into the log.
fn bad(field: &'static str) -> Error {
    Error::new("badPlugin", field)
}

/// Reads the file of a user.
pub fn read(text: &str) -> Result<(Value, Plugin)> {
    if text.len() > MAX_BYTES {
        return Err(bad("json"));
    }
    // Some editors on Windows write a mark at the start of the file.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: Value = serde_json::from_str(text).map_err(|_| bad("json"))?;
    let plugin = parse(&value, false)?;
    Ok((value, plugin))
}

/// Checks a plugin. The value can come from another device.
pub fn parse(value: &Value, official: bool) -> Result<Plugin> {
    let fields = value.as_object().ok_or_else(|| bad("json"))?;
    let get = |name: &str| fields.get(name).filter(|value| !value.is_null());
    if get("paigePlugin").and_then(Value::as_u64) != Some(FORMAT) {
        return Err(bad("paigePlugin"));
    }
    if fields
        .iter()
        .any(|(name, value)| !value.is_null() && !FIELDS.contains(&name.as_str()))
    {
        return Err(bad("unknown"));
    }
    let id = get("id").and_then(Value::as_str).filter(|id| is_id(id));
    let id = id
        .filter(|id| id.starts_with(OFFICIAL) == official)
        .ok_or_else(|| bad("id"))?;
    // JSON has one type for numbers, so 1.0 is a whole number too.
    let version = get("version")
        .and_then(Value::as_f64)
        .filter(|version| version.fract() == 0.0 && (1.0..=1_000_000.0).contains(version))
        .ok_or_else(|| bad("version"))? as u64;
    let name = get("name")
        .and_then(|value| local(value, 30))
        .ok_or_else(|| bad("name"))?;
    let description = match get("description") {
        Some(value) => local(value, 200).ok_or_else(|| bad("description"))?,
        None => Local {
            zh: String::new(),
            en: String::new(),
        },
    };
    let author = match get("author") {
        Some(value) => text(value, 60).ok_or_else(|| bad("author"))?,
        None => String::new(),
    };
    let icon = match get("icon") {
        Some(value) => value
            .as_str()
            .filter(|icon| ICONS.contains(icon))
            .ok_or_else(|| bad("icon"))?,
        None => ICONS[0],
    };
    let languages = match get("books") {
        Some(value) => languages(value).ok_or_else(|| bad("books"))?,
        None => Vec::new(),
    };
    let show = get("show")
        .and_then(|value| list(value, DISPLAYS.len(), |name| DISPLAYS.contains(&name)))
        .ok_or_else(|| bad("show"))?;
    let prompt = get("prompt")
        .and_then(|value| text(value, 4000))
        .ok_or_else(|| bad("prompt"))?;
    Ok(Plugin {
        id: id.into(),
        version,
        name,
        description,
        author,
        icon: icon.into(),
        languages,
        show,
        prompt,
        official,
    })
}

/// The ID is a part of the IDs of records, so it has no slash and a limited length.
fn is_id(id: &str) -> bool {
    let is_part = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    id.len() <= 64 && id.contains('.') && id.split('.').all(is_part)
}

fn text(value: &Value, limit: usize) -> Option<String> {
    let text = value.as_str()?;
    (!text.trim().is_empty() && text.chars().count() <= limit).then(|| text.trim().into())
}

/// One text, or a text for each language. A missing language gets the other text.
fn local(value: &Value, limit: usize) -> Option<Local> {
    if value.is_string() {
        let text = text(value, limit)?;
        return Some(Local {
            zh: text.clone(),
            en: text,
        });
    }
    let texts: &Map<String, Value> = value.as_object()?;
    if texts.keys().any(|language| !matches!(language.as_str(), "zh" | "en")) {
        return None;
    }
    let get = |language: &str| match texts.get(language) {
        Some(value) => text(value, limit).map(Some),
        None => Some(None),
    };
    let (zh, en) = (get("zh")?, get("en")?);
    Some(Local {
        zh: zh.clone().or_else(|| en.clone())?,
        en: en.or(zh)?,
    })
}

fn list(value: &Value, limit: usize, test: impl Fn(&str) -> bool) -> Option<Vec<String>> {
    let mut found: Vec<String> = Vec::new();
    for item in value.as_array()? {
        let item = item
            .as_str()
            .filter(|item| test(item) && !found.iter().any(|old| old == item))?;
        found.push(item.into());
    }
    (!found.is_empty() && found.len() <= limit).then_some(found)
}

fn languages(value: &Value) -> Option<Vec<String>> {
    let books = value.as_object().filter(|books| books.len() == 1)?;
    let is_code = |code: &str| (2..=3).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_lowercase());
    list(books.get("languages")?, 20, is_code)
}
