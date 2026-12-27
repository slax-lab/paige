//! Paige without a window, for a computer that is always on. It syncs and answers the questions of the phone.
//! `packaging/README.md` describes the installation.

#[cfg(unix)]
mod commands;
#[cfg(unix)]
mod service;
#[cfg(unix)]
mod socket;

#[cfg(unix)]
#[tokio::main]
async fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match commands::run(&args).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{}", commands::explain(&error));
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(unix))]
fn main() {
    eprintln!("paige-host runs on Linux. On this computer, use the setting \"Start when you log in\" of the app.");
    std::process::exit(1);
}
