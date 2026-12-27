//! The commands of the terminal.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};

use paige_core::{App, Config, Error};
use serde_json::{Value, json};
use tokio::signal::unix::{SignalKind, signal};

use crate::service;
use crate::socket::{self, Core};

/// The address of the account server for a new installation. The app uses the same variable.
const SERVER: &str = match option_env!("PAIGE_SERVER") {
    Some(address) => address,
    None => "http://127.0.0.1:8787",
};

const HELP: &str = "Paige without a window, for a computer that is always on.

  paige-host sign-in <email>           Sign in. The code comes by email.
  paige-host status                    Show the account, the AI and the sync.
  paige-host ai claude                 Answer with the program `claude` of this computer.
  paige-host ai codex                  Answer with the program `codex` of this computer.
  paige-host ai anthropic <model>      Answer with the Claude API. Asks for the key.
  paige-host ai openai <url> <model>   Answer with a compatible service. Asks for the key.
  paige-host ai off                    Do not answer questions.
  paige-host devices                   Show the devices of the account.
  paige-host approve <check code>      Let a new device sync. Compare the code with the new device.
  paige-host sign-out                  Sign out and delete the data of the account on this computer.
  paige-host server [address]          Show or change the address of the account server.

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
        ["sign-in", _] | ["status" | "devices" | "sign-out" | "server"] | ["server" | "approve", _] => {}
        ["ai", "claude" | "codex" | "off"] | ["ai", "anthropic", _] | ["ai", "openai", _, _] => {}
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
        ["sign-in", email] => sign_in(core, email).await,
        ["status"] => status(core).await,
        ["ai", rest @ ..] => ai(core, rest).await,
        ["devices"] => devices(core).await,
        ["approve", code] => approve(core, code).await,
        ["sign-out"] => {
            core.call("account.signOut", Value::Null).await?;
            println!("Signed out.");
            Ok(())
        }
        ["server", rest @ ..] => {
            let reply = core.call("account.server", json!({ "url": rest.first() })).await?;
            println!("{}", text(&reply, "url"));
            Ok(())
        }
        _ => Err(Error::new("usage", "wrong arguments")),
    }
}

async fn sign_in(core: &Core, email: &str) -> Result<(), Error> {
    core.call("account.requestCode", json!({ "email": email })).await?;
    let code = ask("The code from the email: ")?;
    core.call("account.signIn", json!({ "email": email, "code": code }))
        .await?;
    status(core).await
}

async fn status(core: &Core) -> Result<(), Error> {
    let running = matches!(core, Core::Service(_));
    println!("Service: {}", if running { "running" } else { "not running" });
    let account = core.call("account.state", Value::Null).await?;
    if account["status"] != "signedIn" {
        println!("Account: signed out");
        return Ok(());
    }
    println!("Account: {}", text(&account, "email"));
    if account["approved"] == false {
        println!(
            "This computer waits for approval. Its check code is {}.",
            check_code(text(&account, "deviceId"))
        );
        println!("Approve it on a computer that is already in the account.");
    }
    let sources = core.call("ai.sources", Value::Null).await?;
    println!("AI: {}", source_name(&sources));
    let sync = core.call("sync.state", Value::Null).await?;
    match sync["errorCode"].as_str() {
        Some(code) => println!("Sync: {} ({code})", text(&sync, "status")),
        None => println!("Sync: {}", text(&sync, "status")),
    }
    Ok(())
}

fn source_name(sources: &Value) -> String {
    let selected = &sources["selected"];
    let kind = text(selected, "type");
    match kind {
        "" => "off".into(),
        "claude" | "codex" if sources[kind] == false => format!("{kind}, but this program is not installed"),
        "claude" | "codex" => kind.into(),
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
        _ => ask_key()?,
    };
    core.call("ai.select", json!({ "source": source, "key": key })).await?;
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
    let devices = core.call("account.devices", Value::Null).await?;
    for device in devices.as_array().into_iter().flatten() {
        let state = match (&device["current"], &device["approved"], &device["online"]) {
            (Value::Bool(true), ..) => "this computer",
            (_, Value::Bool(false), _) => "waits for approval",
            (.., Value::Bool(true)) => "online",
            _ => "offline",
        };
        println!(
            "{}  {}  ({state})",
            check_code(text(device, "id")),
            clean(text(device, "name"))
        );
    }
    Ok(())
}

async fn approve(core: &Core, code: &str) -> Result<(), Error> {
    let devices = core.call("account.devices", Value::Null).await?;
    let waiting: Vec<&Value> = devices
        .as_array()
        .into_iter()
        .flatten()
        .filter(|device| device["approved"] == false && same_code(text(device, "id"), code))
        .collect();
    let [device] = waiting[..] else {
        return Err(Error::new("noDevice", "no waiting device has this check code"));
    };
    core.call("account.approve", json!({ "deviceId": device["id"] }))
        .await?;
    println!("Approved: {}", clean(text(device, "name")));
    Ok(())
}

/// Runs until systemd or the user stops it.
async fn serve(data: &Path) -> Result<(), Error> {
    let owner = open(data)?;
    let app = &owner.app;
    let mut stop = signal(SignalKind::terminate())?;
    socket::listen(app)?;
    // The first command starts the sync.
    let account = app.call("account.state", Value::Null).await?;
    println!("ready");
    if account["status"] != "signedIn" {
        println!("Nobody is signed in. Run: paige-host sign-in <email>");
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
    // The directory has the session and the keys, so only this user can open it.
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(data)?;
    std::fs::set_permissions(data, std::fs::Permissions::from_mode(0o700))?;
    let lock = paige_core::lock_data(data)?;
    let app = App::new(Config {
        data: data.into(),
        server: SERVER.into(),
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

/// The same code as on the page of the other device, for example `1A2B 3C4D`.
fn check_code(id: &str) -> String {
    let code = id.get(..8).unwrap_or(id).to_uppercase();
    match code.split_at_checked(4) {
        Some((first, second)) => format!("{first} {second}"),
        None => code,
    }
}

fn same_code(id: &str, code: &str) -> bool {
    let plain = |text: &str| {
        text.chars()
            .filter(|c| !matches!(c, ' ' | '-'))
            .collect::<String>()
            .to_uppercase()
    };
    plain(&check_code(id)) == plain(code)
}

/// A sentence for the user.
pub fn explain(error: &Error) -> String {
    let text = match error.code {
        "usage" => return format!("These arguments are wrong.\n\n{HELP}"),
        "inUse" => {
            "Another Paige on this computer uses the same data. Close it, or set PAIGE_HOST_DATA to another directory."
        }
        "badEmail" => "The email address is wrong.",
        "wrongCode" => "The code is wrong. Run the command again.",
        "codeExpired" => "The code is too old. Run the command again.",
        "tooSoon" | "notYet" => "A code was sent a moment ago. Wait one minute and try again.",
        "tooMany" => "There were too many attempts. Try again later.",
        "tooManyDevices" => "The account has too many devices. Remove one on another device.",
        "mailFailed" => "The email was not sent. Try again later.",
        "network" => "The service does not answer. Check the network and the address.",
        "badAddress" => {
            "The address is wrong. It must start with https://. A server in the local network can use http://."
        }
        "signedOut" => "Nobody is signed in. Run: paige-host sign-in <email>",
        "signedIn" => "An account is already open. Run first: paige-host sign-out",
        "notApproved" => "This computer waits for approval, so it cannot approve another device.",
        "noDevice" => "No waiting device has this check code. Run: paige-host devices",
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
    fn the_check_code_is_the_code_of_the_interface() {
        assert_eq!(check_code("1a2b3c4d5e6f"), "1A2B 3C4D");
        for good in ["1A2B 3C4D", "1a2b3c4d", "1a2b-3c4d"] {
            assert!(same_code("1a2b3c4d5e6f", good));
        }
        for bad in ["", "1a2b", "1a2b3c4d5e6f"] {
            assert!(!same_code("1a2b3c4d5e6f", bad));
        }
    }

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
        assert_eq!(
            core.call("account.state", Value::Null).await.unwrap()["status"],
            "signedOut"
        );
        assert_eq!(
            core.call("account.devices", Value::Null).await.unwrap_err().code,
            "signedOut"
        );
        assert_eq!(
            core.call("no.such", Value::Null).await.unwrap_err().code,
            "unknownCommand"
        );
        let second = tokio::task::spawn_blocking(move || open(&data)).await.unwrap();
        assert_eq!(second.err().unwrap().code, "inUse");
    }
}
