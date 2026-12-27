//! Lets systemd start `paige-host run` with the computer. The service belongs to the user, not to the system.

use std::path::{Path, PathBuf};
use std::process::Command;

use paige_core::Error;

const UNIT: &str = "paige-host.service";

/// The text of the unit. systemd reads `%` and `$` in a path as its own signs.
fn unit(program: &Path, data: &Path) -> String {
    let quote = |text: String| {
        let text = text.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%");
        format!("\"{text}\"")
    };
    let program = quote(program.display().to_string().replace('$', "$$"));
    let data = quote(format!("PAIGE_HOST_DATA={}", data.display()));
    format!(
        "[Unit]
Description=Paige without a window
StartLimitIntervalSec=0

[Service]
ExecStart={program} run
Environment={data}
Restart=always
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
"
    )
}

fn file() -> Result<PathBuf, Error> {
    let base = match std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        Some(directory) => PathBuf::from(directory),
        None => crate::commands::home()?.join(".config"),
    };
    Ok(base.join("systemd/user").join(UNIT))
}

fn system(program: &str, args: &[&str]) -> bool {
    Command::new(program)
        .args(args)
        .status()
        .is_ok_and(|status| status.success())
}

fn systemctl(args: &[&str]) -> Result<(), Error> {
    if system("systemctl", &[&["--user"], args].concat()) {
        return Ok(());
    }
    Err(Error::new("noSystemd", "systemd did not accept the service"))
}

fn linux() -> Result<(), Error> {
    if cfg!(target_os = "linux") {
        return Ok(());
    }
    Err(Error::new("noSystemd", "this computer has no systemd"))
}

pub fn install(data: &Path) -> Result<(), Error> {
    linux()?;
    let file = file()?;
    if let Some(directory) = file.parent() {
        std::fs::create_dir_all(directory)?;
    }
    std::fs::write(&file, unit(&std::env::current_exe()?, data))?;
    systemctl(&["daemon-reload"])?;
    systemctl(&["enable", UNIT])?;
    // Also after an update of the program.
    systemctl(&["restart", UNIT])?;
    println!("The service runs. It starts again after a crash.");
    // Without this, systemd starts the services of a user only at the login.
    if system("loginctl", &["enable-linger"]) {
        println!("It also starts with the computer, before anyone logs in.");
    } else {
        println!("It does not start with the computer yet. Run this command one time:");
        println!("  sudo loginctl enable-linger \"$USER\"");
    }
    Ok(())
}

pub fn uninstall() -> Result<(), Error> {
    linux()?;
    let file = file()?;
    if file.exists() {
        systemctl(&["disable", "--now", UNIT])?;
        std::fs::remove_file(file)?;
        systemctl(&["daemon-reload"])?;
    }
    println!("The service is removed. The data and the account stay on this computer.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_cannot_change_the_unit() {
        let text = unit(Path::new("/opt/my $x 100%/paige-host"), Path::new("/data/a \"b\""));
        assert!(text.contains("ExecStart=\"/opt/my $$x 100%%/paige-host\" run\n"));
        assert!(text.contains("Environment=\"PAIGE_HOST_DATA=/data/a \\\"b\\\"\"\n"));
        assert!(text.contains("Restart=always\n"));
    }
}
