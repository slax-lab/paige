//! Carries the packets of iroh through a relay of Syncthing, for the time when the other ways fail.
//!
//! A relay connects two TCP streams and copies the bytes. It learns the names of both sides from their certificates. The
//! packets are encrypted between the devices before they come here, so the relay cannot read them.
//! See https://docs.syncthing.net/specs/relay-v1.html
//!
//! A computer waits at one relay. The address that it gives to the other devices has the relay and its name there.

#[cfg(test)]
pub(crate) mod tests;

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use iroh::SecretKey;
use iroh::endpoint::transports::{
    Addr, CustomEndpoint, CustomSender, CustomTransport, PathSelection, PathSelectionContext, PathSelector, RecvInfo,
    Transmit,
};
use iroh_base::CustomAddr;
use n0_watcher::Watchable;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

/// "PAIG". It keeps our addresses apart from those of other transports.
const TRANSPORT: u64 = 0x5041_4947;
const MAGIC: u32 = 0x9E79_BC40;
const ALPN: &[u8] = b"bep-relay";
const MAX_MESSAGE: u32 = 1024;
/// The packets that wait for the stream. QUIC slows down when packets get lost, so a longer queue only adds delay.
const QUEUE: usize = 128;
const STEP_LIMIT: Duration = Duration::from_secs(8);
/// The relay sends a ping each minute.
const SILENCE: Duration = Duration::from_secs(150);
/// After a failure, the packets to this address get lost for this time. So a retry of iroh does not become a new
/// connection to the relay each time.
const PAUSE: Duration = Duration::from_secs(3);
/// `strelaysrv` can refuse one side when both sides join at the same moment. The other side then waits for nobody, so a
/// session without a first packet in this time gets replaced.
const FIRST_PACKET: Duration = Duration::from_secs(3);
const HEAD_START: Duration = Duration::from_millis(200);
const TRIES: usize = 3;
const MAX_RETRY: Duration = Duration::from_secs(60);
/// Everybody who knows our name at the relay can ask for a session.
const MAX_SESSIONS: usize = 32;

/// The SHA-256 of a certificate. Syncthing calls it a device ID.
type Name = [u8; 32];

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn bad(text: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, text)
}

// ---- Addresses ----

/// A relay as its server prints it: `relay://host:port/?id=...`. A private relay also has `token=...`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Relay {
    host: String,
    port: u16,
    name: Name,
    token: String,
}

impl Relay {
    pub fn parse(text: &str) -> Option<Self> {
        let rest = text.trim().strip_prefix("relay://")?;
        let (place, query) = rest.split_once('?')?;
        let place = place.trim_end_matches('/');
        let (host, port) = place.rsplit_once(':')?;
        let host = host.trim_start_matches('[').trim_end_matches(']');
        let is_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':');
        if host.is_empty() || host.len() > 253 || !host.chars().all(is_name) {
            return None;
        }
        let value = |key: &str| {
            query
                .split('&')
                .find_map(|pair| pair.split_once('=').filter(|(name, _)| *name == key))
                .map(|(_, value)| value)
        };
        let token = percent_encoding::percent_decode_str(value("token").unwrap_or_default());
        let token = token.decode_utf8().ok()?.into_owned();
        Some(Self {
            host: host.into(),
            port: port.parse().ok().filter(|port| *port != 0)?,
            name: read_name(value("id")?)?,
            token: Some(token).filter(|token| token.len() <= 200)?,
        })
    }
}

/// The address of a device that waits at a relay. It is text, because it is a part of a record.
pub fn address(relay: &str, key: &SecretKey) -> Option<String> {
    Relay::parse(relay)?;
    let name = Identity::new(key).ok()?.name;
    let name: String = name.iter().map(|byte| format!("{byte:02x}")).collect();
    Some(format!("{name} {}", relay.trim()))
}

/// Reads the text of `address`.
pub fn to_custom(text: &str) -> Option<CustomAddr> {
    let (name, relay) = text.split_once(' ')?;
    Relay::parse(relay)?;
    if name.len() != 64 || !name.is_ascii() || text.len() > 1000 {
        return None;
    }
    let mut data = Vec::with_capacity(32 + relay.len());
    for index in 0..32 {
        data.push(u8::from_str_radix(&name[index * 2..][..2], 16).ok()?);
    }
    data.extend(relay.as_bytes());
    Some(CustomAddr::from_parts(TRANSPORT, &data))
}

fn split(address: &CustomAddr) -> Option<(Name, Option<Relay>)> {
    let (name, relay) = address.data().split_first_chunk::<32>()?;
    let relay = std::str::from_utf8(relay).ok().and_then(Relay::parse);
    Some((*name, relay))
}

/// Reads `ABCDEFG-...`: 52 characters in Base32, and one check character after each 13 of them.
fn read_name(text: &str) -> Option<Name> {
    let text: Vec<u8> = text.bytes().filter(|byte| *byte != b'-').collect();
    if text.len() != 56 {
        return None;
    }
    let (mut name, mut length) = ([0; 32], 0);
    let (mut bits, mut count) = (0u32, 0);
    for (index, byte) in text.iter().enumerate() {
        if index % 14 == 13 {
            continue;
        }
        let value = match byte.to_ascii_uppercase() {
            letter @ b'A'..=b'Z' => letter - b'A',
            digit @ b'2'..=b'7' => digit - b'2' + 26,
            _ => return None,
        };
        bits = (bits << 5 | u32::from(value)) & 0xFFFF;
        count += 5;
        if count >= 8 && length < 32 {
            count -= 8;
            name[length] = (bits >> count) as u8;
            length += 1;
        }
    }
    Some(name)
}

// ---- The certificate ----

#[derive(Clone)]
struct Identity {
    name: Name,
    certificate: CertificateDer<'static>,
    /// An Ed25519 key in PKCS #8.
    key: Vec<u8>,
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Identity")
    }
}

impl Identity {
    /// The same key always gives the same certificate, so there is nothing to save. The relay cannot see that the name
    /// belongs to the public key of the device.
    fn new(key: &SecretKey) -> io::Result<Self> {
        let mut hash = Sha256::new();
        hash.update(b"paige syncthing relay v1");
        hash.update(key.to_bytes());
        let mut der = vec![
            0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
        ];
        der.extend(hash.finalize());
        let pair = rcgen::KeyPair::try_from(der.as_slice()).map_err(io::Error::other)?;
        let certificate = rcgen::CertificateParams::new(vec!["syncthing".into()])
            .and_then(|params| params.self_signed(&pair))
            .map_err(io::Error::other)?;
        let certificate = certificate.der().clone();
        Ok(Self {
            name: Sha256::digest(&certificate).into(),
            certificate,
            key: der,
        })
    }

    fn config(&self, relay: Name) -> io::Result<ClientConfig> {
        #[expect(
            deprecated,
            reason = "the traffic has its own encryption, and a relay needs no post-quantum key"
        )]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let key = PrivatePkcs8KeyDer::from(self.key.clone());
        let mut config = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(io::Error::other)?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(IsRelay { name: relay, provider }))
            .with_client_auth_cert(vec![self.certificate.clone()], key.into())
            .map_err(io::Error::other)?;
        config.alpn_protocols = vec![ALPN.to_vec()];
        Ok(config)
    }
}

/// A relay has no certificate from an authority. Its name is the hash of its own certificate.
#[derive(Debug)]
struct IsRelay {
    name: Name,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for IsRelay {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if Name::from(Sha256::digest(certificate)) == self.name {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::CertificateError::ApplicationVerificationFailure.into())
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        rustls::crypto::verify_tls12_signature(message, certificate, signature, algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(message, certificate, signature, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

// ---- The messages ----

#[derive(Debug, PartialEq)]
enum Message {
    Ping,
    Pong,
    JoinRelay { token: String },
    JoinSession { key: Vec<u8> },
    Response { code: i32 },
    Connect { name: Name },
    Invitation { from: Name, key: Vec<u8>, port: u16 },
    Full,
}

/// XDR: a length, the bytes, and zeros up to a multiple of 4.
fn put(body: &mut Vec<u8>, bytes: &[u8]) {
    body.extend((bytes.len() as u32).to_be_bytes());
    body.extend(bytes);
    body.resize(body.len().next_multiple_of(4), 0);
}

fn take_number(body: &mut &[u8]) -> io::Result<u32> {
    let (number, rest) = body.split_first_chunk().ok_or_else(|| bad("a short message"))?;
    *body = rest;
    Ok(u32::from_be_bytes(*number))
}

fn take<'a>(body: &mut &'a [u8]) -> io::Result<&'a [u8]> {
    let length = take_number(body)? as usize;
    let bytes = body.get(..length).ok_or_else(|| bad("a short message"))?;
    *body = body.get(length.next_multiple_of(4)..).unwrap_or_default();
    Ok(bytes)
}

impl Message {
    async fn write(&self, stream: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
        let mut body = Vec::new();
        let kind: u32 = match self {
            Self::Ping => 0,
            Self::Pong => 1,
            Self::JoinRelay { token } => {
                // The first version of the protocol has no field here.
                if !token.is_empty() {
                    put(&mut body, token.as_bytes());
                }
                2
            }
            Self::JoinSession { key } => {
                put(&mut body, key);
                3
            }
            Self::Response { code } => {
                body.extend(code.to_be_bytes());
                put(&mut body, b"");
                4
            }
            Self::Connect { name } => {
                put(&mut body, name);
                5
            }
            Self::Invitation { from, key, port } => {
                put(&mut body, from);
                put(&mut body, key);
                put(&mut body, b"");
                body.extend(u32::from(*port).to_be_bytes());
                body.extend(0u32.to_be_bytes());
                6
            }
            Self::Full => 7,
        };
        let mut bytes = Vec::with_capacity(12 + body.len());
        bytes.extend(MAGIC.to_be_bytes());
        bytes.extend(kind.to_be_bytes());
        bytes.extend((body.len() as u32).to_be_bytes());
        bytes.extend(body);
        stream.write_all(&bytes).await?;
        stream.flush().await
    }

    async fn read(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Self> {
        if stream.read_u32().await? != MAGIC {
            return Err(bad("not a relay"));
        }
        let kind = stream.read_u32().await?;
        let length = stream.read_u32().await?;
        if length > MAX_MESSAGE {
            return Err(bad("a long message"));
        }
        let mut body = vec![0; length as usize];
        stream.read_exact(&mut body).await?;
        let mut body = body.as_slice();
        let to_name = |bytes: &[u8]| Name::try_from(bytes).map_err(|_| bad("a wrong name"));
        Ok(match kind {
            0 => Self::Ping,
            1 => Self::Pong,
            2 => Self::JoinRelay {
                token: if body.is_empty() {
                    String::new()
                } else {
                    String::from_utf8_lossy(take(&mut body)?).into()
                },
            },
            3 => Self::JoinSession {
                key: take(&mut body)?.into(),
            },
            4 => Self::Response {
                code: take_number(&mut body)? as i32,
            },
            5 => Self::Connect {
                name: to_name(take(&mut body)?)?,
            },
            6 => {
                let from = to_name(take(&mut body)?)?;
                let key = take(&mut body)?.into();
                // The relay can name another address. We stay at the relay, so it cannot send us to other computers.
                take(&mut body)?;
                let port = u16::try_from(take_number(&mut body)?).map_err(|_| bad("a wrong port"))?;
                Self::Invitation { from, key, port }
            }
            7 => Self::Full,
            _ => return Err(bad("an unknown message")),
        })
    }
}

fn refused(message: &Message) -> io::Error {
    match message {
        Message::Full => io::Error::other("the relay is full"),
        Message::Response { code: 1 } => io::Error::other("the other device is not at the relay"),
        Message::Response { code: 2 } => {
            io::Error::new(io::ErrorKind::AlreadyExists, "the relay still has the last connection")
        }
        Message::Response { .. } => io::Error::other("the relay refused"),
        _ => bad("an unexpected message"),
    }
}

async fn limited<T>(work: impl Future<Output = io::Result<T>>) -> io::Result<T> {
    timeout(STEP_LIMIT, work)
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?
}

// ---- The transport ----

type Packet = (CustomAddr, Vec<u8>);

/// How a waiting device reports its state.
pub type Report = Arc<dyn Fn(Result<(), String>) + Send + Sync>;

/// Every device can call another one. A device with a `home` also waits there for calls.
pub struct Syncthing {
    identity: Identity,
    home: Option<Relay>,
    report: Report,
}

impl std::fmt::Debug for Syncthing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Syncthing")
    }
}

impl Syncthing {
    pub fn new(key: &SecretKey, home: Option<Relay>, report: Report) -> io::Result<Self> {
        Ok(Self {
            identity: Identity::new(key)?,
            home,
            report,
        })
    }
}

impl CustomTransport for Syncthing {
    fn bind(&self) -> io::Result<Box<dyn CustomEndpoint>> {
        let (arrived, incoming) = mpsc::channel(1024);
        let own = CustomAddr::from_parts(TRANSPORT, &self.identity.name);
        let shared = Arc::new(Shared {
            identity: self.identity.clone(),
            arrived,
            sessions: Mutex::default(),
            tasks: Mutex::default(),
        });
        if let Some(home) = self.home.clone() {
            shared.spawn(shared.clone().wait(home, self.report.clone()));
        }
        Ok(Box::new(Local {
            addresses: Watchable::new(vec![own.clone()]),
            own,
            shared,
            incoming,
        }))
    }
}

#[derive(Debug)]
struct Shared {
    identity: Identity,
    arrived: mpsc::Sender<Packet>,
    /// The queue of each address. A queue without a stream stays for the time of `PAUSE`.
    sessions: Mutex<HashMap<CustomAddr, mpsc::Sender<Vec<u8>>>>,
    tasks: Mutex<JoinSet<()>>,
}

impl Shared {
    fn spawn(&self, work: impl Future<Output = ()> + Send + 'static) {
        let mut tasks = lock(&self.tasks);
        while tasks.try_join_next().is_some() {}
        tasks.spawn(work);
    }

    async fn enter(&self, relay: &Relay) -> io::Result<(TlsStream<TcpStream>, SocketAddr)> {
        let stream = TcpStream::connect((relay.host.as_str(), relay.port)).await?;
        stream.set_nodelay(true)?;
        let place = stream.peer_addr()?;
        let config = Arc::new(self.identity.config(relay.name)?);
        let host = ServerName::try_from(relay.host.clone()).map_err(|_| bad("a wrong host"))?;
        let stream = TlsConnector::from(config).connect(host, stream).await?;
        Ok((stream, place))
    }

    /// Stays at the relay until the endpoint closes.
    async fn wait(self: Arc<Self>, home: Relay, report: Report) {
        let mut pause = PAUSE;
        loop {
            let joined = limited(async {
                let (mut stream, place) = self.enter(&home).await?;
                let token = home.token.clone();
                Message::JoinRelay { token }.write(&mut stream).await?;
                match Message::read(&mut stream).await? {
                    Message::Response { code: 0 } => Ok((stream, place)),
                    other => Err(refused(&other)),
                }
            });
            let result = match joined.await {
                Ok((stream, place)) => {
                    pause = PAUSE;
                    report(Ok(()));
                    self.answer(stream, place).await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                report(Err(error.to_string()));
            }
            sleep(pause).await;
            pause = (pause * 2).min(MAX_RETRY);
        }
    }

    async fn answer(self: &Arc<Self>, mut stream: TlsStream<TcpStream>, place: SocketAddr) -> io::Result<()> {
        loop {
            let message = timeout(SILENCE, Message::read(&mut stream))
                .await
                .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
            match message {
                Message::Ping => Message::Pong.write(&mut stream).await?,
                Message::Pong => {}
                Message::Invitation { from, key, port } => {
                    let address = CustomAddr::from_parts(TRANSPORT, &from);
                    let Some(queue) = self.open(&address) else { continue };
                    let shared = self.clone();
                    let place = SocketAddr::new(place.ip(), port);
                    self.spawn(async move {
                        let mut queue = queue;
                        if let Ok(stream) = limited(join(place, key)).await {
                            shared.carry(&address, stream, &mut queue).await;
                        }
                        shared.end(&address, queue).await;
                    });
                }
                other => return Err(refused(&other)),
            }
        }
    }

    /// Makes the queue of a session. A newer session takes the place of an older one from the same device.
    fn open(&self, address: &CustomAddr) -> Option<mpsc::Receiver<Vec<u8>>> {
        let mut sessions = lock(&self.sessions);
        if sessions.len() >= MAX_SESSIONS && !sessions.contains_key(address) {
            return None;
        }
        let (sender, queue) = mpsc::channel(QUEUE);
        sessions.insert(address.clone(), sender);
        Some(queue)
    }

    fn send(self: &Arc<Self>, address: &CustomAddr, packets: impl Iterator<Item = Vec<u8>>) {
        let sender = lock(&self.sessions).get(address).cloned();
        let sender = sender.or_else(|| {
            let (name, relay) = split(address)?;
            let relay = relay?;
            let mut queue = self.open(address)?;
            let (shared, to) = (self.clone(), address.clone());
            self.spawn(async move {
                for _ in 0..TRIES {
                    match limited(shared.call(&relay, name)).await {
                        Ok(stream) => {
                            if shared.carry(&to, stream, &mut queue).await {
                                break;
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(_) => break,
                    }
                }
                shared.end(&to, queue).await;
            });
            lock(&self.sessions).get(address).cloned()
        });
        if let Some(sender) = sender {
            for packet in packets {
                // A full queue loses the packet, like a full router.
                let _ = sender.try_send(packet);
            }
        }
    }

    /// Asks the relay for a session with the device `name`.
    async fn call(&self, relay: &Relay, name: Name) -> io::Result<TcpStream> {
        let (mut stream, place) = self.enter(relay).await?;
        Message::Connect { name }.write(&mut stream).await?;
        match Message::read(&mut stream).await? {
            Message::Invitation { from, key, port } if from == name => {
                // The other side gets its invitation now too. See `FIRST_PACKET`.
                sleep(HEAD_START).await;
                join(SocketAddr::new(place.ip(), port), key).await
            }
            other => Err(refused(&other)),
        }
    }

    /// Moves the packets until the stream ends. Each packet has its length in 2 bytes before it.
    /// Returns `false` if nothing arrived.
    async fn carry(&self, address: &CustomAddr, stream: TcpStream, queue: &mut mpsc::Receiver<Vec<u8>>) -> bool {
        let (reader, mut writer) = stream.into_split();
        let mut reader = tokio::io::BufReader::with_capacity(64 * 1024, reader);
        let mut is_used = false;
        let read = async {
            let mut length = timeout(FIRST_PACKET, reader.read_u16())
                .await
                .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
            is_used = true;
            loop {
                let mut packet = vec![0; length.into()];
                reader.read_exact(&mut packet).await?;
                if self.arrived.send((address.clone(), packet)).await.is_err() {
                    return io::Result::Ok(());
                }
                length = reader.read_u16().await?;
            }
        };
        let write = async {
            let mut packets = Vec::new();
            while queue.recv_many(&mut packets, 32).await > 0 {
                let mut bytes = Vec::new();
                for packet in packets.drain(..) {
                    if let Ok(length) = u16::try_from(packet.len()) {
                        bytes.extend(length.to_be_bytes());
                        bytes.extend(packet);
                    }
                }
                writer.write_all(&bytes).await?;
            }
            io::Result::Ok(())
        };
        tokio::select! {
            _ = read => {}
            _ = write => {}
        }
        is_used
    }

    /// Keeps the address closed for the pause, and then forgets it.
    async fn end(&self, address: &CustomAddr, mut queue: mpsc::Receiver<Vec<u8>>) {
        queue.close();
        sleep(PAUSE).await;
        let mut sessions = lock(&self.sessions);
        // A newer session can have the place already.
        if sessions.get(address).is_some_and(mpsc::Sender::is_closed) {
            sessions.remove(address);
        }
    }
}

async fn join(place: SocketAddr, key: Vec<u8>) -> io::Result<TcpStream> {
    let mut stream = TcpStream::connect(place).await?;
    stream.set_nodelay(true)?;
    Message::JoinSession { key }.write(&mut stream).await?;
    match Message::read(&mut stream).await? {
        Message::Response { code: 0 } => Ok(stream),
        other => Err(refused(&other)),
    }
}

/// The side of iroh. The tasks end with it.
#[derive(Debug)]
struct Local {
    own: CustomAddr,
    addresses: Watchable<Vec<CustomAddr>>,
    shared: Arc<Shared>,
    incoming: mpsc::Receiver<Packet>,
}

impl Drop for Local {
    fn drop(&mut self) {
        lock(&self.shared.tasks).abort_all();
    }
}

impl CustomEndpoint for Local {
    fn watch_local_addrs(&self) -> n0_watcher::Direct<Vec<CustomAddr>> {
        self.addresses.watch()
    }

    fn create_sender(&self) -> Arc<dyn CustomSender> {
        Arc::new(Sender(self.shared.clone()))
    }

    fn poll_recv(
        &mut self,
        cx: &mut Context,
        bufs: &mut [io::IoSliceMut<'_>],
        metas: &mut [noq_udp::RecvMeta],
        infos: &mut [RecvInfo],
    ) -> Poll<io::Result<usize>> {
        let mut count = 0;
        while count < bufs.len() {
            let (from, packet) = match self.incoming.poll_recv(cx) {
                Poll::Ready(Some(packet)) => packet,
                Poll::Ready(None) => return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into())),
                Poll::Pending if count == 0 => return Poll::Pending,
                Poll::Pending => break,
            };
            // A relay or a stranger can send any length.
            let Some(buf) = bufs[count].get_mut(..packet.len()).filter(|buf| !buf.is_empty()) else {
                continue;
            };
            buf.copy_from_slice(&packet);
            metas[count].len = packet.len();
            metas[count].stride = packet.len();
            infos[count] = RecvInfo::new(from, Some(self.own.clone()));
            count += 1;
        }
        Poll::Ready(Ok(count))
    }
}

#[derive(Debug)]
struct Sender(Arc<Shared>);

impl CustomSender for Sender {
    fn is_valid_send_addr(&self, address: &CustomAddr) -> bool {
        address.id() == TRANSPORT
    }

    fn poll_send(
        &self,
        _: &mut Context,
        to: &CustomAddr,
        _: Option<&CustomAddr>,
        transmit: &Transmit<'_>,
    ) -> Poll<io::Result<()>> {
        let size = transmit.segment_size.unwrap_or(transmit.contents.len()).max(1);
        self.0.send(to, transmit.contents.chunks(size).map(<[u8]>::to_vec));
        Poll::Ready(Ok(()))
    }
}

/// Uses a direct path first, then a relay of iroh, and this transport last. The rest is like the default of iroh: IPv6
/// has a small advantage, and the path changes only for a clear gain.
#[derive(Debug)]
pub struct BackupLast;

impl PathSelector for BackupLast {
    fn select(&self, context: &PathSelectionContext<'_>) -> PathSelection {
        const GAIN: Duration = Duration::from_millis(5);
        const IPV6: Duration = Duration::from_millis(3);
        let mut best = None;
        let mut current = None;
        for path in context.paths() {
            let Some(stats) = path.stats() else { continue };
            let rank = match path.network_path().remote() {
                Addr::Ip(place) if place.is_ipv4() => (0, stats.rtt + IPV6),
                Addr::Ip(_) => (0, stats.rtt),
                Addr::Relay(..) => (1, stats.rtt),
                _ => (2, stats.rtt),
            };
            if Some(path.network_path()) == context.current() && current.is_none_or(|old| rank < old) {
                current = Some(rank);
            }
            if best.as_ref().is_none_or(|(_, old)| rank < *old) {
                best = Some((path, rank));
            }
        }
        let mut selection = PathSelection::none();
        if let Some((path, rank)) = best
            && current.is_none_or(|old| rank.0 != old.0 || rank.1 + GAIN <= old.1)
        {
            selection.set(&path);
        }
        selection
    }
}
