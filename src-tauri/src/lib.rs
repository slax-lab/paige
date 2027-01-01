//! The app shell: windows, files, links and the connection between the interface and the core.

#[cfg(target_os = "ios")]
mod background;
#[cfg(desktop)]
mod desktop;
#[cfg(feature = "e2e")]
mod e2e;
mod files;
#[cfg(desktop)]
mod startup;
#[cfg(desktop)]
mod updates;

use std::borrow::Cow;
use std::path::PathBuf;

use base64::prelude::{BASE64_STANDARD, Engine};
use paige_core::{App, Config, Error, StandIns};
use percent_encoding::percent_decode_str;
use serde_json::Value;
use tauri::http::{Response, StatusCode, header};
use tauri::ipc::{InvokeBody, Request};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::broadcast::error::RecvError;

type Failure = Box<dyn std::error::Error>;

#[tauri::command]
async fn call(handle: AppHandle, app: State<'_, App>, name: String, args: Value) -> Result<Value, Error> {
    #[cfg(desktop)]
    if let Some(action) = name.strip_prefix("shell.") {
        let start = std::time::Instant::now();
        let result = desktop::call(&handle, action, args);
        app.log().result(&name, start, &result);
        return result;
    }
    #[cfg(mobile)]
    let _ = handle;
    app.call(&name, args).await
}

#[tauri::command]
async fn import(app: State<'_, App>, request: Request<'_>) -> Result<Value, Error> {
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|name| name.to_str().ok())
        .map(|name| percent_decode_str(name).decode_utf8_lossy().into_owned())
        .unwrap_or_default();
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Android cannot send binary data.
        InvokeBody::Json(body) => {
            let text = body["base64"].as_str().unwrap_or_default().to_owned();
            tauri::async_runtime::spawn_blocking(move || BASE64_STANDARD.decode(text))
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| Error::new("badRequest", "the file is not base64 text"))?
        }
    };
    app.import(&name, bytes).await
}

/// Answers `paige://localhost/<book ID>/<path>` and `paige://localhost/opened/<ID>`.
/// The interface encodes everything after the host as one part.
async fn resource(handle: &AppHandle, path: &str) -> Result<(String, Vec<u8>), Error> {
    let path = percent_decode_str(path.trim_start_matches('/')).decode_utf8_lossy();
    match path.split_once('/') {
        Some(("opened", id)) => {
            let content = handle.state::<files::Opened>().read(id).await?;
            Ok(("application/epub+zip".into(), content))
        }
        Some((book_id, path)) => handle.state::<App>().resource(book_id, path).await,
        None => Err(Error::not_found("the resource")),
    }
}

fn respond(result: Result<(String, Vec<u8>), Error>) -> Response<Cow<'static, [u8]>> {
    let (status, kind, content) = match result {
        Ok((kind, content)) => (StatusCode::OK, kind, content),
        Err(_) => (StatusCode::NOT_FOUND, "text/plain".into(), Vec::new()),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, kind)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        // Fonts need this. Only the window of this app can reach the scheme.
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(content.into())
        .unwrap_or_default()
}

/// Links that leave the app open in the system browser.
fn open_link(handle: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let (handle, url) = (handle.clone(), url.to_string());
        // On a phone, the plugin waits for the main thread, and this function runs on the main thread.
        std::thread::spawn(move || handle.opener().open_url(url, None::<&str>));
    }
}

/// Returns `true` for the pages of the app and for the frame of the reader.
fn is_own_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "blob" => true,
        "http" => url.host_str() == Some("tauri.localhost") || (tauri::is_dev() && url.host_str() == Some("127.0.0.1")),
        _ => false,
    }
}

/// A test sets PAIGE_DATA to keep its data away from the data of the user.
/// With PAIGE_TEST_LIBRARY the test also gets a library without the books of the app.
fn test_data() -> Option<PathBuf> {
    std::env::var_os("PAIGE_DATA").map(PathBuf::from)
}

fn data_directory(handle: &AppHandle) -> tauri::Result<PathBuf> {
    match test_data() {
        Some(data) => Ok(data),
        None => handle.path().app_data_dir(),
    }
}

fn device_name() -> String {
    // The Android activity knows the name of the device and sets this variable.
    if let Ok(name) = std::env::var("PAIGE_DEVICE_NAME") {
        return name;
    }
    #[cfg(target_os = "macos")]
    if let Ok(output) = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        && output.status.success()
    {
        return String::from_utf8_lossy(&output.stdout).trim().into();
    }
    #[cfg(target_os = "ios")]
    return "iPhone".into();
    #[cfg(target_os = "android")]
    return "Android".into();
    #[cfg(desktop)]
    gethostname::gethostname().to_string_lossy().into_owned()
}

/// Sends the events of the core to the interface.
async fn forward(app: App, handle: AppHandle) {
    let mut events = app.subscribe();
    loop {
        match events.recv().await {
            Ok(event) => {
                let _ = handle.emit("core", event);
            }
            Err(RecvError::Lagged(_)) => {}
            Err(RecvError::Closed) => return,
        }
    }
}

fn setup(handle: &AppHandle) -> Result<(), Failure> {
    let config = Config {
        data: data_directory(handle)?,
        device_name: device_name(),
        computer: cfg!(desktop),
        // Tests must not touch the key store of the user. Only the check of the key store sets the variable.
        key_store: test_data().is_none() || std::env::var_os("PAIGE_KEY_STORE").is_some(),
    };
    // `paige-host` can use the same data directory if the user sets it.
    #[cfg(desktop)]
    handle.manage(paige_core::lock_data(&config.data)?);
    // The core can start background work, so it needs the runtime.
    let app = tauri::async_runtime::block_on(async { App::new(config) })?;
    app.log().catch_panics();
    let phone_test = cfg!(all(mobile, feature = "e2e"));
    if test_data().is_some() || phone_test {
        let data = data_directory(handle)?;
        // Tests do not use the public network for the sync.
        app.use_stand_ins(StandIns {
            network: Some(data.join("peers")),
            ..StandIns::default()
        });
        // A phone cannot set variables, so a file selects the normal library.
        let phone_library = phone_test && !data.join("no-test-library").exists();
        if phone_library || std::env::var_os("PAIGE_TEST_LIBRARY").is_some() {
            paige_core::open_for_test(&app)?;
        }
    }
    handle.manage(app.clone());
    #[cfg(target_os = "android")]
    let _ = ANDROID_APP.set(app.clone());
    #[cfg(target_os = "ios")]
    background::watch(handle, &app);
    handle
        .state::<files::Opened>()
        .set_inbox(handle.path().app_cache_dir()?.join("opened"));
    tauri::async_runtime::spawn(forward(app.clone(), handle.clone()));
    // The first command starts the sync. A hidden window must not decide when that happens.
    tauri::async_runtime::spawn(async move { app.call("devices.state", Value::Null).await });

    let (navigation, new_window) = (handle.clone(), handle.clone());
    let window = WebviewWindowBuilder::new(handle, "main", WebviewUrl::default())
        .initialization_script(include_str!("shell.js"))
        .on_navigation(move |url| {
            let own = is_own_page(url);
            if !own {
                open_link(&navigation, url);
            }
            own
        })
        .on_new_window(move |url, _| {
            open_link(&new_window, &url);
            NewWindowResponse::Deny
        });
    // A test keeps nothing outside its directory. The driver of WebKitGTK cannot use a private window.
    let window = match test_data() {
        None => window,
        Some(_) if cfg!(target_os = "macos") => window.incognito(true),
        Some(data) => window.data_directory(data.join("webview")),
    };
    #[cfg(desktop)]
    updates::start(handle);
    #[cfg(desktop)]
    desktop::open_window(window, &data_directory(handle)?)?;
    #[cfg(mobile)]
    window.build()?;
    #[cfg(feature = "e2e")]
    e2e::listen(handle.clone());
    Ok(())
}

/// `MainActivity` calls this before the core starts. The core checks TLS certificates with the Android system.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
extern "system" fn Java_com_slax_paige_MainActivity_startTls<'local>(
    mut env: jni::EnvUnowned<'local>,
    _activity: jni::objects::JObject<'local>,
    context: jni::objects::JObject<'local>,
) {
    env.with_env(|env| rustls_platform_verifier::android::init_with_env(env, context))
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

/// The calls of the activity have no handle of Tauri.
#[cfg(target_os = "android")]
static ANDROID_APP: std::sync::OnceLock<App> = std::sync::OnceLock::new();

/// `MainActivity` calls this in `onStart` and `onStop`. Tauri reports only `onPause`, which also comes while the app is
/// still visible, for example next to another app. The first `onStart` can come before the core, which starts in the
/// foreground.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
extern "system" fn Java_com_slax_paige_MainActivity_setForeground<'local>(
    _env: jni::EnvUnowned<'local>,
    _activity: jni::objects::JObject<'local>,
    foreground: jni::sys::jboolean,
) {
    if let Some(app) = ANDROID_APP.get() {
        // The activity calls this on its own thread, and the last exchange needs the runtime.
        let runtime = tauri::async_runtime::handle();
        let _runtime = runtime.inner().enter();
        app.set_foreground(foreground);
    }
}

/// `MainActivity` calls this when the screen goes off, and when the user sees the app again.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
extern "system" fn Java_com_slax_paige_MainActivity_setScreenOff<'local>(
    _env: jni::EnvUnowned<'local>,
    _activity: jni::objects::JObject<'local>,
    off: jni::sys::jboolean,
) {
    if let Some(app) = ANDROID_APP.get() {
        let runtime = tauri::async_runtime::handle();
        let _runtime = runtime.inner().enter();
        app.set_screen_off(off);
    }
}

/// `MainActivity` keeps the device awake until this returns. It has its own thread for the call.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
extern "system" fn Java_com_slax_paige_MainActivity_waitForBackground<'local>(
    _env: jni::EnvUnowned<'local>,
    _activity: jni::objects::JObject<'local>,
) {
    if let Some(app) = ANDROID_APP.get() {
        tauri::async_runtime::block_on(app.background_work());
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // The first plugin must be the one that stops a second process.
    #[cfg(desktop)]
    let builder = desktop::plugins(builder);
    builder
        // The window handles links itself. The click handler of the plugin would need a permission for the interface.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        // macOS can open a file before `setup` runs.
        .manage(files::Opened::default())
        .register_asynchronous_uri_scheme_protocol("paige", |context, request, responder| {
            let handle = context.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(respond(resource(&handle, request.uri().path()).await));
            });
        })
        .invoke_handler(tauri::generate_handler![call, import, files::opened_files])
        .setup(|app| setup(app.handle()))
        .build(tauri::generate_context!())
        .expect("the app cannot start")
        .run(|handle, event| match event {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            RunEvent::Opened { urls } => {
                let paths = urls.iter().filter_map(|url| url.to_file_path().ok()).collect();
                files::open(handle, paths);
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => desktop::show(handle),
            #[cfg(desktop)]
            RunEvent::Exit => desktop::close(handle),
            _ => {
                let _: (&AppHandle, RunEvent) = (handle, event);
            }
        });
}
