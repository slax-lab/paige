//! The reading time of each day. See docs/spec.md section 10.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app::{args, reply, unknown};
use crate::{App, Error, Result, library};

/// The time of one book on one day on one device. The ID is `date/device/book`. Only this device writes the record,
/// so two devices that read at the same time do not replace the time of each other.
pub const KIND: &str = "readingDay";
/// The interface saves more often than this.
const MAX_SECONDS: u64 = 3600;
const DAY_SECONDS: u64 = 24 * 3600;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadingDay {
    book_id: String,
    /// The local date of the user, such as `2026-01-31`.
    date: String,
    seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BookTime {
    book_id: String,
    seconds: u64,
}

#[derive(Serialize)]
struct Day {
    date: String,
    seconds: u64,
    /// The longest time first.
    books: Vec<BookTime>,
}

pub async fn call(app: &App, action: &str, value: Value) -> Result<Value> {
    match action {
        "add" => {
            add(app, args(value)?)?;
            Ok(Value::Null)
        }
        "days" => reply(days(app)?),
        _ => Err(unknown(action)),
    }
}

/// `2026-01-31`. The date is a part of the ID and comes from the interface.
fn is_date(text: &str) -> bool {
    text.len() == 10
        && text.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

fn add(app: &App, new: ReadingDay) -> Result<()> {
    if !is_date(&new.date) {
        return Err(Error::new("badRequest", "the date is wrong"));
    }
    // Two calls at the same time must not lose a part. A late call must not bring back the time of a deleted book.
    let _books = app.lock_books();
    library::book(app, &new.book_id)?;
    let id = format!("{}/{}/{}", new.date, app.device_id()?, new.book_id);
    let old: ReadingDay = app.store()?.get(KIND, &id)?.unwrap_or_default();
    let seconds = (old.seconds + new.seconds.min(MAX_SECONDS)).min(DAY_SECONDS);
    app.put(KIND, &id, &ReadingDay { seconds, ..new })
}

/// All days with reading time, the oldest first. It adds the times of all devices.
fn days(app: &App) -> Result<Vec<Day>> {
    let mut days: BTreeMap<String, BTreeMap<String, u64>> = BTreeMap::new();
    for (_, item) in app.store()?.list::<ReadingDay>(KIND)? {
        if is_date(&item.date) {
            let time = days.entry(item.date).or_default().entry(item.book_id).or_default();
            *time = time.saturating_add(item.seconds.min(DAY_SECONDS));
        }
    }
    let day = |(date, books): (String, BTreeMap<String, u64>)| {
        let mut books: Vec<BookTime> = books
            .into_iter()
            .map(|(book_id, seconds)| BookTime { book_id, seconds })
            .collect();
        books.sort_by_key(|book| std::cmp::Reverse(book.seconds));
        let seconds = books.iter().map(|book| book.seconds).sum();
        Day { date, seconds, books }
    };
    Ok(days.into_iter().map(day).collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{Config, open_for_test};

    fn app() -> (tempfile::TempDir, App) {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(Config {
            data: dir.path().into(),
            ..Config::default()
        })
        .unwrap();
        open_for_test(&app).unwrap();
        for id in ["a", "b"] {
            app.put("book", id, &json!({ "title": id, "file": id })).unwrap();
        }
        (dir, app)
    }

    async fn read(app: &App, date: &str, book: &str, seconds: u64) -> Result<Value> {
        app.call(
            "reading.add",
            json!({ "date": date, "bookId": book, "seconds": seconds }),
        )
        .await
    }

    #[tokio::test]
    async fn a_day_has_the_time_of_each_book() {
        let (_dir, app) = app();
        read(&app, "2026-02-01", "a", 30).await.unwrap();
        read(&app, "2026-01-31", "a", 60).await.unwrap();
        read(&app, "2026-01-31", "a", 5).await.unwrap();
        read(&app, "2026-01-31", "b", 100).await.unwrap();
        assert_eq!(
            app.call("reading.days", json!({})).await.unwrap(),
            json!([
                { "date": "2026-01-31", "seconds": 165, "books": [
                    { "bookId": "b", "seconds": 100 }, { "bookId": "a", "seconds": 65 }] },
                { "date": "2026-02-01", "seconds": 30, "books": [{ "bookId": "a", "seconds": 30 }] },
            ])
        );
    }

    #[tokio::test]
    async fn the_times_of_two_devices_add_up() {
        let (_dir, app) = app();
        read(&app, "2026-01-31", "a", 60).await.unwrap();
        // The other device read the same book on the same day, and its record is newer.
        let mut other = app.store().unwrap().changes(0, 100).unwrap().pop().unwrap();
        other.id = "2026-01-31/other/a".into();
        other.data["seconds"] = json!(40);
        app.merge(vec![other.clone()]).unwrap();
        app.merge(vec![other]).unwrap();
        read(&app, "2026-01-31", "a", 1).await.unwrap();
        let days = app.call("reading.days", json!({})).await.unwrap();
        assert_eq!(days[0]["seconds"], 101);
    }

    #[tokio::test]
    async fn a_wrong_date_or_a_deleted_book_gets_no_time() {
        let (_dir, app) = app();
        for date in ["", "2026-1-31", "2026/01/31", "../../etc/a"] {
            assert_eq!(read(&app, date, "a", 1).await.unwrap_err().code, "badRequest", "{date}");
        }
        app.call("library.delete", json!({ "ids": ["a"], "everything": true }))
            .await
            .ok();
        assert_eq!(read(&app, "2026-01-31", "a", 1).await.unwrap_err().code, "notFound");
        assert_eq!(app.call("reading.days", json!({})).await.unwrap(), json!([]));
    }
}
