//! The log of this device. It helps to find the cause of a problem. Nothing sends it: the user reads it and shares it.
//!
//! A line has a time, a level and a text about one operation: its name, its result and its duration.
//! It never has the content of a book, a note, a question, an email address, a file name or a key.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::app::{args, reply, unknown};
use crate::store::now_ms;
use crate::{AccountState, App, Error, Result};

/// The newest file comes first.
const FILES: [&str; 3] = ["paige.log", "paige.1.log", "paige.2.log"];
const MAX_FILE: u64 = 1024 * 1024;
const MAX_TEXT: usize = 1000;
/// A longer word can be a key.
const MAX_WORD: usize = 40;

pub struct Log {
    files: Mutex<Files>,
}

struct Files {
    directory: PathBuf,
    max: u64,
    /// The last line without its time, and how often it came again.
    last: String,
    repeats: usize,
}

impl Log {
    pub(crate) fn new(directory: PathBuf) -> Self {
        Self::with_limit(directory, MAX_FILE)
    }

    fn with_limit(directory: PathBuf, max: u64) -> Self {
        Self {
            files: Mutex::new(Files {
                directory,
                max,
                last: String::new(),
                repeats: 0,
            }),
        }
    }

    fn files(&self) -> MutexGuard<'_, Files> {
        self.files.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `text` must not contain user content.
    pub fn info(&self, text: &str) {
        // A log that cannot be written must not stop the work.
        let _ = self.files().add("INFO", text);
    }

    /// `text` must not contain user content.
    pub fn error(&self, text: &str) {
        let _ = self.files().add("ERROR", text);
    }

    pub fn failure(&self, what: &str, error: &Error) {
        self.error(&format!("{what} failed {}: {}", error.code, safe(&error.message)));
    }

    /// Writes the end of a command.
    pub fn result<T>(&self, name: &str, start: Instant, result: &Result<T>) {
        let name = word(name);
        let time = start.elapsed().as_millis();
        match result {
            Ok(_) => self.info(&format!("{name} ok {time} ms")),
            // The user stopped it.
            Err(error) if matches!(error.code, "cancelled" | "stopped") => {
                self.info(&format!("{name} {} {time} ms", error.code));
            }
            // A phone and a browser have no `shell.*`. The interface finds this out with a call.
            Err(error) if error.code == "unknownCommand" && name.starts_with("shell.") => {}
            Err(error) => self.failure(&format!("{name} {time} ms"), error),
        }
    }

    /// Also writes the panics of this process into the log.
    pub fn catch_panics(self: &Arc<Self>) {
        let log = self.clone();
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let payload = info.payload();
            let text = payload
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| payload.downcast_ref::<String>().map(String::as_str));
            let place = info.location().map_or_else(String::new, |location| {
                let file = location.file().rsplit(['/', '\\']).next().unwrap_or_default();
                format!("{file}:{}", location.line())
            });
            log.error(&format!("panic {place} {}", safe(text.unwrap_or_default())));
            before(info);
        }));
    }

    /// All lines, the oldest first.
    fn read(&self) -> io::Result<String> {
        self.files().read()
    }
}

impl Files {
    fn add(&mut self, level: &str, text: &str) -> io::Result<()> {
        // One event is one line.
        let line = format!("{level} {}", text.replace(char::is_control, " "));
        // An error that comes again and again must not push the older lines out.
        if line == self.last {
            self.repeats += 1;
            return Ok(());
        }
        self.flush()?;
        self.write(&line)?;
        self.last = line;
        Ok(())
    }

    fn flush(&mut self) -> io::Result<()> {
        match std::mem::take(&mut self.repeats) {
            0 => Ok(()),
            count => self.write(&format!("INFO the last line came {count} more times")),
        }
    }

    fn write(&self, line: &str) -> io::Result<()> {
        let path = self.directory.join(FILES[0]);
        if fs::metadata(&path).is_ok_and(|data| data.len() >= self.max) {
            for index in (1..FILES.len()).rev() {
                let _ = fs::rename(self.directory.join(FILES[index - 1]), self.directory.join(FILES[index]));
            }
        }
        writeln!(open(&self.directory, &path)?, "{} {line}", time(now_ms()))
    }

    fn read(&mut self) -> io::Result<String> {
        self.flush()?;
        let mut text = String::new();
        for name in FILES.iter().rev() {
            match fs::read(self.directory.join(name)) {
                Ok(bytes) => text.push_str(&String::from_utf8_lossy(&bytes)),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok(text)
    }
}

/// Opens the file for each line, so the log also works after somebody deletes the directory.
/// Only the user of this computer can read it.
fn open(directory: &Path, path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).or_else(|_| {
        fs::create_dir_all(directory)?;
        options.open(path)
    })
}

/// Makes the text of an error safe. Such a text can quote a value, or name a file or an address.
fn safe(text: &str) -> String {
    let is_long = text.chars().nth(MAX_TEXT).is_some();
    let text: String = text.chars().take(MAX_TEXT).collect();
    let is_quote = |c: char| matches!(c, '"' | '\'' | '`');
    let text = match (text.find(is_quote), text.rfind(is_quote)) {
        // A value can contain the same mark, so everything between the first and the last mark goes.
        (Some(first), Some(last)) if first < last && !is_long => {
            format!("{} … {}", &text[..first], &text[last + 1..])
        }
        (Some(first), _) => format!("{} …", &text[..first]),
        _ => text,
    };
    let is_safe = |word: &str| {
        word.len() <= MAX_WORD
            && word
                .bytes()
                .all(|b| b.is_ascii_graphic() && !matches!(b, b'/' | b'\\' | b'@'))
    };
    let mut words: Vec<&str> = text
        .split_whitespace()
        .map(|word| if is_safe(word) { word } else { "…" })
        .collect();
    words.dedup_by(|a, b| *a == "…" && *b == "…");
    words.join(" ")
}

/// Keeps a name of the program, for example of a command or a place in the code.
fn word(text: &str) -> &str {
    let good = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':');
    if (1..=80).contains(&text.len()) && text.bytes().all(good) {
        text
    } else {
        "other"
    }
}

/// The start of a random device ID. It connects the logs of two devices.
pub(crate) fn short(id: &str) -> &str {
    word(id.get(..6).unwrap_or(id))
}

/// `2026-12-26T08:30:00.000Z`
fn time(ms: u64) -> String {
    let (days, rest) = (ms / 86_400_000, ms % 86_400_000);
    // The calendar repeats every 400 years = 146097 days. Here a year starts in March, so a leap day is its last day.
    let days = days + 719_468;
    let (era, day) = (days / 146_097, days % 146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    let date = day - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    let year = era * 400 + year + u64::from(month <= 2);
    let (hour, minute, second) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60);
    format!(
        "{year:04}-{month:02}-{date:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z",
        rest % 1000
    )
}

/// The first lines of the text that the user shares.
fn about(app: &App, agent: &str) -> String {
    let config = app.config();
    let account = match app.account() {
        AccountState::SignedIn {
            device_id,
            approved,
            offline,
            ..
        } => format!(
            "signed in, device {}, approved {approved}, offline {offline}",
            short(&device_id)
        ),
        AccountState::SignedOut => "signed out".into(),
    };
    let agent: String = agent.chars().filter(|c| matches!(c, ' '..='~')).take(300).collect();
    format!(
        "Paige {} {} {} {}\n{agent}\n{account}\n\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        if config.computer { "computer" } else { "phone" },
    )
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    #[derive(Deserialize)]
    struct Read {
        agent: String,
    }
    #[derive(Deserialize)]
    struct Report {
        error: bool,
        text: String,
        /// Places in the code of the interface.
        #[serde(default)]
        at: Vec<String>,
    }
    match action {
        "read" => {
            let about = about(app, &args::<Read>(value)?.agent);
            let log = app.log().clone();
            let lines = tokio::task::spawn_blocking(move || log.read())
                .await
                .map_err(|_| Error::new("storage", "the log was not read"))??;
            reply(json!({ "about": about, "lines": lines }))
        }
        "report" => {
            let Report { error, text, at } = args(value)?;
            let at: String = at.iter().take(8).map(|place| format!(" {}", word(place))).collect();
            let text = format!("ui {}{at}", safe(&text));
            if error {
                app.log().error(&text);
            } else {
                app.log().info(&text);
            }
            reply(())
        }
        _ => Err(unknown(action)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(log: &Log) -> Vec<String> {
        log.read().unwrap().lines().map(Into::into).collect()
    }

    #[test]
    fn a_repeated_line_takes_one_line() {
        let dir = tempfile::tempdir().unwrap();
        let log = Log::new(dir.path().join("logs"));
        for _ in 0..500 {
            log.error("the same\nerror");
        }
        log.info("next");
        let lines = lines(&log);
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines[0].ends_with("Z ERROR the same error"));
        assert!(lines[1].ends_with("INFO the last line came 499 more times"));
        assert!(lines[2].ends_with("INFO next"));
    }

    #[test]
    fn old_lines_go_and_a_new_start_keeps_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..60 {
            Log::with_limit(dir.path().into(), 200).info(&format!("line {index}."));
        }
        let lines = lines(&Log::new(dir.path().into()));
        assert!(lines.last().unwrap().ends_with("line 59."));
        assert!((10..20).contains(&lines.len()), "{lines:?}");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), FILES.len());
        // The order stays.
        assert!(lines.is_sorted(), "{lines:?}");
    }

    #[test]
    fn a_problem_with_the_directory_does_not_stop_the_work() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        let log = Log::new(logs.clone());
        log.info("one");
        fs::remove_dir_all(&logs).unwrap();
        log.info("two");
        assert!(lines(&log)[0].ends_with("two"));
        fs::remove_dir_all(&logs).unwrap();
        fs::write(&logs, "a file").unwrap();
        log.info("three");
    }

    #[cfg(unix)]
    #[test]
    fn other_users_cannot_read_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        Log::new(dir.path().into()).info("one");
        let mode = fs::metadata(dir.path().join(FILES[0])).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn the_text_of_an_error_loses_its_values() {
        for (text, expected) in [
            ("the database is locked", "the database is locked"),
            (
                r#"invalid type: string "He said "meet me" today", expected u64 at line 1"#,
                "invalid type: string … , expected u64 at line 1",
            ),
            ("invalid type: string \"no end", "invalid type: string …"),
            ("open /Users/someone/my book.epub: denied", "open … book.epub: denied"),
            ("for a@b.com and C:\\Users\\x", "for … and …"),
            ("今天晚上 很好的月光 failed", "… failed"),
            ("key sk-0123456789012345678901234567890123456789", "key …"),
        ] {
            assert_eq!(safe(text), expected);
        }
        let long = format!("value \"{}\" end \"", "secret ".repeat(300));
        assert_eq!(safe(&long), "value …");
    }

    #[test]
    fn a_name_with_other_characters_does_not_enter() {
        assert_eq!(word("index-a1.js:1:200"), "index-a1.js:1:200");
        for bad in ["", "a b", "a@b.com", "月光", "x/y"] {
            assert_eq!(word(bad), "other");
        }
        assert_eq!((short("0123456789abcdef"), short("test")), ("012345", "test"));
    }

    #[tokio::test]
    async fn commands_leave_lines_without_user_content() {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(crate::Config {
            data: dir.path().into(),
            device_name: "My private computer".into(),
            ..Default::default()
        })
        .unwrap();
        crate::open_for_test(&app).unwrap();
        let _ = app.call("library.list", json!({})).await.unwrap();
        // The error of `serde` quotes the wrong value.
        let _ = app
            .call("library.delete", json!({ "ids": "secret title" }))
            .await
            .unwrap_err();
        let _ = app
            .import("secret-name.epub", b"secret text".to_vec())
            .await
            .unwrap_err();
        let _ = app.call("secret name", json!({})).await.unwrap_err();
        let _ = app.call("shell.state", json!({})).await.unwrap_err();
        let report = json!({ "error": true, "text": "TypeError: x of \"secret\"", "at": ["a.js:1:2", "secret place"] });
        app.call("log.report", report).await.unwrap();
        app.close().await;

        let read = app.call("log.read", json!({ "agent": "Agent/1\n月" })).await.unwrap();
        let (about, lines) = (read["about"].as_str().unwrap(), read["lines"].as_str().unwrap());
        assert!(about.contains("\nAgent/1\nsigned out\n"), "{about}");
        for part in [
            "INFO start ",
            "INFO account opened",
            "INFO library.list ok ",
            "ERROR library.delete ",
            "failed badRequest: invalid type: string …",
            "INFO import 11 bytes",
            "ERROR import ",
            "ERROR other ",
            "ERROR ui TypeError: x of … a.js:1:2 other",
            "INFO account closed",
            "INFO exit",
        ] {
            assert!(lines.contains(part), "{part} is not in:\n{lines}");
        }
        for part in ["secret", "test@example.com", "private", "shell.state"] {
            assert!(!format!("{about}{lines}").contains(part), "{part} is in:\n{lines}");
        }
    }

    #[test]
    fn a_time_is_readable() {
        assert_eq!(time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(time(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(time(1_767_225_599_999), "2025-12-31T23:59:59.999Z");
        assert_eq!(time(1_767_225_600_000), "2026-01-01T00:00:00.000Z");
    }
}
