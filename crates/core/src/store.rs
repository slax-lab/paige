//! The database of one account. Synced data is a set of records, and the newest clock wins.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{Error, Result};

/// A remote clock that is further ahead than this is wrong. It would win over all later edits.
const MAX_CLOCK_LEAD_MS: u64 = 10 * 60 * 1000;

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
    if ms.len() != 13 || counter.len() != 6 || device.is_empty() {
        return None;
    }
    Some((ms.parse().ok()?, counter.parse().ok()?))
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
             CREATE TABLE IF NOT EXISTS local (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;",
        )?;
        Ok(Self {
            db: Mutex::new(db),
            device: device.into(),
        })
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_clock(&self, db: &Connection) -> Result<String> {
        let last: Option<String> = db.query_row("SELECT MAX(clock) FROM records", [], |row| row.get(0))?;
        let (last_ms, last_counter) = last.as_deref().and_then(parse_clock).unwrap_or_default();
        let now = now_ms();
        Ok(if now > last_ms {
            format_clock(now, 0, &self.device)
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

    fn save(&self, kind: &str, id: &str, data: Value, deleted: bool) -> Result<()> {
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

    /// Returns records, deleted ones included, that this device wrote after `seq`.
    pub fn changes(&self, seq: i64, limit: usize) -> Result<Vec<Record>> {
        let db = self.db();
        let mut query = db.prepare_cached("SELECT * FROM records WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
        let records = query
            .query_map(params![seq, limit as i64], record)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(records)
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
            if ms > latest {
                return Err(Error::new("clockAhead", "the clock of the other device is ahead"));
            }
            let current: Option<String> = transaction
                .query_row(
                    "SELECT clock FROM records WHERE kind = ?1 AND id = ?2",
                    [&item.kind, &item.id],
                    |row| row.get(0),
                )
                .optional()?;
            if current.is_none_or(|clock| clock < item.clock) {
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
}
