use iroh::endpoint::{Connection, presets};
use iroh::{Endpoint, EndpointAddr, TransportAddr};
use rustls::DistinguishedName;
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

use super::*;

const PRINTED: &str = "relay://0.0.0.0:22067/?id=JX2PRJM-RT4BORE-4AC7WH7-RLS7EGA-PEBLCYB-OKX465T-DJYBMZL-XRNLKQ6&networkTimeout=2m0s&pingInterval=1m0s&statusAddr=%3A22070";

/// A small relay with the same messages as `strelaysrv`.
pub struct TestRelay {
    pub address: String,
    state: Arc<RelayState>,
    task: tokio::task::JoinHandle<()>,
}

/// Where the first side of a session waits for the second one.
type Place = Arc<Mutex<Option<TcpStream>>>;

#[derive(Default)]
struct RelayState {
    waiting: Mutex<HashMap<Name, mpsc::Sender<Message>>>,
    /// Both keys of a session lead to the same place.
    sessions: Mutex<HashMap<Vec<u8>, Place>>,
    joined: Mutex<usize>,
    /// The relay refuses the call with this number. `strelaysrv` does this when both sides call at the same time.
    refuse: Mutex<Option<usize>>,
}

impl Drop for TestRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Debug)]
struct AnyClient(IsRelay);

impl ClientCertVerifier for AnyClient {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

/// The way that Syncthing writes a name. The check characters do not matter here.
fn write_name(name: &Name) -> String {
    let bits: Vec<u8> = name
        .iter()
        .flat_map(|byte| (0..8).rev().map(move |bit| byte >> bit & 1))
        .collect();
    let letters: Vec<char> = bits
        .chunks(5)
        .map(|chunk| (0..5).fold(0, |value, bit| value << 1 | chunk.get(bit).copied().unwrap_or(0)))
        .map(|value| char::from(b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[usize::from(value)]))
        .collect();
    letters
        .chunks(13)
        .map(|part| part.iter().collect::<String>() + "A")
        .collect()
}

impl TestRelay {
    pub async fn new() -> Self {
        let identity = Identity::new(&SecretKey::generate()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let address = format!(
            "relay://127.0.0.1:{port}/?id={}&token=se%20cret",
            write_name(&identity.name)
        );
        #[expect(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let any = AnyClient(IsRelay {
            name: [0; 32],
            provider: provider.clone(),
        });
        let mut config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_client_cert_verifier(Arc::new(any))
            .with_single_cert(
                vec![identity.certificate.clone()],
                PrivatePkcs8KeyDer::from(identity.key.clone()).into(),
            )
            .unwrap();
        config.alpn_protocols = vec![ALPN.to_vec()];
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let state = Arc::new(RelayState::default());
        let shared = state.clone();
        let task = tokio::spawn(async move {
            let mut calls = JoinSet::new();
            while let Ok((stream, _)) = listener.accept().await {
                let (state, acceptor) = (shared.clone(), acceptor.clone());
                calls.spawn(async move {
                    let mut first = [0];
                    stream.peek(&mut first).await?;
                    match first[0] {
                        0x16 => state.talk(acceptor.accept(stream).await?, port).await,
                        _ => state.session(stream).await,
                    }
                });
            }
        });
        Self { address, state, task }
    }

    /// How many sessions had both sides.
    pub fn sessions(&self) -> usize {
        *lock(&self.state.joined)
    }
}

impl RelayState {
    async fn talk(&self, mut stream: tokio_rustls::server::TlsStream<TcpStream>, port: u16) -> io::Result<()> {
        let from = Sha256::digest(&stream.get_ref().1.peer_certificates().unwrap()[0]).into();
        match Message::read(&mut stream).await? {
            Message::JoinRelay { token } if token == "se cret" => {
                let (sender, mut messages) = mpsc::channel(8);
                lock(&self.waiting).insert(from, sender);
                Message::Response { code: 0 }.write(&mut stream).await?;
                Message::Ping.write(&mut stream).await?;
                assert_eq!(Message::read(&mut stream).await?, Message::Pong);
                loop {
                    tokio::select! {
                        Some(message) = messages.recv() => message.write(&mut stream).await?,
                        // The end of the device.
                        _ = stream.get_ref().0.readable() => break,
                    }
                }
                lock(&self.waiting).remove(&from);
            }
            Message::Connect { name } => {
                let other = lock(&self.waiting).get(&name).cloned();
                let Some(other) = other else {
                    return Message::Response { code: 1 }.write(&mut stream).await;
                };
                let place = Place::default();
                let keys = [0, 1].map(|_| SecretKey::generate().to_bytes().to_vec());
                for key in &keys {
                    lock(&self.sessions).insert(key.clone(), place.clone());
                }
                let [a, b] = keys;
                Message::Invitation {
                    from: name,
                    key: a,
                    port,
                }
                .write(&mut stream)
                .await?;
                let _ = other.send(Message::Invitation { from, key: b, port }).await;
            }
            _ => Message::Response { code: 3 }.write(&mut stream).await?,
        }
        Ok(())
    }

    async fn session(&self, mut stream: TcpStream) -> io::Result<()> {
        let Message::JoinSession { key } = Message::read(&mut stream).await? else {
            return Ok(());
        };
        let place = lock(&self.sessions).remove(&key);
        let is_refused = match &mut *lock(&self.refuse) {
            Some(0) => true,
            Some(count) => {
                *count -= 1;
                false
            }
            None => false,
        };
        if is_refused {
            *lock(&self.refuse) = None;
            return Message::Response { code: 2 }.write(&mut stream).await;
        }
        let Some(place) = place else {
            return Message::Response { code: 1 }.write(&mut stream).await;
        };
        Message::Response { code: 0 }.write(&mut stream).await?;
        let other = {
            let mut place = lock(&place);
            match place.take() {
                Some(other) => other,
                None => {
                    *place = Some(stream);
                    return Ok(());
                }
            }
        };
        *lock(&self.joined) += 1;
        let mut other = other;
        tokio::io::copy_bidirectional(&mut stream, &mut other).await.map(|_| ())
    }
}

#[test]
fn a_printed_address_is_read_and_a_wrong_one_is_not() {
    let relay = Relay::parse(PRINTED).unwrap();
    assert_eq!(
        (relay.host.as_str(), relay.port, relay.token.as_str()),
        ("0.0.0.0", 22067, "")
    );
    // J X 2 P R J M is 9 23 26 15 17 9 12, with 5 bits each.
    assert_eq!(relay.name[..4], [0b01001101, 0b11110100, 0b11111000, 0b10100101]);
    let id = PRINTED.split_once('?').unwrap().1;
    assert_eq!(Relay::parse(&format!("relay://[::1]:443?{id}")).unwrap().host, "::1");
    let private = Relay::parse(&format!(" relay://relay.example:443/?{id}&token=a%26b ")).unwrap();
    assert_eq!(
        (private.host.as_str(), private.token.as_str()),
        ("relay.example", "a&b")
    );
    for bad in [
        "",
        "https://relay.example",
        "relay://relay.example:22067",
        "relay://relay.example:22067/?id=ABC",
        &format!("relay://relay.example/?{id}"),
        &format!("relay://relay.example:0/?{id}"),
        &format!("relay://:22067/?{id}"),
        &format!("relay://a b:22067/?{id}"),
    ] {
        assert_eq!(Relay::parse(bad), None, "{bad}");
    }
}

#[test]
fn the_name_of_a_device_stays_the_same() {
    let key = SecretKey::generate();
    let first = address(PRINTED, &key).unwrap();
    assert_eq!(address(PRINTED, &key), Some(first.clone()));
    assert_ne!(address(PRINTED, &SecretKey::generate()), Some(first.clone()));
    let (name, relay) = split(&to_custom(&first).unwrap()).unwrap();
    assert_eq!(name, Identity::new(&key).unwrap().name);
    assert_eq!(relay, Relay::parse(PRINTED));
    assert_eq!(to_custom("é relay://x"), None);
}

#[tokio::test]
async fn a_wrong_message_is_an_error() {
    let header = |kind: u32, length: u32| [MAGIC, kind, length].map(u32::to_be_bytes).concat();
    for bytes in [
        b"HTTP/1.1 400 Bad Request".to_vec(),
        header(6, u32::MAX),
        header(9, 0),
        header(4, 0),
        [header(6, 4), vec![255; 4]].concat(),
        header(0, 0)[..7].to_vec(),
    ] {
        assert!(Message::read(&mut bytes.as_slice()).await.is_err(), "{bytes:?}");
    }
}

async fn endpoint(key: &SecretKey, home: Option<&str>) -> Endpoint {
    let transport = Syncthing::new(key, home.and_then(Relay::parse), Arc::new(|_| {})).unwrap();
    Endpoint::builder(presets::Minimal)
        .secret_key(key.clone())
        .alpns(vec![b"test".to_vec()])
        .clear_ip_transports()
        .clear_relay_transports()
        .add_custom_transport(Arc::new(transport))
        .path_selector(Arc::new(BackupLast))
        .bind()
        .await
        .unwrap()
}

async fn dial(from: &Endpoint, relay: &str, to: &SecretKey) -> Option<Connection> {
    let address = to_custom(&address(relay, to).unwrap()).unwrap();
    let address = EndpointAddr::from_parts(to.public(), [TransportAddr::Custom(address)]);
    let connection = timeout(Duration::from_secs(5), from.connect(address, b"test")).await;
    connection.ok()?.ok()
}

#[tokio::test]
async fn text_and_a_file_come_through_the_relay_only() {
    let relay = TestRelay::new().await;
    let (computer_key, phone_key) = (SecretKey::generate(), SecretKey::generate());
    let computer = endpoint(&computer_key, Some(&relay.address)).await;
    let phone = endpoint(&phone_key, None).await;
    let file: Vec<u8> = (0..2_000_000).map(|index| (index * 31 % 251) as u8).collect();
    let content = file.clone();
    let server = tokio::spawn(async move {
        let connection = computer.accept().await.unwrap().await.unwrap();
        let (mut send, mut receive) = connection.accept_bi().await.unwrap();
        assert_eq!(receive.read_to_end(10).await.unwrap(), b"question");
        send.write_all(b"answer").await.unwrap();
        send.write_all(&content).await.unwrap();
        send.finish().unwrap();
        connection.closed().await;
    });
    let mut found = None;
    // The computer needs a moment to join.
    for _ in 0..5 {
        found = dial(&phone, &relay.address, &computer_key).await;
        if found.is_some() {
            break;
        }
    }
    let connection = found.unwrap();
    let (mut send, mut receive) = connection.open_bi().await.unwrap();
    send.write_all(b"question").await.unwrap();
    send.finish().unwrap();
    let answer = receive.read_to_end(3_000_000).await.unwrap();
    assert!(answer == [b"answer".as_slice(), &file].concat());
    assert!(connection.paths().iter().all(|path| path.remote_addr().is_custom()));
    assert_eq!(relay.sessions(), 1);
    connection.close(0u32.into(), b"");
    server.await.unwrap();
}

#[tokio::test]
async fn a_refused_side_gets_a_new_session_soon() {
    for refused in [0, 1] {
        let relay = TestRelay::new().await;
        let key = SecretKey::generate();
        let computer = endpoint(&key, Some(&relay.address)).await;
        while lock(&relay.state.waiting).is_empty() {
            sleep(Duration::from_millis(5)).await;
        }
        *lock(&relay.state.refuse) = Some(refused);
        let phone = endpoint(&SecretKey::generate(), None).await;
        let server = tokio::spawn(async move { computer.accept().await.unwrap().await.unwrap().closed().await });
        assert!(dial(&phone, &relay.address, &key).await.is_some(), "{refused}");
        assert!(lock(&relay.state.refuse).is_none());
        phone.close().await;
        server.await.unwrap();
    }
}

#[tokio::test]
async fn a_relay_with_another_certificate_gets_nothing() {
    let (relay, other) = (TestRelay::new().await, TestRelay::new().await);
    let id = other.address.split_once('?').unwrap().1;
    let wrong = format!("{}?{id}", relay.address.split_once('?').unwrap().0);
    let (sender, mut reports) = mpsc::unbounded_channel();
    let report = move |result| {
        let _ = sender.send(result);
    };
    let transport = Syncthing::new(&SecretKey::generate(), Relay::parse(&wrong), Arc::new(report)).unwrap();
    let _local = transport.bind().unwrap();
    assert!(reports.recv().await.unwrap().is_err());
    assert!(lock(&relay.state.waiting).is_empty());
}
