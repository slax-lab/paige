//! The setting "start at login". The system keeps it, so there is no copy in the data of the app.

use std::path::Path;

use auto_launch::{AutoLaunch, AutoLaunchBuilder, LinuxLaunchMode, MacOSLaunchMode, WindowsEnableMode};
use paige_core::Error;

/// The system starts the app with this argument. The app then opens no window.
const HIDDEN: &str = "--hidden";
const SHOW: &str = "show-window";

pub fn is_hidden(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().skip(1).any(|arg| arg == HIDDEN)
}

/// The restart after an update repeats the arguments of this process. The user clicked a button, so the window must
/// come back also when the system started this process without one. The file `show-window` tells the next process.
pub fn show_next(data: &Path, show: bool) {
    let file = data.join(SHOW);
    let _ = if show {
        std::fs::write(file, "")
    } else {
        std::fs::remove_file(file)
    };
}

/// Whether this process opens its window. Reads the mark of `show_next` one time.
pub fn opens_window(data: &Path, args: impl IntoIterator<Item = String>) -> bool {
    std::fs::remove_file(data.join(SHOW)).is_ok() || !is_hidden(args)
}

pub fn get() -> bool {
    entry()
        .and_then(|entry| entry.is_enabled().map_err(failed))
        .unwrap_or(false)
}

pub fn set(on: bool) -> Result<(), Error> {
    let entry = entry()?;
    if on { entry.enable() } else { entry.disable() }.map_err(failed)
}

fn entry() -> Result<AutoLaunch, Error> {
    let exe = std::env::current_exe()?;
    AutoLaunchBuilder::new()
        .set_app_name("Paige")
        .set_app_path(&program(&exe, std::env::var("APPIMAGE").ok()))
        .set_args(&[HIDDEN])
        .set_macos_launch_mode(MacOSLaunchMode::LaunchAgent)
        .set_linux_launch_mode(LinuxLaunchMode::XdgAutostart)
        .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
        .build()
        .map_err(failed)
}

/// The program that stays at its place after an update and after a restart of the computer.
fn program(exe: &Path, app_image: Option<String>) -> String {
    if let Some(file) = app_image {
        // The program itself is in a directory that exists only while the AppImage runs.
        return file;
    }
    if exe.starts_with("/nix/store") {
        // Each version has another path, and the program needs the script around it.
        return "paige".into();
    }
    exe.to_string_lossy().into_owned()
}

/// Does not include the text of the error, because it can contain a path of the user.
fn failed(_: auto_launch::Error) -> Error {
    Error::new("startup", "the system did not change the start at login")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_the_program_that_stays() {
        let installed = Path::new("/usr/bin/paige");
        assert_eq!(program(installed, None), "/usr/bin/paige");
        let mounted = Path::new("/tmp/.mount_Paige/usr/bin/paige");
        assert_eq!(
            program(mounted, Some("/home/a/Paige.AppImage".into())),
            "/home/a/Paige.AppImage"
        );
        assert_eq!(
            program(Path::new("/nix/store/abc-paige/bin/.paige-wrapped"), None),
            "paige"
        );
    }

    #[test]
    fn an_update_shows_the_window_one_time() {
        let data = tempfile::tempdir().unwrap();
        let hidden = || ["paige", HIDDEN].map(String::from);
        assert!(!opens_window(data.path(), hidden()));
        show_next(data.path(), true);
        assert!(opens_window(data.path(), hidden()));
        assert!(!opens_window(data.path(), hidden()));
        show_next(data.path(), true);
        show_next(data.path(), false);
        assert!(!opens_window(data.path(), hidden()));
    }

    #[test]
    fn only_the_argument_hides_the_window() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        assert!(is_hidden(args(&["paige", "--hidden"])));
        assert!(!is_hidden(args(&["paige", "/books/--hidden.epub"])));
        assert!(!is_hidden(args(&["--hidden"])));
    }
}
