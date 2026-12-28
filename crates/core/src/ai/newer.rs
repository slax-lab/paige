//! An old `claude` does not know the newest models, but it can use them. A public list has their names.

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::claude::{default_effort, version};
use super::models::Model;
use crate::{App, Result};

/// This list needs no account. The request has no data of the user.
const SERVER: &str = "https://openrouter.ai";
const LIMIT: Duration = Duration::from_secs(5);
const KEEP: Duration = Duration::from_secs(6 * 60 * 60);
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub struct Cache(Mutex<Option<(Instant, Vec<String>)>>);

/// The names of the public list. Without an answer there are none, and the next call asks again.
pub async fn names(app: &App, cache: &Cache) -> Vec<String> {
    let stand_ins = app.stand_ins();
    let server = match &stand_ins.public_models {
        Some(server) => server,
        // Tests with stand-in programs do not use the real network.
        None if stand_ins.programs.is_some() => return Vec::new(),
        None => SERVER,
    };
    let mut cache = cache.0.lock().await;
    if let Some((_, names)) = cache.as_ref().filter(|(at, _)| at.elapsed() < KEEP) {
        return names.clone();
    }
    match tokio::time::timeout(LIMIT, read(app, server)).await {
        Ok(Ok(names)) => {
            *cache = Some((Instant::now(), names.clone()));
            return names;
        }
        Ok(Err(error)) => app.log().failure("the public list of models", &error),
        Err(_) => app.log().info("the public list of models did not answer"),
    }
    Vec::new()
}

async fn read(app: &App, server: &str) -> Result<Vec<String>> {
    let request = app.http().get(format!("{server}/api/v1/models"));
    let mut response = request.send().await?.error_for_status()?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if body.len() + chunk.len() > MAX_BYTES {
            return Err(crate::Error::new("tooLarge", "the public list of models is too large"));
        }
        body.extend_from_slice(&chunk);
    }
    let list: Value = serde_json::from_slice(&body)?;
    let models = list["data"].as_array().map_or(&[][..], Vec::as_slice);
    Ok(models
        .iter()
        .filter_map(|model| model["id"].as_str())
        .map(Into::into)
        .collect())
}

/// Adds the newest version of each series if the program knows only older ones. A series that the program does not
/// have stays out, because the account can have no access to it.
pub fn add(mut own: Vec<Model>, public: &[String]) -> Vec<Model> {
    let mut newest: Vec<(&str, (u32, u32))> = public
        .iter()
        .filter_map(|id| version(id.strip_prefix("anthropic/claude-")?, '-'))
        .collect();
    newest.sort_by_key(|(_, version)| std::cmp::Reverse(*version));
    let mut seen = Vec::new();
    for (series, (major, minor)) in newest {
        if seen.contains(&series) {
            continue;
        }
        seen.push(series);
        let known = |model: &Model| {
            version(&model.name, ' ')
                .filter(|(name, _)| name.eq_ignore_ascii_case(series))
                .map(|(_, version)| version)
        };
        let Some(first) = own.iter().position(|model| known(model).is_some()) else {
            continue;
        };
        if own.iter().filter_map(known).any(|version| version >= (major, minor)) {
            continue;
        }
        let title = format!("{}{}", series[..1].to_uppercase(), &series[1..]);
        let (id, name) = if minor == 0 {
            (format!("claude-{series}-{major}"), format!("{title} {major}"))
        } else {
            (
                format!("claude-{series}-{major}-{minor}"),
                format!("{title} {major}.{minor}"),
            )
        };
        // The program does not know the levels of this version, so it gets the ones of the version before it.
        let levels = json!(own[first].efforts);
        let name = json!(name);
        if let Some(model) = Model::new(&json!(id), &name, false, &levels, default_effort(&name)) {
            own.insert(first, model);
        }
    }
    own
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(own: &[&str], public: &[&str]) -> Vec<String> {
        let own = own
            .iter()
            .filter_map(|name| Model::new(&json!("x"), &json!(name), false, &Value::Null, None))
            .collect();
        let public: Vec<String> = public.iter().map(|name| (*name).into()).collect();
        add(own, &public).into_iter().map(|model| model.name).collect()
    }

    #[test]
    fn only_a_newer_version_of_a_known_series_comes_in() {
        let public = [
            "anthropic/claude-opus-5.5",
            "anthropic/claude-opus-5.10",
            "anthropic/claude-opus-5.10:batch",
            "anthropic/claude-sonnet-6",
            "anthropic/claude-haiku-4.5",
            "anthropic/claude-mythos-5.2",
            "anthropic/claude-opus-9;x",
            "anthropic/claude--9",
            "anthropic/claude-é-9",
            "other/claude-opus-7",
        ];
        let own = ["Opus 5.5", "Opus 5", "Sonnet 5.5", "Haiku 5.5", "Other"];
        let expected = [
            "Opus 5.10",
            "Opus 5.5",
            "Opus 5",
            "Sonnet 6",
            "Sonnet 5.5",
            "Haiku 5.5",
            "Other",
        ];
        assert_eq!(names(&own, &public), expected);
        assert_eq!(names(&["Opus 5.10"], &public), ["Opus 5.10"]);
        assert_eq!(names(&own, &[]), own);
    }
}
