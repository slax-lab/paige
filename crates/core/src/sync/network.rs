//! The endpoint of this device. In tests the devices find each other through a directory on this computer.

use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use iroh::endpoint::{Builder, Connection, presets};
use iroh::{Endpoint, EndpointAddr, PublicKey, SecretKey, TransportAddr};
use iroh_base::CustomAddr;

use super::protocol::gone;
use super::syncthing::{BackupLast, Syncthing};
use crate::{Error, Result};

/// How long the usual ways have before the backup starts too.
const HEAD_START: Duration = Duration::from_secs(3);

/// Finds a device through the public lookup service, and connects directly or through a relay.
/// The lookup service gets the public key and the address of the relay, not the network address of the device.
/// With `backup`, the endpoint can also use a relay of Syncthing.
pub async fn open(key: SecretKey, alpn: &[u8], local: Option<&Path>, backup: Option<Syncthing>) -> Result<Endpoint> {
    let failed = |_| Error::new("network", "the connection to other devices did not start");
    let with_backup = |builder: Builder| match backup {
        Some(backup) => builder
            .add_custom_transport(Arc::new(backup))
            .path_selector(Arc::new(BackupLast)),
        None => builder,
    };
    let Some(directory) = local else {
        let builder = Endpoint::builder(presets::N0)
            .secret_key(key)
            .alpns(vec![alpn.to_vec()]);
        return with_backup(builder).bind().await.map_err(failed);
    };
    let builder = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![alpn.to_vec()])
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| Error::new("network", "this computer has no local address"))?;
    let endpoint = with_backup(builder).bind().await.map_err(failed)?;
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

/// Connects in the usual ways. If they fail or need long, this also tries the backup, and the first one wins.
pub async fn connect(
    endpoint: &Endpoint,
    key: PublicKey,
    alpn: &[u8],
    local: Option<&Path>,
    backup: Option<CustomAddr>,
) -> Result<Connection> {
    let usual = connect_usual(endpoint, key, alpn, local);
    let Some(backup) = backup else { return usual.await };
    tokio::pin!(usual);
    let mut error = None;
    match tokio::time::timeout(HEAD_START, &mut usual).await {
        Ok(Ok(connection)) => return Ok(connection),
        Ok(Err(failure)) => error = Some(failure),
        Err(_) => {}
    }
    let address = EndpointAddr::from_parts(key, [TransportAddr::Custom(backup)]);
    let backup = tokio::time::timeout(Duration::from_secs(10), endpoint.connect(address, alpn));
    tokio::pin!(backup);
    let mut has_backup = true;
    loop {
        tokio::select! {
            result = &mut usual, if error.is_none() => match result {
                Err(failure) if has_backup => error = Some(failure),
                result => return result,
            },
            result = &mut backup, if has_backup => match (result, error.take()) {
                (Ok(Ok(connection)), _) => return Ok(connection),
                (_, Some(error)) => return Err(error),
                (_, None) => has_backup = false,
            },
        }
    }
}

async fn connect_usual(endpoint: &Endpoint, key: PublicKey, alpn: &[u8], local: Option<&Path>) -> Result<Connection> {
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
