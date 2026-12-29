//! One recording per device. The web view sends PCM in order and receives only text.
use super::protocol::{Protocol, failed, request};
use super::{Provider, Request, saved_key};
use crate::{App, Error, Result, library};
use base64::{Engine, prelude::BASE64_STANDARD};
use futures_util::{SinkExt, StreamExt};
use rustls_platform_verifier::BuilderVerifierExt;
use serde::Deserialize;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, sleep_until, timeout};
use tokio_rustls::rustls;
use tokio_websockets::{ClientBuilder, Connector, MaybeTlsStream, Message, WebSocketStream, upgrade};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Deserialize)]
pub(in crate::ai) struct Chunk {
    id: String,
    audio: String,
    last: bool,
}

struct Frame {
    bytes: Vec<u8>,
    last: bool,
}

enum Update {
    Preview(String),
    Finished(Result<String>),
}

struct Session {
    id: String,
    audio: mpsc::Sender<Frame>,
    updates: watch::Receiver<Update>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub(in crate::ai) struct Recorder(Mutex<Option<Session>>);

impl Recorder {
    fn session(&self) -> MutexGuard<'_, Option<Session>> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(in crate::ai) fn cancel(&self, id: Option<&str>) {
        let mut session = self.session();
        if id.is_none() || session.as_ref().is_some_and(|s| Some(s.id.as_str()) == id) {
            *session = None;
        }
    }

    fn begin(&self, protocol: Protocol, client: ClientBuilder<'static>) -> String {
        let id = protocol.id.clone();
        let (audio, input) = mpsc::channel(1);
        let (output, updates) = watch::channel(Update::Preview(String::new()));
        let task = tokio::spawn(async move {
            let run = stream(protocol, client, input, &output);
            let result = timeout(Duration::from_secs(145), run)
                .await
                .unwrap_or_else(|_| Err(failed()));
            output.send_replace(Update::Finished(result));
        });
        *self.session() = Some(Session {
            id: id.clone(),
            audio,
            updates,
            task,
        });
        id
    }

    pub(in crate::ai) async fn chunk(&self, chunk: Chunk) -> Result<String> {
        let (audio, mut updates) = {
            let guard = self.session();
            let session = guard.as_ref().filter(|s| s.id == chunk.id).ok_or_else(stopped)?;
            (session.audio.clone(), session.updates.clone())
        };
        // A frame contains at most 200 ms of 16 kHz mono PCM16.
        let bytes = (chunk.audio.len() <= 8536)
            .then(|| BASE64_STANDARD.decode(chunk.audio).ok())
            .flatten()
            .filter(|v| !v.is_empty() && v.len() <= 6400 && v.len() % 2 == 0)
            .ok_or_else(|| Error::new("badRequest", "invalid speech audio"))?;
        let sent = audio
            .send(Frame {
                bytes,
                last: chunk.last,
            })
            .await;
        if chunk.last || sent.is_err() {
            updates
                .wait_for(|state| matches!(state, Update::Finished(_)))
                .await
                .map_err(|_| stopped())?;
            self.cancel(Some(&chunk.id));
        }
        let current = updates.borrow();
        match &*current {
            Update::Finished(Err(error)) => Err(Error::new(error.code, &error.message)),
            Update::Finished(Ok(text)) | Update::Preview(text) => Ok(text.clone()),
        }
    }
}

fn stopped() -> Error {
    Error::new("cancelled", "the recording stopped")
}

pub(in crate::ai) async fn start(app: &App, Request { provider }: Request) -> Result<String> {
    let key = saved_key(app, provider).await?;
    let id = library::new_id()?;
    let client = request(provider, &key, &id)?;
    let protocol = Protocol {
        provider,
        id,
        stable: String::new(),
    };
    Ok(app.ai().voice.begin(protocol, client))
}

async fn connect(protocol: &mut Protocol, client: ClientBuilder<'static>) -> Result<Socket> {
    // Both TLS providers are in this app. Select one for this connection only.
    let config = rustls::ClientConfig::builder_with_provider(rustls::crypto::aws_lc_rs::default_provider().into())
        .with_safe_default_protocol_versions()
        .map_err(|_| failed())?
        .with_platform_verifier()
        .map_err(|_| failed())?
        .with_no_client_auth();
    let connector = Connector::Rustls(tokio_rustls::TlsConnector::from(std::sync::Arc::new(config)));
    let (mut socket, _) = client
        .connector(&connector)
        .connect()
        .await
        .map_err(|error| match error {
            tokio_websockets::Error::Upgrade(upgrade::Error::DidNotSwitchProtocols(401 | 403)) => {
                Error::new("badKey", "speech credentials rejected")
            }
            _ => failed(),
        })?;
    if let Some(first) = protocol.first() {
        socket.send(first).await.map_err(|_| failed())?;
    }
    if protocol.provider != Provider::Doubao {
        protocol.ready(&next(&mut socket).await?)?;
    }
    Ok(socket)
}

async fn next(socket: &mut Socket) -> Result<Message> {
    while let Some(Ok(message)) = socket.next().await {
        if message.is_close() {
            break;
        }
        if message.is_text() || message.is_binary() {
            return Ok(message);
        }
    }
    Err(failed())
}

async fn stream(
    mut protocol: Protocol,
    client: ClientBuilder<'static>,
    mut input: mpsc::Receiver<Frame>,
    output: &watch::Sender<Update>,
) -> Result<String> {
    let mut socket = timeout(Duration::from_secs(10), connect(&mut protocol, client))
        .await
        .map_err(|_| failed())??;
    let mut ending = false;
    let mut due = Instant::now();
    let mut expires = due + Duration::from_secs(6);
    loop {
        tokio::select! {
            _ = sleep_until(expires) => return Err(failed()),
            frame = async { sleep_until(due).await; input.recv().await }, if !ending => {
                let frame = frame.ok_or_else(stopped)?;
                // Pace the audio that arrived during the handshake.
                due = Instant::now() + Duration::from_micros(frame.bytes.len() as u64 * 1_000_000 / 32_000);
                ending = frame.last;
                expires = Instant::now() + Duration::from_secs(if ending { 15 } else { 6 });
                socket.send(protocol.audio(frame.bytes, ending)).await.map_err(|_| failed())?;
                if ending && let Some(end) = protocol.end() {
                    socket.send(end).await.map_err(|_| failed())?;
                }
            }
            message = next(&mut socket) => {
                let (text, done) = protocol.receive(&message?)?;
                if text.len() > 96_000 || (done && !ending) { return Err(failed()); }
                if done { return Ok(text); }
                output.send_replace(Update::Preview(text));
            }
        }
    }
}

#[cfg(test)]
mod tests;
