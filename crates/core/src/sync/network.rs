//! The endpoint of this device. In tests the devices find each other through a directory on this computer.

use std::net::Ipv4Addr;
use std::path::Path;
use std::time::Duration;

use iroh::endpoint::{Connection, presets};
use iroh::{Endpoint, EndpointAddr, PublicKey, SecretKey};

use super::protocol::gone;
use crate::{Error, Result};

/// Finds a device through the public lookup service, and connects directly or through a relay.
/// The lookup service gets the public key and the address of the relay, not the network address of the device.
pub async fn open(key: SecretKey, alpn: &[u8], local: Option<&Path>) -> Result<Endpoint> {
    let failed = |_| Error::new("network", "the connection to other devices did not start");
    let Some(directory) = local else {
        let builder = Endpoint::builder(presets::N0)
            .secret_key(key)
            .alpns(vec![alpn.to_vec()]);
        return builder.bind().await.map_err(failed);
    };
    let builder = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![alpn.to_vec()])
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| Error::new("network", "this computer has no local address"))?;
    let endpoint = builder.bind().await.map_err(failed)?;
    let address = endpoint
        .bound_sockets()
        .first()
        .map(ToString::to_string)
        .unwrap_or_default();
    std::fs::create_dir_all(directory)?;
    let new = directory.join(format!("{}.new", endpoint.id()));
    std::fs::write(&new, address)?;
    std::fs::rename(new, directory.join(endpoint.id().to_string()))?;
    Ok(endpoint)
}

pub async fn connect(endpoint: &Endpoint, key: PublicKey, alpn: &[u8], local: Option<&Path>) -> Result<Connection> {
    let (address, limit) = match local {
        Some(directory) => {
            let address = std::fs::read_to_string(directory.join(key.to_string())).map_err(gone)?;
            let address = EndpointAddr::new(key).with_ip_addr(address.parse().map_err(gone)?);
            (address, Duration::from_secs(2))
        }
        None => (key.into(), Duration::from_secs(10)),
    };
    let connection = tokio::time::timeout(limit, endpoint.connect(address, alpn));
    connection.await.map_err(gone)?.map_err(gone)
}
