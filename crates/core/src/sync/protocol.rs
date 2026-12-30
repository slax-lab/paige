//! The messages between two devices of the user. Each request has its own stream.
//! A message is a length of 4 bytes and then JSON. The content of a book follows its message as plain bytes.

use std::time::Duration;

use iroh::endpoint::{Connection, ConnectionStats, RecvStream, SendStream};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::Instant;

use crate::ai::{AiSource, Offer, Prompt};
use crate::store::{Cursor, Page};
use crate::{Error, Result};

pub const ALPN: &[u8] = b"paige/1";
/// The version of the messages. A device refuses another version, so it cannot misread a message.
pub const VERSION: u32 = 1;
/// A page has up to 1 MB of record data. The rest is for the other fields and for JSON.
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// A device that is awake sends something in this time. The limit is for silence, because a slow network is not an error.
pub const REPLY_LIMIT: Duration = Duration::from_secs(10);
/// On a slow network, the content of a book can hold up a reply for this time.
const BUSY_LIMIT: Duration = Duration::from_secs(60);
/// A connection without a download moves much less than this during one limit.
const BUSY_BYTES: u64 = 16 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
    /// Asks for all records after the cursor. The answer is one or more `Records`.
    Records {
        after: Option<Cursor>,
    },
    /// Says that this device has new records. The answer is `Done` after the other device has read them.
    Changed,
    /// Asks for the content of a book from `offset`.
    Book {
        file: String,
        offset: u64,
    },
    /// Asks for the cover in a book. An older app answers with the code `badMessage`.
    Cover {
        file: String,
    },
    /// Asks if this computer can answer questions now.
    Status,
    Ask {
        prompt: Prompt,
    },
    /// Asks which models this computer offers. An older app answers with the code `badMessage`.
    Offer,
    /// Changes the AI source of this computer. The answer is `Done`.
    Select {
        source: AiSource,
    },
    /// Asks for a shared API key. An older app answers with the code `badMessage`.
    Key {
        id: String,
        stamp: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Reply {
    Records {
        page: Page,
    },
    /// The bytes from the offset to `size` follow.
    Book {
        size: u64,
    },
    /// The image in Base64.
    Cover {
        data: String,
    },
    Status {
        answers: bool,
        /// The clock of the other device in milliseconds.
        #[serde(default)]
        time: Option<u64>,
        /// `true` if this computer supports `Request::Offer` and `Request::Select`.
        #[serde(default)]
        offers: bool,
    },
    Offer {
        offer: Offer,
    },
    /// Without `key`, the device does not have it.
    Key {
        key: Option<String>,
    },
    Text {
        text: String,
    },
    /// `name` is the service that answered a question.
    Done {
        name: String,
    },
    Failed {
        code: String,
    },
}

#[derive(Serialize, Deserialize)]
struct Envelope<T> {
    version: u32,
    body: T,
}

/// The connection broke, or the other device is not reachable.
pub fn gone<E>(_: E) -> Error {
    Error::new("deviceOffline", "the other device is not reachable")
}

pub async fn write(stream: &mut SendStream, body: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(&Envelope { version: VERSION, body })?;
    if bytes.len() > MAX_MESSAGE {
        return Err(Error::new("tooLarge", "the message is too large"));
    }
    stream
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .await
        .map_err(gone)?;
    stream.write_all(&bytes).await.map_err(gone)
}

pub async fn quiet<T>(limit: Duration, step: impl Future<Output = T>) -> Result<T> {
    tokio::time::timeout(limit, step).await.map_err(gone)
}

/// Reads the next message. It can start after a long time, for example when a model thinks.
pub async fn read<T: DeserializeOwned>(stream: &mut RecvStream) -> Result<T> {
    let mut length = [0; 4];
    stream.read_exact(&mut length).await.map_err(gone)?;
    body(stream, length).await
}

async fn body<T: DeserializeOwned>(stream: &mut RecvStream, length: [u8; 4]) -> Result<T> {
    let wrong = || Error::new("badMessage", "the other device sent a wrong message");
    let length = u32::from_be_bytes(length) as usize;
    if length > MAX_MESSAGE {
        return Err(wrong());
    }
    // The buffer grows with the received data, so a wrong length does not reserve memory.
    let mut bytes = Vec::new();
    while bytes.len() < length {
        let chunk = quiet(REPLY_LIMIT, stream.read_chunk(length - bytes.len())).await?;
        bytes.extend_from_slice(&chunk.map_err(gone)?.ok_or_else(|| gone(()))?);
    }
    // Read the version first, because another version can have another body.
    let envelope: Envelope<Value> = serde_json::from_slice(&bytes).map_err(|_| wrong())?;
    if envelope.version != VERSION {
        return Err(Error::new(
            "deviceVersion",
            "the other device has another version of the app",
        ));
    }
    serde_json::from_value(envelope.body).map_err(|_| wrong())
}

/// Reads the next reply. An error of the other device becomes an error here.
pub async fn read_reply(stream: &mut RecvStream) -> Result<Reply> {
    match read(stream).await? {
        Reply::Failed { code } => Err(Error::remote(&code)),
        reply => Ok(reply),
    }
}

pub fn unexpected() -> Error {
    Error::new("badMessage", "the other device sent another message")
}

/// Sends a request. The replies come from the returned stream.
pub async fn send(connection: &Connection, request: &Request) -> Result<RecvStream> {
    let (mut send, receive) = connection.open_bi().await.map_err(gone)?;
    write(&mut send, request).await?;
    send.finish().map_err(gone)?;
    Ok(receive)
}

/// True if data moved between the two moments and the other device was there. A device that is away confirms nothing.
fn is_busy(before: &ConnectionStats, after: &ConnectionStats) -> bool {
    let received = after.udp_rx.bytes.saturating_sub(before.udp_rx.bytes);
    let sent = after.udp_tx.bytes.saturating_sub(before.udp_tx.bytes);
    received > 0 && received + sent >= BUSY_BYTES
}

/// Sends a request and waits for a sign of life. A silent connection closes, so the next try makes a new one.
/// A download is a sign of life too: a close would stop it.
pub async fn ask(connection: &Connection, request: &Request, limit: Duration) -> Result<(Reply, RecvStream)> {
    let begin = async {
        let mut receive = send(connection, request).await?;
        // The first bytes only show that the device is awake. The rest can take longer.
        let mut first = [0; 4];
        receive.read_exact(&mut first).await.map_err(gone)?;
        Ok::<_, Error>((receive, first))
    };
    tokio::pin!(begin);
    let end = Instant::now() + BUSY_LIMIT;
    let result = loop {
        let before = connection.stats();
        let result = tokio::time::timeout(limit, &mut begin).await;
        if result.is_ok() || Instant::now() >= end || !is_busy(&before, &connection.stats()) {
            break result;
        }
    };
    match result {
        Ok(result) => {
            let (mut receive, first) = result?;
            let reply = match body(&mut receive, first).await? {
                Reply::Failed { code } => return Err(Error::remote(&code)),
                reply => reply,
            };
            Ok((reply, receive))
        }
        Err(silent) => {
            connection.close(0u32.into(), b"silent");
            Err(gone(silent))
        }
    }
}
