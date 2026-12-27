//! The updates of the app on a computer. GitHub Releases has the packages and their list `latest.json`.
//! The updater plugin checks the signature and the signed version of each package.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use paige_core::{App, Error};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

type Failure = Box<dyn std::error::Error + Send + Sync>;

const PAUSE: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    #[default]
    None,
    /// The new version is on this computer. It needs only a restart or the consent of the user.
    Ready,
    Installing,
    Failed,
}

#[derive(Default)]
struct State {
    status: Status,
    version: Option<String>,
    /// The package that waits for the user. Not set if the new version is already installed.
    // debt: the package stays in memory, about 30 MB. Move it to the cache directory if packages become much larger.
    package: Option<(Update, Vec<u8>)>,
}

#[derive(Default)]
pub struct Updates(Mutex<State>);

impl Updates {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// The value of the command `shell.update` and of the event `update.changed`.
    fn value(&self) -> Value {
        let state = self.state();
        json!({ "status": state.status, "version": state.version })
    }

    /// `false` if this version is already here, or while an installation runs.
    fn wants(&self, version: &str) -> bool {
        let state = self.state();
        state.status != Status::Installing && state.version.as_deref() != Some(version)
    }

    /// `package` is not set if the version is already installed. A running installation keeps its state.
    fn ready(&self, version: String, package: Option<(Update, Vec<u8>)>) {
        let mut state = self.state();
        if state.status != Status::Installing {
            *state = State {
                status: Status::Ready,
                version: Some(version),
                package,
            };
        }
    }

    /// Returns `false` if there is nothing to install or if an installation runs.
    fn begin(&self) -> bool {
        let mut state = self.state();
        let can = matches!(state.status, Status::Ready | Status::Failed);
        if can {
            state.status = Status::Installing;
        }
        can
    }
}

/// Only an installed package can replace itself. Nix, a phone and a build of a developer cannot.
fn can_update(bundle: Option<BundleType>, exe: &Path) -> bool {
    match bundle {
        Some(BundleType::App) => exe
            .parent()
            .is_some_and(|directory| directory.ends_with("Contents/MacOS")),
        Some(BundleType::Deb | BundleType::Rpm) => !exe.starts_with("/nix/store"),
        Some(BundleType::AppImage | BundleType::Nsis) => true,
        _ => false,
    }
}

/// Some systems replace the app without a question and without an end of the running app.
fn is_silent(bundle: Option<BundleType>, exe: &Path) -> bool {
    match bundle {
        Some(BundleType::AppImage) => true,
        // Without these permissions, macOS asks for the password of an administrator.
        Some(BundleType::App) => {
            let app = exe.ancestors().nth(3);
            let places = [app, app.and_then(Path::parent)];
            places
                .into_iter()
                .all(|place| place.is_some_and(|place| tempfile::tempfile_in(place).is_ok()))
        }
        _ => false,
    }
}

/// Looks for a new version now and every 6 hours. A test must not use the network.
pub fn start(handle: &AppHandle) {
    handle.manage(Updates::default());
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if crate::test_data().is_some() || tauri::is_dev() || !can_update(bundle_type(), &exe) {
        return;
    }
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            // Without a network, the next check tries again. The user did not ask for this check, so there is no message.
            if let Err(error) = check(&handle, &exe).await {
                failed(&handle, "update check", error.as_ref());
            }
            tokio::time::sleep(PAUSE).await;
        }
    });
}

async fn check(handle: &AppHandle, exe: &Path) -> Result<(), Failure> {
    let updates = handle.state::<Updates>();
    let updater = handle.updater_builder().timeout(Duration::from_secs(30)).build()?;
    let Some(mut update) = updater.check().await? else {
        return Ok(());
    };
    if !updates.wants(&update.version) {
        return Ok(());
    }
    update.timeout = Some(Duration::from_secs(30 * 60));
    let bytes = update.download(|_, _| {}, || {}).await?;
    let version = update.version.clone();
    let silent = is_silent(bundle_type(), exe);
    let task = handle.clone();
    let package = tauri::async_runtime::spawn_blocking(move || {
        // If the silent way fails, the user can start the installation and see its result.
        let installed = silent
            && update
                .install(&bytes)
                .inspect_err(|error| failed(&task, "silent update", error))
                .is_ok();
        (!installed).then_some((update, bytes))
    })
    .await?;
    updates.ready(version, package);
    changed(handle);
    Ok(())
}

/// Writes the reason to the log. The user sees only that the update failed.
fn failed(handle: &AppHandle, what: &str, error: &dyn std::error::Error) {
    let error = Error::new("updateFailed", error.to_string());
    handle.state::<App>().log().failure(what, &error);
}

fn changed(handle: &AppHandle) {
    let data = handle.state::<Updates>().value();
    let _ = handle.emit("core", json!({ "name": "update.changed", "data": data }));
}

/// The command `shell.update`.
pub fn state(handle: &AppHandle) -> Value {
    handle.state::<Updates>().value()
}

/// The command `shell.installUpdate`. It installs the waiting package and starts the app again.
pub fn install(handle: &AppHandle) -> Result<Value, Error> {
    let updates = handle.state::<Updates>();
    if !updates.begin() {
        return Err(Error::new("noUpdate", "no update waits for its installation"));
    }
    changed(handle);
    let task = handle.clone();
    // The system can wait for a password, so this must not stop a thread of the runtime.
    std::thread::spawn(move || {
        let updates = task.state::<Updates>();
        let package = updates.state().package.clone();
        let data = crate::data_directory(&task).unwrap_or_default();
        // Before the installation, because on Windows this process ends there.
        crate::startup::show_next(&data, true);
        let result = match package {
            None => Ok(true),
            Some((update, bytes)) => install_package(&update, &bytes),
        };
        match result {
            Ok(true) => return task.request_restart(),
            Ok(false) => updates.state().status = Status::Ready,
            Err(error) => {
                failed(&task, "update", error.as_ref());
                updates.state().status = Status::Failed;
            }
        }
        crate::startup::show_next(&data, false);
        changed(&task);
    });
    Ok(updates.value())
}

/// Returns `false` if the user cancels. On Windows, the app ends here and the installer starts it again.
fn install_package(update: &Update, bytes: &[u8]) -> Result<bool, Failure> {
    #[cfg(target_os = "linux")]
    match bundle_type() {
        Some(BundleType::Deb) => return linux::install("/usr/bin/dpkg", "-i", update, bytes),
        Some(BundleType::Rpm) => return linux::install("/usr/bin/rpm", "-U", update, bytes),
        _ => {}
    }
    update.install(bytes)?;
    Ok(true)
}

/// The plugin asks for the password two more times after the user cancels. This module asks one time.
#[cfg(target_os = "linux")]
mod linux {
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    use tauri_plugin_updater::Update;

    use super::Failure;

    pub fn install(program: &str, option: &str, update: &Update, bytes: &[u8]) -> Result<bool, Failure> {
        update.verify(bytes)?;
        // Only this user can open the directory, so nobody can change the package after the check.
        let directory = tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let file = directory.path().join("paige-update");
        std::fs::write(&file, bytes)?;
        run(Command::new("/usr/bin/pkexec").args([program, option]).arg(file))
    }

    pub fn run(command: &mut Command) -> Result<bool, Failure> {
        let status = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        match status.code() {
            Some(0) => Ok(true),
            // pkexec: the user closed the question.
            Some(126) => Ok(false),
            _ => Err("the system did not install the package".into()),
        }
    }
}

#[cfg(test)]
mod tests;
