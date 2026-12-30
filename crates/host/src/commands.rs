//! The commands of the terminal.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};

use paige_core::{App, Config, Error};
use serde_json::{Value, json};
use tokio::signal::unix::{SignalKind, signal};

use crate::service;
use crate::socket::{self, Core};

const HELP: &str = "Paige without a window, for a computer that is always on.

  paige-host connect                   Show a code. Type it on your other device to connect the two.
  paige-host connect <code>            Connect to the device that shows this code.
  paige-host devices                   Show the connected devices.
  paige-host remove <ID>               Remove a device. `paige-host devices` shows its ID.
  paige-host leave                     Disconnect this computer. The books and notes stay here.
  paige-host status                    Show the devices, the AI and the sync.
  paige-host relay <address>           Wait at a relay of Syncthing for the time when the usual ways fail.
  paige-host relay off                 Do not use a backup relay.
  paige-host ai claude                 Answer with the program `claude` of this computer.
  paige-host ai codex                  Answer with the program `codex` of this computer.
  paige-host ai agy                    Answer with the program `agy` of this computer (Google Antigravity).
  paige-host ai anthropic <model>      Answer with the Claude API. Asks for the key.
  paige-host ai openai <url> <model>   Answer with a compatible service. Asks for the key.
  paige-host ai off                    Do not answer questions.

  paige-host install                   Start with the computer (Linux with systemd).
  paige-host uninstall                 Do not start with the computer any more.
  paige-host run                       Run in this terminal until Ctrl+C.

The data is in ~/.local/share/paige-host. PAIGE_HOST_DATA sets another directory.";

pub async fn run(args: &[&str]) -> Result<(), Error> {
    match args {
        [] | ["help" | "--help" | "-h"] => {
            println!("{HELP}");
            return Ok(());
        }
        ["--version"] => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        ["install"] => return service::install(&data()?),
        ["uninstall"] => return service::uninstall(),
        ["run"] => return serve(&data()?).await,
        ["connect" | "status" | "devices" | "leave"] | ["connect" | "remove" | "relay", _] => {}
        ["ai", "claude" | "codex" | "agy" | "off"] | ["ai", "anthropic", _] | ["ai", "openai", _, _] => {}
        _ => return Err(Error::new("usage", "wrong arguments")),
    }
    let data = data()?;
    let core = match Core::service(&data).await {
        Some(service) => service,
        None => Core::Here(open(&data)?),
    };
    let result = command(&core, args).await;
    core.close().await;
    result
}

async fn command(core: &Core, args: &[&str]) -> Result<(), Error> {
    match args {
        ["connect"] => show_code(core).await,
        ["connect", code] => join(core, code).await,
        ["status"] => status(core).await,
        ["ai", rest @ ..] => ai(core, rest).await,
        ["devices"] => devices(core).await,
        ["remove", id] => remove(core, id).await,
        ["leave"] => leave(core).await,
        ["relay", address] => relay(core, address).await,
        _ => Err(Error::new("usage", "wrong arguments")),
    }
}

async fn show_code(core: &Core) -> Result<(), Error> {
    let shown = core.call("devices.showCode", Value::Null).await?;
    let code = text(&shown, "code");
    let (first, second) = code.split_at_checked(4).unwrap_or((code, ""));
    println!(
        "On your other device, open Paige, then Settings, then \"Devices and sync\", then \"Connect a device\", and type:\n\n    {first} {second}\n"
    );
    println!(
        "The code is good for 5 minutes and for one device. Connect only your own devices: they share all books and notes."
    );
    let device = tokio::select! {
        device = core.call("devices.waitForDevice", Value::Null) => device?,
        _ = tokio::signal::ctrl_c() => {
            core.call("devices.hideCode", Value::Null).await?;
            return Err(Error::new("codeEnded", "the user stopped"));
        }
    };
    println!("Connected: {}", clean(text(&device, "name")));
    Ok(())
}

async fn join(core: &Core, code: &str) -> Result<(), Error> {
    let device = core.call("devices.join", json!({ "code": code })).await?;
    println!("Connected: {}", clean(text(&device, "name")));
    Ok(())
}

async fn list(core: &Core) -> Result<Vec<Value>, Error> {
    let devices = core.call("devices.list", Value::Null).await?;
    Ok(devices.as_array().cloned().unwrap_or_default())
}

async fn status(core: &Core) -> Result<(), Error> {
    let running = matches!(core, Core::Service(_));
    println!("Service: {}", if running { "running" } else { "not running" });
    match list(core).await?.len().saturating_sub(1) {
        0 => println!("Devices: none. Run: paige-host connect"),
        others => println!("Devices: {others} besides this computer"),
    }
    let sources = core.call("ai.sources", Value::Null).await?;
    println!("AI: {}", source_name(&sources));
    let sync = core.call("sync.state", Value::Null).await?;
    match sync["errorCode"].as_str() {
        Some(code) => println!("Sync: {} ({code})", text(&sync, "status")),
        None => println!("Sync: {}", text(&sync, "status")),
    }
    let relay = core.call("devices.relay", Value::Null).await?;
    println!("Backup relay: {}", text(&relay, "status"));
    Ok(())
}

fn source_name(sources: &Value) -> String {
    let selected = &sources["selected"];
    let kind = text(selected, "type");
    match kind {
        "" => "off".into(),
        "claude" | "codex" | "agy" if sources[kind] == false => format!("{kind}, but this program is not installed"),
        "claude" | "codex" | "agy" => kind.into(),
        _ => format!("{kind} {}", text(selected, "model")),
    }
}

async fn ai(core: &Core, args: &[&str]) -> Result<(), Error> {
    let source = match args {
        ["off"] => Value::Null,
        ["anthropic", model] => json!({ "type": "anthropic", "model": model }),
        ["openai", url, model] => json!({ "type": "openai", "baseUrl": url, "model": model }),
        [program] => json!({ "type": program }),
        _ => return Err(Error::new("usage", "wrong arguments")),
    };
    let key = match args.len() {
        1 => String::new(),
        _ => {
            println!("Your other connected devices also get the service, the model and the key.");
            ask_key()?
        }
    };
    core.call("ai.select", json!({ "source": source, "key": key, "share": true }))
        .await?;
    if source.is_null() {
        println!("This computer does not answer questions any more.");
        return Ok(());
    }
    println!("Saved. A short test question follows.");
    let reply = core.call("ai.test", Value::Null).await?;
    println!("{} answers.", text(&reply, "name"));
    Ok(())
}

async fn devices(core: &Core) -> Result<(), Error> {
    for device in list(core).await? {
        let state = match (&device["current"], &device["online"]) {
            (Value::Bool(true), _) => "this computer",
            (_, Value::Bool(true)) => "online",
            _ => "offline",
        };
        println!(
            "{}  {}  ({state})",
            short(text(&device, "id")),
            clean(text(&device, "name"))
        );
    }
    Ok(())
}

async fn remove(core: &Core, id: &str) -> Result<(), Error> {
    let devices = list(core).await?;
    let mut found = devices
        .iter()
        .filter(|device| device["current"] == false && short(text(device, "id")) == id);
    let (Some(device), None) = (found.next(), found.next()) else {
        return Err(Error::new("notFound", "no device has this ID"));
    };
    core.call("devices.remove", json!({ "deviceId": device["id"] })).await?;
    println!("Removed: {}", clean(text(device, "name")));
    Ok(())
}

async fn relay(core: &Core, address: &str) -> Result<(), Error> {
    let address = Some(address).filter(|address| *address != "off");
    core.call("devices.setRelay", json!({ "address": address })).await?;
    match address {
        Some(_) => {
            println!("Saved. `paige-host status` shows if the relay is ready. The other devices get it by themselves.")
        }
        None => println!("The backup relay is off."),
    }
    Ok(())
}

async fn leave(core: &Core) -> Result<(), Error> {
    let devices = list(core).await?;
    let own = devices.iter().find(|device| device["current"] == true);
    if devices.len() > 1 {
        core.call("devices.remove", json!({ "deviceId": own.map(|own| &own["id"]) }))
            .await?;
    }
    println!("This computer is not connected to other devices any more.");
    Ok(())
}

/// Runs until systemd or the user stops it.
async fn serve(data: &Path) -> Result<(), Error> {
    let owner = open(data)?;
    let app = &owner.app;
    let mut stop = signal(SignalKind::terminate())?;
    socket::listen(app)?;
    // The first command starts the sync.
    let devices = app.call("devices.list", Value::Null).await?;
    println!("ready");
    if devices.as_array().is_none_or(|devices| devices.len() < 2) {
        println!("No other device is connected. Run: paige-host connect");
    }
    tokio::select! {
        _ = stop.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    socket::close(app).await;
    Ok(())
}

/// The app with its data. The lock lives as long as this value.
pub struct Owner {
    pub app: App,
    _lock: Option<std::fs::File>,
}

fn open(data: &Path) -> Result<Owner, Error> {
    // The directory has the keys, so only this user can open it.
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(data)?;
    std::fs::set_permissions(data, std::fs::Permissions::from_mode(0o700))?;
    let lock = paige_core::lock_data(data)?;
    let app = App::new(Config {
        data: data.into(),
        device_name: gethostname::gethostname().to_string_lossy().into_owned(),
        computer: true,
        // The key store of the system opens only after a login on the desktop.
        key_store: false,
    })?;
    app.log().catch_panics();
    // The browser tests connect this program with their devices. The released program does not have this.
    #[cfg(debug_assertions)]
    if let Some(peers) = std::env::var_os("PAIGE_LOCAL_PEERS") {
        app.use_stand_ins(paige_core::StandIns {
            network: Some(peers.into()),
            programs: std::env::var_os("PAIGE_PROGRAMS").map(Into::into),
            ..Default::default()
        });
    }
    Ok(Owner { app, _lock: lock })
}

pub fn home() -> Result<PathBuf, Error> {
    std::env::home_dir().ok_or_else(|| Error::new("storage", "this user has no home directory"))
}

fn data() -> Result<PathBuf, Error> {
    let directory = |name| {
        std::env::var_os(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    if let Some(data) = directory("PAIGE_HOST_DATA") {
        // The service starts in another directory.
        return Ok(std::path::absolute(data)?);
    }
    let base = match directory("XDG_DATA_HOME") {
        Some(base) => base,
        None => home()?.join(".local/share"),
    };
    Ok(base.join("paige-host"))
}

fn ask(question: &str) -> Result<String, Error> {
    print!("{question}");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(line.trim().into())
}

/// Hides the key while the user types it. A key in the arguments would be in the history of the shell.
fn ask_key() -> Result<String, Error> {
    let echo = |on: &str| {
        let _ = std::process::Command::new("stty")
            .arg(on)
            .stderr(std::process::Stdio::null())
            .status();
    };
    echo("-echo");
    let key = ask("The API key (empty keeps the saved key): ");
    echo("echo");
    println!();
    key
}

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

/// Another device chooses its name. Control characters could change the terminal.
fn clean(name: &str) -> String {
    name.chars().filter(|c| !c.is_control()).collect()
}

/// The start of an ID is enough to find a device in the list.
fn short(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// A sentence for the user.
pub fn explain(error: &Error) -> String {
    let text = match error.code {
        "usage" => return format!("These arguments are wrong.\n\n{HELP}"),
        "inUse" => {
            "Another Paige on this computer uses the same data. Close it, or set PAIGE_HOST_DATA to another directory."
        }
        "wrongCode" => "The code is wrong. It has 8 digits.",
        "noDevice" => "No device shows this code now. Check the digits and the network. Then get a new code.",
        "codeEnded" => "The code is not good any more. Run the command again to get a new one.",
        "sameDevice" => "This computer shows this code. Type it on the other device.",
        "otherRemoved" => "The other device was removed before. Disconnect it there, then connect it again.",
        "deviceOffline" => "The connection ended too early. Get a new code and try again.",
        "network" => "There is no connection. Check the network.",
        "notFound" => "No other device has this ID. Run: paige-host devices",
        "badRelay" => "This is not the address of a Syncthing relay. It starts with relay:// and has an id.",
        "noDevices" => "Connect another device first. Run: paige-host connect",
        "closed" => "The data did not open. Look into the file logs/paige.log in the data directory.",
        "noSystemd" => {
            "systemd did not accept the service. Use a login of this user with systemd, or start `paige-host run` in another way."
        }
        "deviceVersion" => "Another device has a different version of Paige. Update all devices.",
        _ => return format!("It did not work: {error}"),
    };
    text.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_cannot_change_the_terminal() {
        assert_eq!(clean("手机\u{1b}[2J\n"), "手机[2J");
    }

    #[tokio::test]
    async fn the_service_answers_commands_and_owns_the_data() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().join("data");
        let owner = open(&data).unwrap();
        assert_eq!(std::fs::metadata(&data).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(Core::service(&data).await.is_none());
        socket::listen(&owner.app).unwrap();
        let core = Core::service(&data).await.unwrap();
        assert_eq!(list(&core).await.unwrap().len(), 1);
        assert_eq!(
            core.call("no.such", Value::Null).await.unwrap_err().code,
            "unknownCommand"
        );
        let second = tokio::task::spawn_blocking(move || open(&data)).await.unwrap();
        assert_eq!(second.err().unwrap().code, "inUse");
    }
}
