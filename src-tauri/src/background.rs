//! Tells the core when the iOS app leaves the screen and comes back, and keeps it awake until the sync is paused.
//!
//! The events of Tauri do not fit: `Suspended` also comes when the user opens the Control Center, and no `Resumed`
//! follows it.

use std::ptr::NonNull;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_foundation::{NSNotification, NSNotificationCenter};
use objc2_ui_kit::{
    UIApplication, UIApplicationDidEnterBackgroundNotification, UIApplicationWillEnterForegroundNotification,
    UIBackgroundTaskInvalid,
};
use paige_core::App;
use tauri::AppHandle;

/// `setup` calls this on the main thread. The observers stay until the app ends.
pub fn watch(handle: &AppHandle, app: &App) {
    let center = NSNotificationCenter::defaultCenter();
    let (handle, core) = (handle.clone(), app.clone());
    let left = RcBlock::new(move |_: NonNull<NSNotification>| {
        set_foreground(&core, false);
        stay_awake(&handle, &core);
    });
    let core = app.clone();
    let returned = RcBlock::new(move |_: NonNull<NSNotification>| set_foreground(&core, true));
    // SAFETY: UIKit sends both notifications on the main thread, and without a queue the blocks run on the same thread.
    unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(UIApplicationDidEnterBackgroundNotification),
            None,
            None,
            &left,
        );
        center.addObserverForName_object_queue_usingBlock(
            Some(UIApplicationWillEnterForegroundNotification),
            None,
            None,
            &returned,
        );
    }
}

/// UIKit calls on the main thread, and the last exchange needs the runtime.
fn set_foreground(app: &App, is_foreground: bool) {
    let runtime = tauri::async_runtime::handle();
    let _runtime = runtime.inner().enter();
    app.set_foreground(is_foreground);
}

/// Without this, iOS can stop the app before the last records are sent. iOS usually gives about 30 seconds.
fn stay_awake(handle: &AppHandle, app: &App) {
    let Some(main) = MainThreadMarker::new() else { return };
    // SAFETY: this is a constant of UIKit.
    let invalid = unsafe { UIBackgroundTaskInvalid };
    let task = Arc::new(AtomicUsize::new(invalid));
    let end = {
        let task = task.clone();
        // The end of the work and the end of the time can come together. Only the first one ends the task.
        move || {
            let task = task.swap(invalid, Ordering::AcqRel);
            if let Some(main) = MainThreadMarker::new().filter(|_| task != invalid) {
                UIApplication::sharedApplication(main).endBackgroundTask(task);
            }
        }
    };
    // iOS ends an app that keeps its task after this call.
    let expired = RcBlock::new(end.clone());
    let id = UIApplication::sharedApplication(main).beginBackgroundTaskWithExpirationHandler(Some(&expired));
    task.store(id, Ordering::Release);
    let (handle, app) = (handle.clone(), app.clone());
    tauri::async_runtime::spawn(async move {
        app.background_work().await;
        let _ = handle.run_on_main_thread(end);
    });
}
