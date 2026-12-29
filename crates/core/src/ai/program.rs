//! Finds and runs the official AI programs. A program gets an empty directory, a short list of environment
//! variables and no arguments with user content.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::OnceCell;

use crate::{App, Error, Result};

/// The longest line of output. The configuration of a program can be long.
const MAX_LINE: u64 = 4 * 1024 * 1024;
const SHELL_LIMIT: Duration = Duration::from_secs(5);

/// The program gets only these variables. An API key in the environment would change who pays for the answer.
const ENVIRONMENT: &[&str] = &[
    // Unix
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    // Windows
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "USERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "TEMP",
    "TMP",
    // The directories of the programs, and the network of the user
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// The PATH of the login shell. An app that starts from the desktop has only a short PATH.
#[derive(Default)]
pub struct LoginPath(OnceCell<Option<OsString>>);

/// Finds a program in the usual places, and then with the PATH of the login shell.
pub async fn find(app: &App, name: &str) -> Option<PathBuf> {
    if let Some(directory) = &app.stand_ins().programs {
        return first_program([directory.clone()], name);
    }
    if let Some(found) = first_program(usual_places(), name) {
        return Some(found);
    }
    let path = app.ai().login_path.0.get_or_init(login_path).await.as_ref()?;
    first_program(std::env::split_paths(path), name)
}

fn usual_places() -> Vec<PathBuf> {
    let mut places: Vec<PathBuf> = std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
        .collect();
    if let Some(home) = std::env::home_dir() {
        for name in [
            ".local/bin",
            ".claude/local",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".local/share/pnpm",
            "Library/pnpm",
            "AppData/Roaming/npm",
            "AppData/Local/pnpm",
        ] {
            places.push(home.join(name));
        }
    }
    if cfg!(unix) {
        places.extend(["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"].map(PathBuf::from));
    }
    places
}

fn first_program(places: impl IntoIterator<Item = PathBuf>, name: &str) -> Option<PathBuf> {
    // On Windows, npm also writes a shell script without an extension. Windows cannot run it.
    let names = if cfg!(windows) {
        vec![format!("{name}.exe"), format!("{name}.cmd")]
    } else {
        vec![name.to_string()]
    };
    places
        .into_iter()
        // A relative place would depend on the working directory.
        .filter(|place| place.is_absolute())
        .flat_map(|place| names.iter().map(move |name| place.join(name)).collect::<Vec<_>>())
        .find(|path| is_program(path))
}

#[cfg(unix)]
fn is_program(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|data| data.is_file() && data.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_program(path: &Path) -> bool {
    path.is_file()
}

async fn login_path() -> Option<OsString> {
    if !cfg!(unix) {
        return None;
    }
    let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into());
    shell_path(Path::new(&shell)).await
}

/// Asks a shell for its PATH. The start files of the shell can print other text or wait for input.
async fn shell_path(shell: &Path) -> Option<OsString> {
    let mut process = Process::start(shell, &["-ilc", r#"printf '\n%s\n' "paige-path:$PATH""#]).ok()?;
    process.close_input();
    let read = async {
        while let Ok(Some(line)) = process.line().await {
            if let Some(path) = line.trim_end().strip_prefix("paige-path:") {
                return Some(OsString::from(path));
            }
        }
        None
    };
    tokio::time::timeout(SHELL_LIMIT, read).await.ok()?
}

/// A running program. Dropping it stops the program and all processes that it started.
pub struct Process {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    directory: tempfile::TempDir,
}

impl Process {
    /// Starts a program in an empty directory. The input stays open until `close_input`.
    pub fn start(program: &Path, args: &[&str]) -> Result<Self> {
        Self::start_with_file(program, args, None, &[])
    }

    /// `file` is the name and the content of a file next to the working directory, for text that does not belong in
    /// the list of arguments. The program finds it at `../<name>`. A name that starts with `work/` is in the working
    /// directory.
    /// `environment` is for settings of the program that have no argument.
    pub fn start_with_file(
        program: &Path,
        args: &[&str],
        file: Option<(&str, &str)>,
        environment: &[(&str, &str)],
    ) -> Result<Self> {
        let directory = tempfile::Builder::new().prefix("paige-").tempdir()?;
        let work = directory.path().join("work");
        std::fs::create_dir(&work)?;
        if let Some((name, content)) = file {
            let path = directory.path().join(name);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(path, content)?;
        }
        let errors = std::fs::File::create(directory.path().join("errors"))?;

        // Rust finds the interpreter for a .cmd file, and escapes the arguments for it.
        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(&work)
            .env_clear()
            .envs(std::env::vars_os().filter(|(name, _)| allowed(name)))
            .env("PATH", path_for(program))
            .envs(environment.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(errors)
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);

        let mut child = command
            .spawn()
            .map_err(|error| Error::new("programFailed", format!("the program did not start: {}", error.kind())))?;
        let input = child.stdin.take();
        let output = child
            .stdout
            .take()
            .ok_or_else(|| Error::new("programFailed", "the program has no output"))?;
        Ok(Self {
            child,
            input,
            output: BufReader::new(output),
            directory,
        })
    }

    pub fn close_input(&mut self) {
        self.input = None;
    }

    /// Writes all input and reads the output at the same time, so that neither side blocks the other.
    pub fn take_input(&mut self) -> Option<ChildStdin> {
        self.input.take()
    }

    /// Writes one line. A program that already stopped shows this at the next read.
    pub async fn write_line(&mut self, line: &str) {
        if let Some(input) = &mut self.input {
            let _ = input.write_all(format!("{line}\n").as_bytes()).await;
        }
    }

    /// The next line of output, or `None` at the end.
    pub async fn line(&mut self) -> Result<Option<String>> {
        let mut line = Vec::new();
        let count = (&mut self.output).take(MAX_LINE).read_until(b'\n', &mut line).await?;
        if count as u64 == MAX_LINE {
            return Err(Error::new("programFailed", "the program wrote a line that is too long"));
        }
        Ok((count > 0).then(|| String::from_utf8_lossy(&line).into_owned()))
    }

    /// The error for a program that ended without a result. The text of the program stays out of the message.
    pub fn failure(&self) -> Error {
        let errors = std::fs::read(self.directory.path().join("errors")).unwrap_or_default();
        let errors = String::from_utf8_lossy(&errors[..errors.len().min(8192)]).to_lowercase();
        let unknown = [
            "unknown option",
            "unexpected argument",
            "unrecognized subcommand",
            "provided but not defined",
        ];
        if unknown.iter().any(|text| errors.contains(text)) {
            Error::new("programOutdated", "the program does not know an option")
        } else {
            Error::new("programFailed", "the program ended without an answer")
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // `id` is `None` after the program ended and the system forgot it.
        let Some(id) = self.child.id() else { return };
        #[cfg(unix)]
        if let Some(group) = rustix::process::Pid::from_raw(id as i32) {
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &id.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(any(unix, windows)))]
        let _ = id;
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn allowed(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|name| ENVIRONMENT.iter().any(|known| known.eq_ignore_ascii_case(name)))
}

/// A program from npm starts `node`, which is usually in the same directory.
fn path_for(program: &Path) -> OsString {
    let places = program
        .parent()
        .map(Path::to_path_buf)
        .into_iter()
        .chain(usual_places());
    std::env::join_paths(places).unwrap_or_default()
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn script(directory: &Path, name: &str, body: &str) -> PathBuf {
        let path = directory.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn finds_only_files_that_can_run() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::create_dir_all(a.join("codex")).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("claude"), "").unwrap();
        let expected = script(&b, "claude", "");
        assert_eq!(first_program([a.clone(), b.clone()], "claude"), Some(expected));
        assert_eq!(first_program([a, b, "relative".into()], "codex"), None);
    }

    #[tokio::test]
    async fn reads_the_path_of_a_noisy_shell() {
        let dir = tempfile::tempdir().unwrap();
        let shell = script(dir.path(), "shell", "echo Welcome\nPATH=/one:/two\nshift\neval \"$1\"");
        assert_eq!(shell_path(&shell).await, Some("/one:/two".into()));
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_wait_for_a_shell_that_hangs() {
        let dir = tempfile::tempdir().unwrap();
        let shell = script(dir.path(), "shell", "sleep 600");
        assert_eq!(shell_path(&shell).await, None);
    }

    #[test]
    fn keys_in_the_environment_do_not_reach_the_program() {
        assert!(allowed(OsStr::new("HOME")) && allowed(OsStr::new("https_proxy")));
        for name in [
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "CLAUDECODE",
            "PATH",
            "NODE_OPTIONS",
        ] {
            assert!(!allowed(OsStr::new(name)), "{name}");
        }
    }

    #[tokio::test]
    async fn stops_the_processes_that_the_program_started() {
        let dir = tempfile::tempdir().unwrap();
        // The write end of the pipe stays open while the second process lives.
        let program = script(dir.path(), "program", "sleep 600 &\necho $!\nwait");
        let mut process = Process::start(&program, &[]).unwrap();
        let child: i32 = process.line().await.unwrap().unwrap().trim().parse().unwrap();
        let child = rustix::process::Pid::from_raw(child).unwrap();
        assert!(rustix::process::test_kill_process(child).is_ok());
        drop(process);
        while rustix::process::test_kill_process(child).is_ok() {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn works_in_an_empty_directory_and_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let program = script(dir.path(), "program", "pwd\nls -A | wc -l\ncat ../system");
        let mut process = Process::start_with_file(&program, &[], Some(("system", "rules\n")), &[]).unwrap();
        let work = PathBuf::from(process.line().await.unwrap().unwrap().trim());
        assert_eq!(process.line().await.unwrap().unwrap().trim(), "0");
        assert_eq!(process.line().await.unwrap().unwrap(), "rules\n");
        drop(process);
        assert!(!work.exists());
    }
}
