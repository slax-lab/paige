//! Runs the account server. docs/server.md describes the environment variables.

use std::path::PathBuf;

use paige_server::{CODE_PAUSE_MS, Kind, Mail, Options, Server, Upstream};

type Fail = Box<dyn std::error::Error>;

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn need(name: &str) -> Result<String, Fail> {
    var(name).ok_or_else(|| format!("{name} is not set").into())
}

fn upstream() -> Result<Option<Upstream>, Fail> {
    let Some(kind) = var("PAIGE_AI_TYPE") else {
        return Ok(None);
    };
    let kind = match kind.as_str() {
        "anthropic" => Kind::Anthropic,
        "openai" => Kind::OpenAi,
        _ => return Err("PAIGE_AI_TYPE must be anthropic or openai".into()),
    };
    let model = need("PAIGE_AI_MODEL")?;
    Ok(Some(Upstream {
        kind,
        url: need("PAIGE_AI_URL")?,
        key: need("PAIGE_AI_KEY")?,
        name: var("PAIGE_AI_NAME").unwrap_or_else(|| model.clone()),
        model,
    }))
}

#[tokio::main]
async fn main() -> Result<(), Fail> {
    let mail = match var("PAIGE_SMTP_URL") {
        Some(url) => Mail::smtp(&url, &need("PAIGE_MAIL_FROM")?).map_err(|error| error.to_string())?,
        None => {
            eprintln!("PAIGE_SMTP_URL is not set. The codes appear in this terminal. Use this only for tests.");
            Mail::Terminal
        }
    };
    let upstream = upstream()?;
    if upstream.is_none() {
        eprintln!("PAIGE_AI_TYPE is not set. There are no trial questions.");
    }
    // Tests sign in many devices with one address. A server that sends real mail ignores this.
    let pause = var("PAIGE_TEST_CODE_PAUSE_MS").filter(|_| matches!(mail, Mail::Terminal));
    let options = Options {
        mail,
        upstream,
        behind_proxy: var("PAIGE_BEHIND_PROXY").is_some_and(|value| value == "1"),
        code_pause_ms: pause.map(|text| text.parse()).transpose()?.unwrap_or(CODE_PAUSE_MS),
    };
    let database = PathBuf::from(var("PAIGE_DATABASE").unwrap_or_else(|| "paige-server.db".into()));
    let server = Server::open(&database, options)?;
    let address = var("PAIGE_LISTEN").unwrap_or_else(|| "127.0.0.1:8787".into());
    let listener = tokio::net::TcpListener::bind(&address).await?;
    println!("ready {}", listener.local_addr()?);
    server.serve(listener).await?;
    Ok(())
}
