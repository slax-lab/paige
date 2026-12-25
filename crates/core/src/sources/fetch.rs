//! HTTP requests for one catalog. A catalog on the web must not use this app to reach the home network
//! of the user, so each address, redirect and DNS answer goes through the same rule.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{Client, StatusCode, Url, header, redirect};

use crate::app::USER_AGENT;
use crate::{Error, Result};

pub const METADATA_LIMIT: u64 = 5 * 1024 * 1024;
pub const BOOK_LIMIT: u64 = 200 * 1024 * 1024;
const METADATA_TIME: Duration = Duration::from_secs(30);
const BOOK_TIME: Duration = Duration::from_secs(30 * 60);
const MAX_REDIRECTS: usize = 8;

/// The addresses that a request can connect to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Reach {
    Public,
    Local,
    /// Only for `https`: the certificate proves the name, so a wrong DNS answer does no harm.
    Any,
}

pub struct Login {
    pub username: String,
    pub password: String,
}

/// Makes requests for one catalog.
pub struct Fetcher {
    catalog: Url,
    login: Option<Login>,
}

pub struct Reply {
    /// The address after all redirects.
    pub url: Url,
    pub bytes: Vec<u8>,
}

impl Fetcher {
    pub fn new(catalog: Url, login: Option<Login>) -> Self {
        Self { catalog, login }
    }

    pub async fn metadata(&self, url: Url) -> Result<Reply> {
        self.get(url, reach, METADATA_LIMIT, METADATA_TIME, |_, _| {}).await
    }

    /// The interface asks for covers without a click of the user, so the rule is stricter.
    pub async fn cover(&self, url: Url) -> Result<Reply> {
        self.get(url, reach_cover, METADATA_LIMIT, METADATA_TIME, |_, _| {})
            .await
    }

    /// `progress` receives the number of bytes until now, and the total if the server knows it.
    pub async fn book(&self, url: Url, progress: impl FnMut(u64, Option<u64>)) -> Result<Reply> {
        self.get(url, reach, BOOK_LIMIT, BOOK_TIME, progress).await
    }

    async fn get(
        &self,
        mut url: Url,
        rule: fn(&Url, &Url) -> Result<Reach>,
        limit: u64,
        time: Duration,
        mut progress: impl FnMut(u64, Option<u64>),
    ) -> Result<Reply> {
        let work = async {
            for _ in 0..=MAX_REDIRECTS {
                let response = self.send(&url, rule(&self.catalog, &url)?).await?;
                if response.status().is_redirection() {
                    url = response
                        .headers()
                        .get(header::LOCATION)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| url.join(value).ok())
                        .ok_or_else(|| Error::new("catalogFailed", "a redirect has no address"))?;
                    continue;
                }
                check(response.status())?;
                let bytes = read(response, limit, &mut progress).await?;
                return Ok(Reply { url, bytes });
            }
            Err(Error::new("catalogFailed", "too many redirects"))
        };
        tokio::time::timeout(time, work)
            .await
            .map_err(|_| Error::new("timeout", "the server did not answer in time"))?
    }

    async fn send(&self, url: &Url, reach: Reach) -> Result<reqwest::Response> {
        let mut request = client(reach)?.get(url.clone());
        if let Some(login) = &self.login
            && url.origin() == self.catalog.origin()
        {
            request = request.basic_auth(&login.username, Some(&login.password));
        }
        request.send().await.map_err(failure)
    }
}

fn check(status: StatusCode) -> Result<()> {
    match status {
        status if status.is_success() => Ok(()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err(Error::new("loginNeeded", "the server refused the request"))
        }
        StatusCode::NOT_FOUND | StatusCode::GONE => Err(Error::not_found("the address")),
        StatusCode::TOO_MANY_REQUESTS => Err(Error::new("tooManyRequests", "the server asks to wait")),
        status => Err(Error::new(
            "catalogFailed",
            format!("the server answered with status {}", status.as_u16()),
        )),
    }
}

async fn read(
    mut response: reqwest::Response,
    limit: u64,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>> {
    let too_large = || Error::new("tooLarge", "the file is too large");
    let total = response.content_length();
    if total.is_some_and(|total| total > limit) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failure)? {
        if (bytes.len() + chunk.len()) as u64 > limit {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
        progress(bytes.len() as u64, total);
    }
    Ok(bytes)
}

fn failure(error: reqwest::Error) -> Error {
    let mut cause: Option<&dyn std::error::Error> = Some(&error);
    while let Some(current) = cause {
        if current.is::<Blocked>() {
            return blocked();
        }
        cause = current.source();
    }
    if error.is_timeout() {
        return Error::new("timeout", "the server did not answer in time");
    }
    error.into()
}

fn blocked() -> Error {
    Error::new("addressBlocked", "the address is not permitted for this catalog")
}

/// Decides if a catalog can use an address, and which computers the name can mean.
///
/// - `https` is permitted for the web.
/// - `http`, and names and addresses of the local network, are permitted only if the user added a local catalog.
/// - The catalog itself can be a public name for a computer at home, but only with `https`.
pub fn reach(catalog: &Url, url: &Url) -> Result<Reach> {
    let catalog_is_local = is_local_host(catalog);
    match (url.scheme(), is_local_host(url)) {
        ("http", true) if catalog_is_local => Ok(Reach::Local),
        ("http", false) if catalog_is_local => Err(Error::new("needHttps", "http is only for the local network")),
        ("https", _) if catalog_is_local => Ok(Reach::Any),
        ("https", false) if url.origin() == catalog.origin() => Ok(Reach::Any),
        ("https", false) => Ok(Reach::Public),
        _ => Err(blocked()),
    }
}

/// The rule for covers: only the computer of the catalog itself can be in the local network.
fn reach_cover(catalog: &Url, url: &Url) -> Result<Reach> {
    let reach = reach(catalog, url)?;
    if url.host() == catalog.host() {
        Ok(reach)
    } else if is_local_host(url) {
        Err(blocked())
    } else {
        Ok(Reach::Public)
    }
}

/// A name that public DNS cannot give to a stranger, or an IP address of a local network.
pub fn is_local_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else { return false };
    if let Ok(ip) = host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
        return is_local(ip);
    }
    let host = host.trim_end_matches('.');
    !host.contains('.')
        || [".local", ".localhost", ".lan", ".home", ".home.arpa", ".internal"]
            .iter()
            .any(|end| host.ends_with(end))
}

/// `true` for all addresses that are not on the public internet.
///
/// 198.18.0.0/15 is not in the list. Some VPN apps answer all DNS questions with it, and home networks do not use it.
fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_multicast()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a, b, c) == (192, 0, 0)
        }
        IpAddr::V6(ip) => {
            let parts = ip.segments();
            // These forms contain an IPv4 address.
            let inner = match parts {
                [0, 0, 0, 0, 0, 0xffff | 0, high, low] | [0x64, 0xff9b, 0, 0, 0, 0, high, low] => Some((high, low)),
                [0x2002, high, low, ..] => Some((high, low)),
                _ => None,
            };
            if let Some((high, low)) = inner {
                let [a, b] = high.to_be_bytes();
                let [c, d] = low.to_be_bytes();
                return is_local(Ipv4Addr::new(a, b, c, d).into());
            }
            ip.is_multicast() || (parts[0] & 0xfe00) == 0xfc00 || (parts[0] & 0xffc0) == 0xfe80
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("the name has no permitted address")]
struct Blocked;

struct Resolver(Reach);

impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        let reach = self.0;
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            let permitted = permitted(reach, found).ok_or(Blocked)?;
            Ok(Box::new(permitted.into_iter()) as Addrs)
        })
    }
}

fn permitted(reach: Reach, mut addresses: Vec<SocketAddr>) -> Option<Vec<SocketAddr>> {
    addresses.retain(|address| match reach {
        Reach::Public => !is_local(address.ip()),
        Reach::Local => is_local(address.ip()),
        Reach::Any => true,
    });
    (!addresses.is_empty()).then_some(addresses)
}

/// One client for each kind of reach, because the resolver does not know the request.
fn client(reach: Reach) -> Result<&'static Client> {
    static CLIENTS: [OnceLock<Client>; 3] = [const { OnceLock::new() }; 3];
    let slot = &CLIENTS[reach as usize];
    if let Some(client) = slot.get() {
        return Ok(client);
    }
    let mut builder = Client::builder()
        .user_agent(USER_AGENT)
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .dns_resolver(std::sync::Arc::new(Resolver(reach)));
    if reach == Reach::Local {
        builder = builder.no_proxy();
    }
    let client = builder.build()?;
    Ok(slot.get_or_init(|| client))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cover_can_be_local_only_on_the_host_of_the_catalog() {
        let cover = |catalog: &str, target: &str| reach_cover(&url(catalog), &url(target)).map_err(|error| error.code);
        let home = "http://nas.local:8080/opds";
        assert_eq!(cover(home, "http://nas.local/a.png"), Ok(Reach::Local));
        assert_eq!(cover(home, "http://192.168.1.1/a.png"), Err("addressBlocked"));
        assert_eq!(cover(home, "https://router/a.png"), Err("addressBlocked"));
        // The DNS answer for this name must not be a local address.
        assert_eq!(cover(home, "https://covers.example.org/a.png"), Ok(Reach::Public));
        let web = "https://books.example.org/opds";
        assert_eq!(cover(web, "https://covers.example.org/a.png"), Ok(Reach::Public));
        assert_eq!(cover(web, "http://nas.local/a.png"), Err("addressBlocked"));
        // The user added this name, and it can be a computer at home.
        assert_eq!(cover(web, "https://books.example.org/a.png"), Ok(Reach::Any));
    }

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    fn code(catalog: &str, target: &str) -> &'static str {
        reach(&url(catalog), &url(target)).unwrap_err().code
    }

    #[test]
    fn a_web_catalog_cannot_reach_local_addresses() {
        for target in [
            "http://127.0.0.1/",
            "https://127.0.0.1/",
            "https://2130706433/",
            "https://0x7f.1/",
            "https://192.168.1.1/",
            "https://169.254.169.254/latest",
            "https://100.100.100.100/",
            "https://0.0.0.0/",
            "https://[::1]/",
            "https://[::ffff:10.0.0.1]/",
            "https://[64:ff9b::a00:1]/",
            "https://[fd00::1]/",
            "https://[fe80::1]/",
            "https://localhost/",
            "https://router/",
            "https://nas.local/",
            "https://nas.local./",
            "http://example.org/",
            "file:///etc/passwd",
            "ftp://example.org/",
        ] {
            assert_eq!(
                code("https://books.example.org/opds", target),
                "addressBlocked",
                "{target}"
            );
        }
        let other = reach(
            &url("https://books.example.org/opds"),
            &url("https://cdn.example.org/a.epub"),
        );
        assert_eq!(other.unwrap(), Reach::Public);
    }

    #[test]
    fn a_public_name_with_a_local_address_is_blocked() {
        let address = |text: &str| SocketAddr::new(text.parse().unwrap(), 0);
        let mixed = vec![address("192.168.1.1"), address("93.184.216.34"), address("::1")];
        assert_eq!(permitted(Reach::Public, mixed), Some(vec![address("93.184.216.34")]));
        assert_eq!(permitted(Reach::Public, vec![address("10.0.0.1")]), None);
        assert_eq!(permitted(Reach::Local, vec![address("93.184.216.34")]), None);
        assert!(
            permitted(Reach::Public, vec![address("198.18.0.7")]).is_some(),
            "VPN apps use this range"
        );
    }

    #[test]
    fn a_local_catalog_can_use_http_only_in_the_local_network() {
        for catalog in [
            "http://192.168.1.5:8080/opds",
            "http://nas.local/opds",
            "http://localhost:8080/",
        ] {
            assert_eq!(reach(&url(catalog), &url(catalog)).unwrap(), Reach::Local, "{catalog}");
            assert_eq!(code(catalog, "http://example.org/a.epub"), "needHttps");
            assert_eq!(
                reach(&url(catalog), &url("https://example.org/a.epub")).unwrap(),
                Reach::Any
            );
        }
    }

    #[test]
    fn a_web_catalog_needs_https() {
        assert!(reach(&url("http://example.org/opds"), &url("http://example.org/opds")).is_err());
    }
}
