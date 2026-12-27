//! While the service runs, it alone uses the data. The other commands then go through this socket.
//! A request is one line `{ "name", "args" }`. The answer is one line `{ "ok" }` or `{ "code", "message" }`.
//! The data directory is private, so only this user can open the socket.

use std::path::{Path, PathBuf};

use paige_core::{App, Error};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::commands::Owner;

const MAX_LINE: u64 = 1024 * 1024;

fn path(data: &Path) -> PathBuf {
    data.join("host.sock")
}

/// The caller holds the lock of the data, so a file that is there belongs to a process that ended.
pub fn listen(app: &App) -> Result<(), Error> {
    let path = path(&app.config().data);
    match std::fs::remove_file(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    let listener = UnixListener::bind(path)?;
    let app = app.clone();
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let app = app.clone();
                    tokio::spawn(async move { answer(&app, stream).await });
                }
                // For example too many open files. A loop without a pause would use the whole processor.
                Err(_) => tokio::time::sleep(std::time::Duration::from_secs(1)).await,
            }
        }
    });
    Ok(())
}

async fn answer(app: &App, mut stream: UnixStream) -> std::io::Result<()> {
    let (read, mut write) = stream.split();
    let mut line = String::new();
    BufReader::new(read.take(MAX_LINE)).read_line(&mut line).await?;
    let reply = match serde_json::from_str::<Value>(&line) {
        Ok(mut request) => {
            let args = request["args"].take();
            match app.call(request["name"].as_str().unwrap_or_default(), args).await {
                Ok(value) => json!({ "ok": value }),
                Err(error) => json!(error),
            }
        }
        Err(_) => json!({ "code": "badRequest", "message": "the request is not JSON" }),
    };
    write.write_all(format!("{reply}\n").as_bytes()).await
}

/// The way to the core: the running service, or the data itself.
pub enum Core {
    Service(PathBuf),
    Here(Owner),
}

impl Core {
    /// Returns `None` if no service answers.
    pub async fn service(data: &Path) -> Option<Self> {
        let path = path(data);
        UnixStream::connect(&path).await.ok().map(|_| Self::Service(path))
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, Error> {
        let path = match self {
            Self::Here(owner) => return owner.app.call(name, args).await,
            Self::Service(path) => path,
        };
        let mut stream = UnixStream::connect(path).await?;
        let request = json!({ "name": name, "args": args });
        stream.write_all(format!("{request}\n").as_bytes()).await?;
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).await?;
        if line.is_empty() {
            return Err(Error::new("stopped", "the service stopped before its answer"));
        }
        let mut reply: Value = serde_json::from_str(&line)?;
        match reply["code"].as_str() {
            // `remote` makes a fixed text from the code. The message stays in the log of the service.
            Some(code) => Err(Error::remote(code)),
            None => Ok(reply["ok"].take()),
        }
    }

    pub async fn close(self) {
        if let Self::Here(owner) = self {
            close(&owner.app).await;
        }
    }
}

/// Tells the other devices that this computer is gone.
pub async fn close(app: &App) {
    let _ = tokio::time::timeout(std::time::Duration::from_secs(4), app.close()).await;
}
