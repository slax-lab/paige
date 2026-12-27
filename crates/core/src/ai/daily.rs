//! The message that Paige writes each day without a question.
//!
//! It is a `qa` record without a book and without a question. Its ID has the date, so all devices share one message for
//! a day. A computer with an AI source puts it into the queue of the questions. The queue decides which computer writes.

use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::questions::{self, Question, Status};
use super::{has_source, prompt};
use crate::store::now_ms;
use crate::{App, Error, Result};

const PREFIX: &str = "daily";
const SETTING: &str = "setting";
/// The `setting` record with the choice of the user. Without it, the message is on.
const CHOICE: &str = "daily";
/// The `setting` record with the last message that the user saw on any device.
const SEEN: &str = "dailySeen";
/// The time in which a message from another computer can arrive by sync.
const WAIT: Duration = Duration::from_secs(10);
/// The shortest time between two attempts after an error.
const RETRY_MS: u64 = 25 * 60 * 1000;

#[derive(Serialize, Deserialize)]
struct Choice {
    on: bool,
}

#[derive(Serialize, Deserialize)]
struct Seen {
    id: String,
}

/// The value of the command `ai.daily`.
#[derive(Serialize)]
pub struct Daily {
    on: bool,
    /// The messages after the last one that the user saw.
    unread: usize,
}

pub fn is_daily(id: &str) -> bool {
    id.strip_prefix(PREFIX).is_some_and(|rest| rest.starts_with('/'))
}

fn is_on(app: &App) -> Result<bool> {
    let choice: Option<Choice> = app.store()?.get(SETTING, CHOICE)?;
    Ok(choice.is_none_or(|choice| choice.on))
}

pub fn state(app: &App) -> Result<Daily> {
    let store = app.store()?;
    let seen: Option<Seen> = store.get(SETTING, SEEN)?;
    let messages = store.list_under::<Question>(questions::KIND, PREFIX)?;
    let is_new = |id: &String| seen.as_ref().is_none_or(|seen| *id > seen.id);
    let new = messages
        .iter()
        .filter(|(id, message)| message.status == Status::Done && is_new(id));
    Ok(Daily {
        on: is_on(app)?,
        unread: new.count(),
    })
}

pub fn set(app: &App, on: bool) -> Result<()> {
    app.put(SETTING, CHOICE, &Choice { on })
}

pub fn see(app: &App, id: String) -> Result<()> {
    if !is_daily(&id) {
        return Err(Error::new("badRequest", "this is not a daily message"));
    }
    app.put(SETTING, SEEN, &Seen { id })
}

fn check_date(date: &str) -> Result<()> {
    let good = date.len() == 10
        && date.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    good.then_some(())
        .ok_or_else(|| Error::new("badRequest", "the date is not correct"))
}

/// What to do for one day.
#[derive(PartialEq)]
enum Next {
    Write,
    /// The day has its message, also when the user stopped or deleted it.
    Ready,
    /// The message is off, there is no source, or the last error is new.
    Later,
}

fn next(app: &App, id: &str) -> Result<Next> {
    if !is_on(app)? || !has_source(app) {
        return Ok(Next::Later);
    }
    let store = app.store()?;
    Ok(match store.get::<Question>(questions::KIND, id)? {
        Some(message) if message.status != Status::Failed => Next::Ready,
        Some(message) if message.created_at.saturating_add(RETRY_MS) > now_ms() => Next::Later,
        Some(_) => Next::Write,
        None if store.is_known(questions::KIND, id)? => Next::Ready,
        None => Next::Write,
    })
}

/// Starts the message of a day on a computer. `date` is the local date of the user, such as `2026-01-31`.
/// Returns `true` when the day needs no more calls.
pub async fn start(app: &App, date: &str, language: &str) -> Result<bool> {
    check_date(date)?;
    let id = format!("{PREFIX}/{date}");
    if next(app, &id)? == Next::Write {
        tokio::time::sleep(app.stand_ins().daily_wait.unwrap_or(WAIT)).await;
    }
    match next(app, &id)? {
        Next::Ready => return Ok(true),
        Next::Later => return Ok(false),
        Next::Write => {}
    }
    let prompt = prompt::daily(app, date, language).await?;
    questions::queue(app, id, prompt)?;
    Ok(true)
}
