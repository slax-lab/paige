//! The database of one library. Synced data is a set of records, and the newest clock wins.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{Error, Result};

/// A remote clock that is further ahead than this is wrong. It would win over all later edits.
const MAX_CLOCK_LEAD_MS: u64 = 10 * 60 * 1000;
/// A larger record cannot go to another device.
const MAX_RECORD_BYTES: usize = 1024 * 1024;
const MAX_NAME_BYTES: usize = 200;
const PAGE_RECORDS: usize = 500;
/// A deleted record of these kinds never returns, also if another device wrote it later. An answer can end after the
/// user deleted its question on another device. The ID of a question is never used again.
const FINAL_DELETIONS: [&str; 1] = [crate::ai::QUESTION];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub kind: String,
    pub id: String,
    pub clock: String,
    pub deleted: bool,
    pub data: Value,
    /// The local write number. A peer uses it to ask for later records only.
    #[serde(default)]
    pub seq: i64,
}

/// How far a peer has read this database. `epoch` names the opening of the database that wrote `seq`.
/// After a restore from a backup, or a power loss, the same `seq` can stand for a different write. The epoch shows this.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Cursor {
    pub epoch: String,
    pub seq: i64,
}

/// A part of the records for a peer.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Page {
    pub records: Vec<Record>,
    /// The start of the next page. Not set for an empty database.
    pub cursor: Option<Cursor>,
    pub more: bool,
}

pub struct Store {
    db: Mutex<Connection>,
    device: String,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn format_clock(ms: u64, counter: u32, device: &str) -> String {
    format!("{ms:013}-{counter:06}-{device}")
}

fn parse_clock(clock: &str) -> Option<(u64, u32)> {
    let mut parts = clock.splitn(3, '-');
    let (ms, counter, device) = (parts.next()?, parts.next()?, parts.next()?);
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if ms.len() != 13 || counter.len() != 6 || !digits(ms) || !digits(counter) {
        return None;
    }
    if device.is_empty() || device.len() > MAX_NAME_BYTES {
        return None;
    }
    Some((ms.parse().ok()?, counter.parse().ok()?))
}

fn fits(kind: &str, id: &str, data: &Value) -> bool {
    kind.len() <= MAX_NAME_BYTES && id.len() <= MAX_NAME_BYTES && data.to_string().len() <= MAX_RECORD_BYTES
}

fn record(row: &Row) -> rusqlite::Result<Record> {
    let data: String = row.get("data")?;
    Ok(Record {
        kind: row.get("kind")?,
        id: row.get("id")?,
        clock: row.get("clock")?,
        deleted: row.get("deleted")?,
        data: serde_json::from_str(&data).unwrap_or(Value::Null),
        seq: row.get("seq")?,
    })
}

fn next_seq(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("UPDATE counter SET seq = seq + 1 RETURNING seq", [], |row| row.get(0))
}

fn write(db: &Connection, record: &Record) -> rusqlite::Result<()> {
    let seq = next_seq(db)?;
    db.execute(
        "INSERT INTO records (kind, id, clock, deleted, data, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (kind, id) DO UPDATE SET clock = ?3, deleted = ?4, data = ?5, seq = ?6",
        params![
            record.kind,
            record.id,
            record.clock,
            record.deleted,
            record.data.to_string(),
            seq
        ],
    )?;
    Ok(())
}

fn is_known(db: &Connection, kind: &str, id: &str) -> Result<bool> {
    let query = "SELECT EXISTS (SELECT 1 FROM records WHERE kind = ?1 AND id = ?2)";
    Ok(db.query_row(query, [kind, id], |row| row.get(0))?)
}

impl Store {
    pub fn open(path: &Path, device: &str) -> Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS records (
                 kind TEXT NOT NULL, id TEXT NOT NULL, clock TEXT NOT NULL,
                 deleted INTEGER NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL,
                 PRIMARY KEY (kind, id)
             ) WITHOUT ROWID;
             CREATE UNIQUE INDEX IF NOT EXISTS records_seq ON records (seq);
             CREATE INDEX IF NOT EXISTS records_clock ON records (clock);
             CREATE TABLE IF NOT EXISTS counter (seq INTEGER NOT NULL);
             INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter);
             CREATE TABLE IF NOT EXISTS local (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
             -- Each opening starts an epoch at the current seq. An epoch without writes is in no cursor.
             CREATE TABLE IF NOT EXISTS epochs (id TEXT PRIMARY KEY, start INTEGER NOT NULL) WITHOUT ROWID;
             BEGIN IMMEDIATE;
             DELETE FROM epochs WHERE start = (SELECT seq FROM counter);
             INSERT INTO epochs SELECT lower(hex(randomblob(8))),
                 CASE WHEN EXISTS (SELECT 1 FROM epochs) THEN (SELECT seq FROM counter) ELSE 0 END;
             COMMIT;",
        )?;
        Ok(Self {
            db: Mutex::new(db),
            device: device.into(),
        })
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Closes the file. Later calls fail, so a late task cannot change a closed library.
    pub fn close(&self) {
        if let Ok(empty) = Connection::open_in_memory() {
            *self.db() = empty;
        }
    }

    fn next_clock(&self, db: &Connection) -> Result<String> {
        let last: Option<String> = db.query_row("SELECT MAX(clock) FROM records", [], |row| row.get(0))?;
        let (last_ms, last_counter) = last.as_deref().and_then(parse_clock).unwrap_or_default();
        let now = now_ms();
        Ok(if now > last_ms {
            format_clock(now, 0, &self.device)
        } else if last_counter >= 999_999 {
            format_clock(last_ms + 1, 0, &self.device)
        } else {
            format_clock(last_ms, last_counter + 1, &self.device)
        })
    }

    pub fn put(&self, kind: &str, id: &str, data: &impl Serialize) -> Result<()> {
        self.save(kind, id, serde_json::to_value(data)?, false)
    }

    pub fn delete(&self, kind: &str, id: &str) -> Result<()> {
        self.save(kind, id, Value::Null, true)
    }

    /// `true` if there is a record, a deleted one included.
    pub fn is_known(&self, kind: &str, id: &str) -> Result<bool> {
        is_known(&self.db(), kind, id)
    }

    /// `true` if there is a record of this kind that is not deleted.
    pub fn has_any(&self, kind: &str) -> Result<bool> {
        let query = "SELECT EXISTS (SELECT 1 FROM records WHERE kind = ?1 AND deleted = 0)";
        Ok(self.db().query_row(query, [kind], |row| row.get(0))?)
    }

    /// Removes all records of these kinds, and the local values whose names start with one of `local`. Other devices do
    /// not hear about this.
    pub fn erase(&self, kinds: &[&str], local: &[&str]) -> Result<()> {
        let mut db = self.db();
        let transaction = db.transaction()?;
        for kind in kinds {
            transaction.execute("DELETE FROM records WHERE kind = ?1", [kind])?;
        }
        for start in local {
            transaction.execute("DELETE FROM local WHERE substr(key, 1, length(?1)) = ?1", [start])?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Writes a record with the oldest possible clock, if there is no record, a deleted one included.
    /// Each decision of the user on another device wins over it. Returns `false` if there is a record.
    pub fn put_default(&self, kind: &str, id: &str, data: &impl Serialize) -> Result<bool> {
        let mut db = self.db();
        let transaction = db.transaction()?;
        if is_known(&transaction, kind, id)? {
            return Ok(false);
        }
        let record = Record {
            kind: kind.into(),
            id: id.into(),
            clock: format_clock(1, 0, &self.device),
            deleted: false,
            data: serde_json::to_value(data)?,
            seq: 0,
        };
        write(&transaction, &record)?;
        transaction.commit()?;
        Ok(true)
    }

    fn save(&self, kind: &str, id: &str, data: Value, deleted: bool) -> Result<()> {
        if !fits(kind, id, &data) {
            return Err(Error::new("tooLarge", "the record is too large"));
        }
        let mut db = self.db();
        let transaction = db.transaction()?;
        let clock = self.next_clock(&transaction)?;
        write(
            &transaction,
            &Record {
                kind: kind.into(),
                id: id.into(),
                clock,
                deleted,
                data,
                seq: 0,
            },
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn get<T: DeserializeOwned>(&self, kind: &str, id: &str) -> Result<Option<T>> {
        let found = self
            .db()
            .query_row(
                "SELECT * FROM records WHERE kind = ?1 AND id = ?2 AND deleted = 0",
                [kind, id],
                record,
            )
            .optional()?;
        found
            .map(|item| serde_json::from_value(item.data).map_err(Error::from))
            .transpose()
    }

    /// Returns `(id, data)` pairs. Skips records that this version cannot read, so one bad record does not hide the others.
    pub fn list<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<(String, T)>> {
        let db = self.db();
        let mut query = db.prepare_cached("SELECT * FROM records WHERE kind = ?1 AND deleted = 0 ORDER BY id")?;
        let records = query.query_map([kind], record)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(records
            .into_iter()
            .filter_map(|item| Some((item.id, serde_json::from_value(item.data).ok()?)))
            .collect())
    }

    /// Like `list`, but only for IDs that start with `prefix` and a slash. It does not read the other records.
    pub fn list_under<T: DeserializeOwned>(&self, kind: &str, prefix: &str) -> Result<Vec<(String, T)>> {
        let db = self.db();
        // `0` is the character after the slash.
        let mut query = db.prepare_cached(
            "SELECT * FROM records WHERE kind = ?1 AND id > ?2 || '/' AND id < ?2 || '0' AND deleted = 0 ORDER BY id",
        )?;
        let records = query
            .query_map([kind, prefix], record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(records
            .into_iter()
            .filter_map(|item| Some((item.id, serde_json::from_value(item.data).ok()?)))
            .collect())
    }

    /// The IDs of `list_under`, without the data.
    pub fn ids_under(&self, kind: &str, prefix: &str) -> Result<Vec<String>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT id FROM records WHERE kind = ?1 AND id > ?2 || '/' AND id < ?2 || '0' AND deleted = 0 ORDER BY id",
        )?;
        let ids = query
            .query_map([kind, prefix], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(ids)
    }

    /// Returns records, deleted ones included, that this device wrote after `seq`.
    pub fn changes(&self, seq: i64, limit: usize) -> Result<Vec<Record>> {
        let db = self.db();
        let mut query = db.prepare_cached("SELECT * FROM records WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
        let records = query
            .query_map(params![seq, limit as i64], record)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(records)
    }

    /// Returns the records after `cursor` for a peer. Starts again when the cursor does not belong to this database.
    pub fn page(&self, cursor: Option<&Cursor>) -> Result<Page> {
        let mut start = 0;
        if let Some(cursor) = cursor {
            let known: Option<bool> = self
                .db()
                .query_row(
                    "SELECT start < ?2 AND ?2 <= COALESCE(
                         (SELECT MIN(start) FROM epochs WHERE start > this.start), (SELECT seq FROM counter))
                     FROM epochs AS this WHERE id = ?1",
                    params![cursor.epoch, cursor.seq],
                    |row| row.get(0),
                )
                .optional()?;
            if known == Some(true) {
                start = cursor.seq;
            }
        }
        let mut records = self.changes(start, PAGE_RECORDS + 1)?;
        let mut bytes = 0;
        let fitting = records
            .iter()
            .take(PAGE_RECORDS)
            .take_while(|record| {
                bytes += record.data.to_string().len();
                bytes <= MAX_RECORD_BYTES
            })
            .count();
        let fitting = fitting.max(1);
        let more = records.len() > fitting;
        records.truncate(fitting);
        let cursor = match records.last() {
            Some(last) => Some(Cursor {
                epoch: self.db().query_row(
                    "SELECT id FROM epochs WHERE start < ?1 ORDER BY start DESC LIMIT 1",
                    [last.seq],
                    |row| row.get(0),
                )?,
                seq: last.seq,
            }),
            None => cursor.filter(|_| start > 0).cloned(),
        };
        Ok(Page { records, cursor, more })
    }

    /// Gives new clocks to records from a time when the clock of this device was ahead. Other devices refuse them.
    /// Call this only when the clock is known to be correct. A clock that is behind would damage good records.
    pub fn repair_clocks(&self) -> Result<()> {
        let mut db = self.db();
        let transaction = db.transaction()?;
        let limit = format_clock(now_ms() + MAX_CLOCK_LEAD_MS + 1, 0, "");
        let ahead = transaction
            .prepare("SELECT * FROM records WHERE clock >= ?1 ORDER BY clock")?
            .query_map([&limit], record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if ahead.is_empty() {
            return Ok(());
        }
        let last: Option<String> =
            transaction.query_row("SELECT MAX(clock) FROM records WHERE clock < ?1", [&limit], |row| {
                row.get(0)
            })?;
        let last_ms = last.as_deref().and_then(parse_clock).map_or(0, |(ms, _)| ms);
        let start = now_ms().max(last_ms + 1);
        for (index, mut item) in ahead.into_iter().enumerate() {
            let index = index as u64;
            item.clock = format_clock(start + index / 1_000_000, (index % 1_000_000) as u32, &self.device);
            write(&transaction, &item)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Merges records from another device. Returns the records that changed local data.
    pub fn merge(&self, incoming: Vec<Record>) -> Result<Vec<Record>> {
        let mut db = self.db();
        let transaction = db.transaction()?;
        let latest = now_ms() + MAX_CLOCK_LEAD_MS;
        let mut changed = Vec::new();
        for item in incoming {
            let Some((ms, _)) = parse_clock(&item.clock) else {
                return Err(Error::new("badRecord", "a record has a wrong clock"));
            };
            if !fits(&item.kind, &item.id, &item.data) {
                return Err(Error::new("badRecord", "a record is too large"));
            }
            if ms > latest {
                return Err(Error::new("clockAhead", "the clock of the other device is ahead"));
            }
            let current: Option<(String, bool)> = transaction
                .query_row(
                    "SELECT clock, deleted FROM records WHERE kind = ?1 AND id = ?2",
                    [&item.kind, &item.id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let is_newer = current.as_ref().is_none_or(|(clock, _)| *clock < item.clock);
            // One of the two records is a deletion, and the other one has the later clock.
            let is_late_write = current.is_some_and(|(_, deleted)| deleted != item.deleted) && item.deleted != is_newer;
            if is_late_write && FINAL_DELETIONS.contains(&item.kind.as_str()) {
                if is_newer {
                    write(&transaction, &item)?;
                }
                // The new clock is after both records, so the deletion also wins on a device with an older app.
                let deletion = Record {
                    clock: self.next_clock(&transaction)?,
                    deleted: true,
                    data: Value::Null,
                    ..item
                };
                write(&transaction, &deletion)?;
                changed.push(deletion);
            } else if is_newer {
                write(&transaction, &item)?;
                changed.push(item);
            }
        }
        transaction.commit()?;
        Ok(changed)
    }

    /// Reads a value that stays on this device.
    pub fn local<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let found: Option<String> = self
            .db()
            .query_row("SELECT value FROM local WHERE key = ?1", [key], |row| row.get(0))
            .optional()?;
        found
            .map(|text| serde_json::from_str(&text).map_err(Error::from))
            .transpose()
    }

    #[cfg(test)]
    pub fn put_with_clock(&self, kind: &str, id: &str, data: &Value, clock: &str) -> Result<()> {
        let record = Record {
            kind: kind.into(),
            id: id.into(),
            clock: clock.into(),
            deleted: false,
            data: data.clone(),
            seq: 0,
        };
        Ok(write(&self.db(), &record)?)
    }

    pub fn delete_local(&self, key: &str) -> Result<()> {
        self.db().execute("DELETE FROM local WHERE key = ?1", [key])?;
        Ok(())
    }

    pub fn set_local(&self, key: &str, value: &impl Serialize) -> Result<()> {
        self.db().execute(
            "INSERT INTO local (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
            params![key, serde_json::to_string(value)?],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stores() -> (tempfile::TempDir, Store, Store) {
        let dir = tempfile::tempdir().unwrap();
        let a = Store::open(&dir.path().join("a.db"), "aaa").unwrap();
        let b = Store::open(&dir.path().join("b.db"), "bbb").unwrap();
        (dir, a, b)
    }

    fn pull(from: &Store, to: &Store) -> Vec<Record> {
        to.merge(from.changes(0, 100).unwrap()).unwrap()
    }

    #[test]
    fn puts_lists_and_deletes() {
        let (_dir, a, _) = stores();
        a.put("book", "1", &json!({"title": "呐喊"})).unwrap();
        assert_eq!(a.get::<Value>("book", "1").unwrap(), Some(json!({"title": "呐喊"})));
        a.delete("book", "1").unwrap();
        assert_eq!(a.get::<Value>("book", "1").unwrap(), None);
        assert!(a.list::<Value>("book").unwrap().is_empty());
        assert!(a.changes(0, 100).unwrap()[0].deleted);
    }

    #[test]
    fn devices_agree_after_edits_on_both() {
        let (_dir, a, b) = stores();
        a.put("note", "1", &json!("a")).unwrap();
        b.put("note", "1", &json!("b")).unwrap();
        a.put("note", "2", &json!("only a")).unwrap();
        pull(&a, &b);
        pull(&b, &a);
        assert_eq!(a.list::<Value>("note").unwrap(), b.list::<Value>("note").unwrap());
        assert_eq!(a.list::<Value>("note").unwrap().len(), 2);
    }

    #[test]
    fn an_edit_after_a_merge_wins_even_when_the_local_time_is_behind() {
        let (_dir, a, b) = stores();
        let clock = format_clock(now_ms() + 60_000, 0, "aaa");
        a.merge(vec![Record {
            kind: "note".into(),
            id: "1".into(),
            clock,
            deleted: false,
            data: json!("old"),
            seq: 0,
        }])
        .unwrap();
        pull(&a, &b);
        b.put("note", "1", &json!("new")).unwrap();
        pull(&b, &a);
        assert_eq!(a.get::<Value>("note", "1").unwrap(), Some(json!("new")));
    }

    #[test]
    fn a_repeated_merge_changes_nothing() {
        let (_dir, a, b) = stores();
        a.put("note", "1", &json!(1)).unwrap();
        assert_eq!(pull(&a, &b).len(), 1);
        assert!(pull(&a, &b).is_empty());
    }

    #[test]
    fn a_deleted_record_does_not_return() {
        let (_dir, a, b) = stores();
        a.put("note", "1", &json!(1)).unwrap();
        pull(&a, &b);
        b.delete("note", "1").unwrap();
        pull(&b, &a);
        pull(&a, &b);
        assert!(a.list::<Value>("note").unwrap().is_empty() && b.list::<Value>("note").unwrap().is_empty());
    }

    #[test]
    fn a_deleted_question_stays_deleted_after_a_later_write_on_another_device() {
        let (_dir, a, b) = stores();
        let write_after_delete = |kind: &str| {
            a.put(kind, "1", &json!("asked")).unwrap();
            pull(&a, &b);
            let start = now_ms();
            b.delete(kind, "1").unwrap();
            a.put_with_clock(kind, "1", &json!("answered"), &format_clock(start + 60_000, 0, "aaa"))
                .unwrap();
            // An older app keeps the record with the later clock.
            let old = a.changes(0, 100).unwrap().into_iter().find(|item| item.kind == kind);
            (pull(&a, &b), pull(&b, &a), old.unwrap())
        };
        let (on_b, _, old) = write_after_delete("qa");
        for store in [&a, &b] {
            assert_eq!(store.get::<Value>("qa", "1").unwrap(), None);
            assert!(store.is_known("qa", "1").unwrap());
        }
        // The deletion also wins on the older app, and the record from there does not start this again.
        assert!(on_b[0].deleted && on_b[0].clock > old.clock);
        assert!(b.merge(vec![old]).unwrap().is_empty());
        pull(&a, &b);
        pull(&b, &a);
        assert!(pull(&a, &b).is_empty() && pull(&b, &a).is_empty());

        // The later write still wins for the other kinds.
        write_after_delete("note");
        for store in [&a, &b] {
            assert_eq!(store.get::<Value>("note", "1").unwrap(), Some(json!("answered")));
        }
    }

    #[test]
    fn a_device_deletes_its_later_question_when_an_older_deletion_arrives() {
        let (_dir, a, b) = stores();
        a.put("qa", "1", &json!("asked")).unwrap();
        pull(&a, &b);
        b.delete("qa", "1").unwrap();
        a.put_with_clock(
            "qa",
            "1",
            &json!("answered"),
            &format_clock(now_ms() + 60_000, 0, "aaa"),
        )
        .unwrap();
        // Only this device gets records, so it must decide by itself.
        let changed = pull(&b, &a);
        assert!(changed.len() == 1 && changed[0].deleted);
        assert_eq!(a.get::<Value>("qa", "1").unwrap(), None);
    }

    #[test]
    fn a_default_record_loses_to_each_decision_of_the_user() {
        let (_dir, a, b) = stores();
        assert!(a.put_default("book", "1", &json!("default")).unwrap());
        assert!(!a.put_default("book", "1", &json!("again")).unwrap());
        a.delete("book", "1").unwrap();
        assert!(!a.put_default("book", "1", &json!("again")).unwrap());

        assert!(b.put_default("book", "1", &json!("default")).unwrap());
        pull(&b, &a);
        assert_eq!(a.get::<Value>("book", "1").unwrap(), None);
        pull(&a, &b);
        assert_eq!(b.get::<Value>("book", "1").unwrap(), None);
    }

    #[test]
    fn changes_continue_after_a_position() {
        let (_dir, a, _) = stores();
        for id in ["1", "2", "3"] {
            a.put("note", id, &json!(id)).unwrap();
        }
        let first = a.changes(0, 2).unwrap();
        let rest = a.changes(first[1].seq, 2).unwrap();
        assert_eq!((first.len(), rest.len(), rest[0].id.as_str()), (2, 1, "3"));
    }

    #[test]
    fn rejects_wrong_clocks_without_a_partial_merge() {
        let (_dir, a, _) = stores();
        let good = Record {
            kind: "n".into(),
            id: "1".into(),
            clock: format_clock(1, 0, "x"),
            deleted: false,
            data: json!(1),
            seq: 0,
        };
        let ahead = Record {
            id: "2".into(),
            clock: format_clock(now_ms() + 3_600_000, 0, "x"),
            ..good.clone()
        };
        assert_eq!(a.merge(vec![good, ahead]).unwrap_err().code, "clockAhead");
        assert!(a.changes(0, 10).unwrap().is_empty());
    }

    /// Reads all pages like a peer. Returns the records and the last cursor.
    fn read(store: &Store, mut cursor: Option<Cursor>) -> (Vec<Record>, Option<Cursor>) {
        let mut all = Vec::new();
        loop {
            let page = store.page(cursor.as_ref()).unwrap();
            all.extend(page.records);
            cursor = page.cursor;
            if !page.more {
                return (all, cursor);
            }
        }
    }

    #[test]
    fn a_cursor_stays_good_after_the_database_opens_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.db");
        let mut cursor = None;
        for round in 0..4 {
            let store = Store::open(&path, "aaa").unwrap();
            // Without a write there is nothing new.
            let (records, same) = read(&store, cursor.clone());
            assert!(records.is_empty() && same == cursor);
            store.put("note", "same", &json!(round)).unwrap();
            let (records, next) = read(&store, cursor);
            assert_eq!(records.len(), 1);
            cursor = next;
        }
    }

    #[test]
    fn a_restored_database_sends_everything_again() {
        let dir = tempfile::tempdir().unwrap();
        let (path, backup) = (dir.path().join("a.db"), dir.path().join("backup.db"));
        let store = Store::open(&path, "aaa").unwrap();
        store.put("note", "1", &json!(1)).unwrap();
        store
            .db()
            .execute("VACUUM INTO ?1", [backup.to_str().unwrap()])
            .unwrap();
        store.put("note", "2", &json!(2)).unwrap();
        let (_, cursor) = read(&store, None);
        assert_eq!(cursor.as_ref().unwrap().seq, 2);

        // The backup has the same epoch, and it writes the same number for another record.
        let restored = Store::open(&backup, "aaa").unwrap();
        assert_eq!(read(&restored, cursor.clone()).0.len(), 1);
        restored.put("note", "3", &json!(3)).unwrap();
        restored.put("note", "4", &json!(4)).unwrap();
        let (records, cursor) = read(&restored, cursor);
        assert_eq!(records.len(), 3);
        assert!(read(&restored, cursor).0.is_empty());
    }

    #[test]
    fn a_new_database_ignores_an_old_cursor() {
        let (_dir, a, b) = stores();
        a.put("note", "1", &json!(1)).unwrap();
        a.put("note", "2", &json!(2)).unwrap();
        let (_, cursor) = read(&a, None);
        assert_eq!(read(&b, cursor.clone()), (vec![], None));
        b.put("note", "3", &json!(3)).unwrap();
        assert_eq!(read(&b, cursor).0.len(), 1);
    }

    #[test]
    fn pages_have_a_limited_size() {
        let (_dir, a, b) = stores();
        for id in 0..1200 {
            a.put("note", &id.to_string(), &json!(id)).unwrap();
        }
        assert_eq!(read(&a, None).0.len(), 1200);
        for id in 0..3 {
            b.put("note", &id.to_string(), &json!("a".repeat(700_000))).unwrap();
        }
        let page = b.page(None).unwrap();
        assert!(page.more && page.records.len() == 1);
        assert_eq!(read(&b, None).0.len(), 3);
    }

    #[test]
    fn refuses_a_record_that_other_devices_cannot_receive() {
        let (_dir, a, _) = stores();
        let big = json!("a".repeat(MAX_RECORD_BYTES));
        assert_eq!(a.put("note", "1", &big).unwrap_err().code, "tooLarge");
        assert!(a.changes(0, 1).unwrap().is_empty());
    }

    #[test]
    fn records_from_a_wrong_clock_can_sync_after_the_repair() {
        let (_dir, a, b) = stores();
        let note = |id: &str, clock: String| Record {
            kind: "note".into(),
            id: id.into(),
            clock,
            deleted: false,
            data: json!(id),
            seq: 0,
        };
        let year = 365 * 24 * 3_600_000;
        {
            let db = a.db();
            write(&db, &note("good", format_clock(now_ms(), 0, "aaa"))).unwrap();
            write(&db, &note("later", format_clock(now_ms() + 2 * year, 0, "aaa"))).unwrap();
            write(&db, &note("sooner", format_clock(now_ms() + year, 0, "aaa"))).unwrap();
        }
        a.put("note", "after", &json!("after")).unwrap();
        assert_eq!(b.merge(a.changes(0, 10).unwrap()).unwrap_err().code, "clockAhead");

        let good = a.changes(0, 1).unwrap()[0].clone();
        a.repair_clocks().unwrap();
        let mut records = a.changes(0, 10).unwrap();
        assert_eq!(b.merge(records.clone()).unwrap().len(), 4);
        records.sort_by(|a, b| a.clock.cmp(&b.clock));
        let order: Vec<&str> = records.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(order, ["good", "sooner", "later", "after"]);
        assert_eq!(records[0].clock, good.clock);
    }

    #[test]
    fn the_counter_of_a_clock_does_not_overflow() {
        let (_dir, a, b) = stores();
        let ms = now_ms() + 60_000;
        let record = Record {
            kind: "note".into(),
            id: "1".into(),
            clock: format_clock(ms, 999_999, "x"),
            deleted: false,
            data: json!(1),
            seq: 0,
        };
        a.merge(vec![record]).unwrap();
        a.put("note", "1", &json!(2)).unwrap();
        assert_eq!(pull(&a, &b).len(), 1);
        assert_eq!(b.get::<Value>("note", "1").unwrap(), Some(json!(2)));
    }

    #[test]
    fn rejects_strange_clocks() {
        for clock in [
            "",
            "1-2-3",
            "+123456789012-000000-a",
            "0000000000001-+00001-a",
            "0000000000001-000001-",
        ] {
            assert_eq!(parse_clock(clock), None, "{clock}");
        }
    }

    #[test]
    fn a_closed_store_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.db");
        let store = Store::open(&path, "aaa").unwrap();
        store.put("note", "1", &json!(1)).unwrap();
        store.close();
        assert!(store.put("note", "2", &json!(2)).is_err() && store.list::<Value>("note").is_err());
        assert_eq!(
            Store::open(&path, "aaa").unwrap().list::<Value>("note").unwrap().len(),
            1
        );
    }
}
