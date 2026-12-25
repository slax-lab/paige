//! Accounts and devices. The database holds the email address, device names, public keys and token hashes only.

use std::path::Path;

use paige_wire::{AccountInfo, DeviceInfo, SignInRequest, TRIAL_QUESTIONS};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};

use crate::{Fault, hash, random_id};

const MAX_DEVICES: u32 = 20;
const MAX_NAME: usize = 60;
/// A device that asked for a deletion can learn the result in this time.
const DELETED_LIFE_MS: i64 = 365 * 24 * 60 * 60 * 1000;

pub struct Db(Connection);

/// The device behind a session token.
#[derive(Clone, Debug)]
pub struct Caller {
    pub account_id: String,
    pub device_id: String,
    pub email: String,
    pub computer: bool,
    pub approved: bool,
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA secure_delete = ON;
             CREATE TABLE IF NOT EXISTS accounts (
                 id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
                 trial_used INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1
             );
             CREATE TABLE IF NOT EXISTS devices (
                 id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
                 name TEXT NOT NULL, computer INTEGER NOT NULL, key TEXT NOT NULL UNIQUE,
                 approved INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
                 created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS devices_account ON devices (account_id);
             CREATE TABLE IF NOT EXISTS deleted (token_hash TEXT PRIMARY KEY, at INTEGER NOT NULL);",
        )?;
        Ok(Self(db))
    }

    /// The write lock starts at once, so two devices cannot both be the first one.
    fn write(&mut self) -> Result<Transaction<'_>, Fault> {
        Ok(self.0.transaction_with_behavior(TransactionBehavior::Immediate)?)
    }

    /// Adds a device. The caller has checked the code and the proof. Returns the account ID and the device ID.
    pub fn sign_in(&mut self, request: &SignInRequest, token: &str, now: i64) -> Result<Caller, Fault> {
        let name: String = request
            .name
            .chars()
            .filter(|c| !c.is_control())
            .take(MAX_NAME)
            .collect();
        let name = if name.trim().is_empty() { "?" } else { name.trim() };
        let transaction = self.write()?;
        transaction.execute(
            "INSERT INTO accounts (id, email) VALUES (?1, ?2) ON CONFLICT (email) DO NOTHING",
            [&random_id(), &request.email],
        )?;
        let account_id: String =
            transaction.query_row("SELECT id FROM accounts WHERE email = ?1", [&request.email], |row| {
                row.get(0)
            })?;

        let known: Option<(String, String, bool)> = transaction
            .query_row(
                "SELECT id, account_id, approved FROM devices WHERE key = ?1",
                [&request.key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let (device_id, approved) = match known {
            // The same device tries again because it did not get the first answer.
            Some((id, owner, approved)) if owner == account_id => {
                transaction.execute(
                    "UPDATE devices SET name = ?2, computer = ?3, token_hash = ?4, seen_at = ?5 WHERE id = ?1",
                    params![id, name, request.computer, hash(token), now],
                )?;
                (id, approved)
            }
            Some(_) => return Err(Fault::BAD_DEVICE),
            None => {
                let (count, computers): (u32, u32) = transaction.query_row(
                    "SELECT COUNT(*), COALESCE(SUM(approved AND computer), 0) FROM devices WHERE account_id = ?1",
                    [&account_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                if count >= MAX_DEVICES {
                    return Err(Fault::TOO_MANY_DEVICES);
                }
                let (id, approved) = (random_id(), computers == 0);
                transaction.execute(
                    "INSERT INTO devices (id, account_id, name, computer, key, approved, token_hash, created_at, seen_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                    params![id, account_id, name, request.computer, request.key, approved, hash(token), now],
                )?;
                (id, approved)
            }
        };
        bump(&transaction, &account_id)?;
        transaction.commit()?;
        Ok(Caller {
            account_id,
            device_id,
            email: request.email.clone(),
            computer: request.computer,
            approved,
        })
    }

    pub fn caller(&self, token: &str) -> Result<Caller, Fault> {
        find_caller(&self.0, token)
    }

    pub fn seen(&self, device_id: &str, now: i64) -> Result<(), Fault> {
        self.0
            .execute("UPDATE devices SET seen_at = ?2 WHERE id = ?1", params![device_id, now])?;
        Ok(())
    }

    pub fn info(&self, caller: &Caller, now: i64) -> Result<AccountInfo, Fault> {
        let (trial_used, version): (u32, i64) = self.0.query_row(
            "SELECT trial_used, version FROM accounts WHERE id = ?1",
            [&caller.account_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let mut query = self.0.prepare_cached(
            "SELECT id, name, computer, approved, key, seen_at FROM devices WHERE account_id = ?1
             ORDER BY created_at, id",
        )?;
        let devices = query
            .query_map([&caller.account_id], |row| {
                Ok(DeviceInfo {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    computer: row.get(2)?,
                    approved: row.get(3)?,
                    key: row.get(4)?,
                    seen_ago_ms: (now - row.get::<_, i64>(5)?).max(0) as u64,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let devices = if caller.approved {
            devices
        } else {
            devices
                .into_iter()
                .filter(|device| device.id == caller.device_id || (device.approved && device.computer))
                .map(|device| DeviceInfo {
                    key: String::new(),
                    ..device
                })
                .collect()
        };
        Ok(AccountInfo {
            account_id: caller.account_id.clone(),
            email: caller.email.clone(),
            device_id: caller.device_id.clone(),
            approved: caller.approved,
            trial_left: TRIAL_QUESTIONS.saturating_sub(trial_used),
            version: version as u64,
            now: now as u64,
            devices,
        })
    }

    /// Only an approved computer can approve.
    pub fn approve(&mut self, token: &str, device_id: &str) -> Result<Caller, Fault> {
        let transaction = self.write()?;
        // The same transaction reads the rights, so a removed computer cannot approve.
        let caller = find_caller(&transaction, token)?;
        if !caller.approved || !caller.computer {
            return Err(Fault::NOT_APPROVED);
        }
        let changed = transaction.execute(
            "UPDATE devices SET approved = 1 WHERE id = ?1 AND account_id = ?2",
            [device_id, &caller.account_id],
        )?;
        if changed == 0 {
            return Err(Fault::NOT_FOUND);
        }
        bump(&transaction, &caller.account_id)?;
        transaction.commit()?;
        Ok(caller)
    }

    /// An approved device can remove every device. A pending device can remove only itself, which is a sign-out.
    pub fn remove(&mut self, token: &str, device_id: Option<&str>) -> Result<Caller, Fault> {
        let transaction = self.write()?;
        let caller = find_caller(&transaction, token)?;
        let device_id = device_id.unwrap_or(&caller.device_id);
        if !caller.approved && device_id != caller.device_id {
            return Err(Fault::NOT_APPROVED);
        }
        let changed = transaction.execute(
            "DELETE FROM devices WHERE id = ?1 AND account_id = ?2",
            [device_id, &caller.account_id],
        )?;
        if changed == 0 {
            return Err(Fault::NOT_FOUND);
        }
        bump(&transaction, &caller.account_id)?;
        transaction.commit()?;
        Ok(caller)
    }

    /// Keeps the hash of the token, so the device that asked for the deletion learns the result even when the answer
    /// gets lost. The hash belongs to no address and no account.
    pub fn delete_account(&mut self, token: &str, now: i64) -> Result<(), Fault> {
        let transaction = self.write()?;
        let caller = find_caller(&transaction, token)?;
        transaction.execute("DELETE FROM accounts WHERE id = ?1", [&caller.account_id])?;
        transaction.execute("DELETE FROM deleted WHERE at < ?1", [now - DELETED_LIFE_MS])?;
        transaction.execute(
            "INSERT INTO deleted (token_hash, at) VALUES (?1, ?2)",
            params![hash(token), now],
        )?;
        transaction.commit()?;
        // Without this, the write-ahead log keeps the old rows for some time.
        self.0.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

    /// Takes one question from the quota. Returns the caller and the number of questions left.
    pub fn take_question(&mut self, token: &str) -> Result<(Caller, u32), Fault> {
        let transaction = self.write()?;
        let caller = find_caller(&transaction, token)?;
        if !caller.approved {
            return Err(Fault::NOT_APPROVED);
        }
        let used: Option<u32> = transaction
            .query_row(
                "UPDATE accounts SET trial_used = trial_used + 1, version = version + 1
                 WHERE id = ?1 AND trial_used < ?2 RETURNING trial_used",
                params![caller.account_id, TRIAL_QUESTIONS],
                |row| row.get(0),
            )
            .optional()?;
        let used = used.ok_or(Fault::NO_TRIAL)?;
        transaction.commit()?;
        Ok((caller, TRIAL_QUESTIONS - used))
    }

    /// Gives a question back. Returns the number of questions left.
    pub fn return_question(&mut self, account_id: &str) -> Result<u32, Fault> {
        let used: Option<u32> = self
            .0
            .query_row(
                "UPDATE accounts SET trial_used = MAX(trial_used - 1, 0), version = version + 1
                 WHERE id = ?1 RETURNING trial_used",
                [account_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(TRIAL_QUESTIONS - used.unwrap_or(TRIAL_QUESTIONS))
    }
}

fn find_caller(db: &Connection, token: &str) -> Result<Caller, Fault> {
    let caller = db
        .query_row(
            "SELECT devices.id, account_id, email, computer, approved FROM devices
             JOIN accounts ON accounts.id = account_id WHERE token_hash = ?1",
            [hash(token)],
            |row| {
                Ok(Caller {
                    device_id: row.get(0)?,
                    account_id: row.get(1)?,
                    email: row.get(2)?,
                    computer: row.get(3)?,
                    approved: row.get(4)?,
                })
            },
        )
        .optional()?;
    if let Some(caller) = caller {
        return Ok(caller);
    }
    let query = "SELECT EXISTS (SELECT 1 FROM deleted WHERE token_hash = ?1)";
    let is_deleted: bool = db.query_row(query, [hash(token)], |row| row.get(0))?;
    Err(if is_deleted {
        Fault::ACCOUNT_DELETED
    } else {
        Fault::SIGNED_OUT
    })
}

fn bump(transaction: &Transaction, account_id: &str) -> rusqlite::Result<()> {
    transaction.execute("UPDATE accounts SET version = version + 1 WHERE id = ?1", [account_id])?;
    Ok(())
}
