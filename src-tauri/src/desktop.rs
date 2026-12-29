//! The parts that only a computer has: the tray, the menu, one process, and work without a window.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use paige_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuEvent, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Builder, DragDropEvent, Manager, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_window_state::StateFlags;

use crate::{files, startup, updates};

struct Text {
    name: &'static str,
    open: &'static str,
    keep: &'static str,
    quit: &'static str,
    #[cfg(target_os = "macos")]
    file: &'static str,
    #[cfg(target_os = "macos")]
    edit: &'static str,
    #[cfg(target_os = "macos")]
    window: &'static str,
}

const ZH: Text = Text {
    name: "小舒",
    open: "打开小舒",
    keep: "关闭窗口后继续运行",
    quit: "退出小舒",
    #[cfg(target_os = "macos")]
    file: "文件",
    #[cfg(target_os = "macos")]
    edit: "编辑",
    #[cfg(target_os = "macos")]
    window: "窗口",
};

const EN: Text = Text {
    name: "Paige",
    open: "Open Paige",
    keep: "Keep running after the window closes",
    quit: "Quit Paige",
    #[cfg(target_os = "macos")]
    file: "File",
    #[cfg(target_os = "macos")]
    edit: "Edit",
    #[cfg(target_os = "macos")]
    window: "Window",
};

fn text() -> &'static Text {
    match sys_locale::get_locale() {
        Some(locale) if locale.starts_with("zh") => &ZH,
        _ => &EN,
    }
}

/// The setting "keep running after the window closes". It belongs to this computer, not to the library.
struct KeepRunning {
    on: AtomicBool,
    file: PathBuf,
    items: Vec<CheckMenuItem<Wry>>,
    /// Without a tray there is no way back to a hidden window.
    tray: bool,
}

impl KeepRunning {
    fn get(&self) -> bool {
        self.tray && self.on.load(Ordering::Relaxed)
    }

    fn set(&self, on: bool) -> Result<(), Error> {
        if on {
            match std::fs::remove_file(&self.file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            }
        } else {
            std::fs::write(&self.file, "")?;
        }
        self.on.store(on, Ordering::Relaxed);
        for item in &self.items {
            let _ = item.set_checked(on);
        }
        Ok(())
    }
}

pub fn plugins(builder: Builder<Wry>) -> Builder<Wry> {
    let builder = builder.on_menu_event(on_menu);
    if crate::test_data().is_some() {
        return builder;
    }
    let one_process = tauri_plugin_single_instance::init(|handle, args, directory| {
        if startup::is_hidden(args.iter().cloned()) {
            return;
        }
        open_arguments(handle, args.into_iter().skip(1), directory.into());
        show(handle);
    });
    let window_state = tauri_plugin_window_state::Builder::default()
        .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
        .build();
    builder
        .plugin(one_process)
        .plugin(window_state)
        .plugin(tauri_plugin_updater::Builder::new().build())
}

/// The commands `shell.*`. The browser version does not have them.
pub fn call(handle: &AppHandle, action: &str, args: Value) -> Result<Value, Error> {
    #[derive(Deserialize)]
    struct Set {
        on: bool,
    }
    let keep = handle.state::<KeepRunning>();
    match action {
        "state" => {}
        "setKeepRunning" => keep.set(serde_json::from_value::<Set>(args)?.on)?,
        "setStartAtLogin" => startup::set(serde_json::from_value::<Set>(args)?.on)?,
        "quit" => handle.exit(0),
        "saveLog" => return save_log(handle, serde_json::from_value(args)?),
        "update" => return Ok(updates::state(handle)),
        "installUpdate" => return updates::install(handle),
        _ => return Err(Error::new("unknownCommand", format!("shell.{action} is not a command"))),
    }
    Ok(json!({
        "keepRunning": keep.get(),
        "canKeepRunning": keep.tray,
        "startAtLogin": startup::get(),
    }))
}

#[derive(Deserialize)]
struct LogFile {
    name: String,
    text: String,
}

/// Saves the log where the user finds it, and shows it in the file manager.
fn save_log(handle: &AppHandle, file: LogFile) -> Result<Value, Error> {
    // The interface makes the name. It must not reach another directory.
    let good = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '.');
    if !file.name.ends_with(".txt") || file.name.starts_with('.') || !file.name.chars().all(good) {
        return Err(Error::new("badRequest", "the name of the log file is wrong"));
    }
    let test = crate::test_data();
    let directory = match &test {
        Some(data) => data.join("downloads"),
        None => handle
            .path()
            .download_dir()
            .map_err(|_| Error::new("storage", "the system has no downloads directory"))?,
    };
    std::fs::create_dir_all(&directory)?;
    let path = directory.join(file.name);
    std::fs::write(&path, file.text)?;
    if test.is_none() {
        // The file is there also when the system has no file manager. On Linux this call can wait for one.
        std::thread::spawn(move || tauri_plugin_opener::reveal_item_in_dir(path));
    }
    Ok(Value::Null)
}

pub fn show(handle: &AppHandle) {
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Tells the other devices that this computer is gone. Without this, they notice it only after some seconds.
pub fn close(handle: &AppHandle) {
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.hide();
    }
    let app = handle.state::<paige_core::App>().inner().clone();
    let _ = tauri::async_runtime::block_on(async { tokio::time::timeout(Duration::from_secs(4), app.close()).await });
}

/// Windows and Linux pass opened files as arguments.
fn open_arguments(handle: &AppHandle, args: impl Iterator<Item = String>, directory: PathBuf) {
    let paths: Vec<PathBuf> = args
        .filter_map(|arg| match tauri::Url::parse(&arg) {
            Ok(url) if url.scheme() == "file" => url.to_file_path().ok(),
            _ => Some(directory.join(arg)),
        })
        .filter(|path| path.is_file())
        .collect();
    if !paths.is_empty() {
        files::open(handle, paths);
    }
}

pub fn open_window(window: WebviewWindowBuilder<Wry, AppHandle>, data: &Path) -> tauri::Result<()> {
    // WebKitGTK has no microphone prompt. Paige asks before it requests audio.
    #[cfg(target_os = "linux")]
    let window = window.on_permission_request(|view, kind| {
        use tauri::webview::{PermissionKind, PermissionResponse};
        match kind {
            PermissionKind::Microphone
                if view
                    .url()
                    .is_ok_and(|url| url.scheme() == "tauri" && url.host_str() == Some("localhost")) =>
            {
                PermissionResponse::Allow
            }
            PermissionKind::Microphone => PermissionResponse::Deny,
            _ => PermissionResponse::Default,
        }
    });
    let window = window
        .title(text().name)
        .inner_size(1100.0, 760.0)
        .min_inner_size(360.0, 480.0)
        .visible(startup::opens_window(data, std::env::args()))
        .build()?;
    #[cfg(target_os = "linux")]
    window.with_webview(|view| {
        use webkit2gtk::{SettingsExt, WebViewExt};
        if let Some(settings) = view.inner().settings() {
            settings.set_enable_media_stream(true);
        }
    })?;
    let handle = window.app_handle().clone();
    let keep_item = || CheckMenuItem::with_id(&handle, "keep", text().keep, true, true, None::<&str>);
    let items = vec![keep_item()?, keep_item()?];
    #[cfg(target_os = "macos")]
    set_menu(&handle, &items[1])?;

    let file = data.join("quit-on-close");
    let on = !file.exists();
    for item in &items {
        item.set_checked(on)?;
    }
    handle.manage(KeepRunning {
        on: AtomicBool::new(on),
        file,
        tray: add_tray(&handle, &items[0]),
        items,
    });

    let events = handle.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } if events.state::<KeepRunning>().get() => {
            api.prevent_close();
            hide(&events);
        }
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => files::open(&events, paths.clone()),
        _ => {}
    });
    open_arguments(
        &handle,
        std::env::args().skip(1),
        std::env::current_dir().unwrap_or_default(),
    );
    Ok(())
}

fn hide(handle: &AppHandle) {
    // A hidden full-screen window leaves an empty black space on macOS.
    #[cfg(target_os = "macos")]
    if let Some(window) = handle.get_webview_window("main")
        && window.is_fullscreen().unwrap_or(false)
    {
        let _ = handle.hide();
        return;
    }
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn on_menu(handle: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "open" => show(handle),
        "keep" => {
            let keep = handle.state::<KeepRunning>();
            let _ = keep.set(!keep.on.load(Ordering::Relaxed));
        }
        "quit" => handle.exit(0),
        _ => {}
    }
}

/// Returns `false` when the system has no tray. Then the app quits with its window.
fn add_tray(handle: &AppHandle, keep: &CheckMenuItem<Wry>) -> bool {
    let build = || -> tauri::Result<()> {
        let menu = MenuBuilder::new(handle)
            .text("open", text().open)
            .separator()
            .item(keep)
            .separator()
            .item(&MenuItem::with_id(handle, "quit", text().quit, true, None::<&str>)?)
            .build()?;
        let icon = if cfg!(target_os = "macos") {
            tauri::include_image!("icons/tray-macos.png")
        } else {
            tauri::include_image!("icons/32x32.png")
        };
        TrayIconBuilder::with_id("main")
            .icon_templated(icon)
            .tooltip(text().name)
            .menu(&menu)
            .show_menu_on_left_click(cfg!(not(windows)))
            .on_tray_icon_event(|tray, event| {
                if cfg!(windows)
                    && let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                {
                    show(tray.app_handle());
                }
            })
            .build(handle)?;
        Ok(())
    };
    // The Linux library panics when the system has no indicator library.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(build)).is_ok_and(|built| built.is_ok())
}

/// macOS needs an Edit menu for the keys of copy and paste.
#[cfg(target_os = "macos")]
fn set_menu(handle: &AppHandle, keep: &CheckMenuItem<Wry>) -> tauri::Result<()> {
    use tauri::menu::SubmenuBuilder;
    let text = text();
    let zh = text.name == ZH.name;
    let label = |zh_label: &'static str, en_label: &'static str| if zh { zh_label } else { en_label };
    let app = SubmenuBuilder::new(handle, text.name)
        .about_with_text(label("关于小舒", "About Paige"), None)
        .separator()
        .item(keep)
        .separator()
        .services_with_text(label("服务", "Services"))
        .separator()
        .hide_with_text(label("隐藏小舒", "Hide Paige"))
        .hide_others_with_text(label("隐藏其他", "Hide Others"))
        .show_all_with_text(label("全部显示", "Show All"))
        .separator()
        .quit_with_text(text.quit)
        .build()?;
    let file = SubmenuBuilder::new(handle, text.file)
        .close_window_with_text(label("关闭窗口", "Close Window"))
        .build()?;
    let edit = SubmenuBuilder::new(handle, text.edit)
        .undo_with_text(label("撤销", "Undo"))
        .redo_with_text(label("重做", "Redo"))
        .separator()
        .cut_with_text(label("剪切", "Cut"))
        .copy_with_text(label("拷贝", "Copy"))
        .paste_with_text(label("粘贴", "Paste"))
        .select_all_with_text(label("全选", "Select All"))
        .build()?;
    let window = SubmenuBuilder::new(handle, text.window)
        .minimize_with_text(label("最小化", "Minimize"))
        .maximize_with_text(label("缩放", "Zoom"))
        .fullscreen_with_text(label("进入全屏幕", "Enter Full Screen"))
        .separator()
        .text("open", text.open)
        .build()?;
    let menu = MenuBuilder::new(handle).items(&[&app, &file, &edit, &window]).build()?;
    handle.set_menu(menu)?;
    Ok(())
}
