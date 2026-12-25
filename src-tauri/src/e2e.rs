//! A test port for the native checks. Only the Cargo feature `e2e` contains it, and no package enables this feature.
//! A request is one line, `eval` or `snapshot`, and then JavaScript until the end of the stream.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewWindow};

const PORT: u16 = 4199;

pub fn listen(handle: AppHandle) {
    std::thread::spawn(move || {
        let port = std::env::var("PAIGE_E2E_PORT").ok().and_then(|port| port.parse().ok());
        let listener = TcpListener::bind(("127.0.0.1", port.unwrap_or(PORT))).expect("the test port is free");
        for stream in listener.incoming().flatten() {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = answer(stream, &window);
            }
        }
    });
}

fn answer(mut stream: TcpStream, window: &WebviewWindow) -> std::io::Result<()> {
    let mut request = String::new();
    stream.read_to_string(&mut request)?;
    let (action, script) = request.split_once('\n').unwrap_or((&request, ""));
    let (sender, receiver) = mpsc::channel();
    match action {
        "eval" => {
            let _ = window.eval_with_callback(script, move |reply| {
                let _ = sender.send(reply.into_bytes());
            });
        }
        #[cfg(target_os = "macos")]
        "snapshot" => snapshot(window, sender),
        _ => return Ok(()),
    }
    let reply = receiver.recv_timeout(Duration::from_secs(10)).unwrap_or_default();
    stream.write_all(&reply)
}

/// Draws the page into a TIFF image. This also works while the screen is locked.
#[cfg(target_os = "macos")]
fn snapshot(window: &WebviewWindow, sender: mpsc::Sender<Vec<u8>>) {
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSError;
    use objc2_web_kit::WKWebView;

    let _ = window.with_webview(move |webview| {
        let done = block2::RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
            let data = unsafe { image.as_ref() }.and_then(|image| image.TIFFRepresentation());
            let _ = sender.send(data.map(|data| data.to_vec()).unwrap_or_default());
        });
        let webview: &WKWebView = unsafe { &*webview.inner().cast() };
        unsafe { webview.takeSnapshotWithConfiguration_completionHandler(None, &done) };
    });
}
