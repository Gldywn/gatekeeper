use super::*;
use std::ffi::CStr;
#[cfg(not(feature = "proof"))]
use std::ffi::CString;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, RunEvent, WindowEvent};

pub(super) static APP: OnceLock<AppHandle> = OnceLock::new();
#[cfg(feature = "proof")]
pub static COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn reveal(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = app.show();
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// `request` is the one a notification is about, or null.
pub(super) extern "C" fn select(command: i32, request: *const libc::c_char) {
    let Some(app) = APP.get() else { return };
    if command == 6 {
        app.exit(0);
        return;
    }
    reveal(app);
    let name = match command {
        1 => "about",
        2 => "settings",
        3 => "connect",
        4 => "agents",
        5 => "restart",
        7 => "queue",
        8 => "checkUpdate",
        _ => return,
    };
    let request =
        (!request.is_null()).then(|| unsafe { CStr::from_ptr(request) }.to_string_lossy());
    let name = request.map_or(name.into(), |id| format!("{name} {id}"));
    let _ = app.emit_to("main", "desktop", name);
}

fn deliver(reopen: bool, count: u64, alert: Option<&str>) {
    if reopen && let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(move || reveal(app));
    }
    #[cfg(not(feature = "proof"))]
    unsafe {
        unsafe extern "C" {
            fn review_count(count: u64, request: *const libc::c_char);
        }
        let alert = alert.and_then(|id| CString::new(id).ok());
        review_count(
            count,
            alert.as_ref().map_or(std::ptr::null(), |id| id.as_ptr()),
        );
    }
    #[cfg(feature = "proof")]
    {
        COUNT.store(count, std::sync::atomic::Ordering::Release);
        if std::env::var_os("GATEKEEPER_TEST_DESKTOP").is_some() {
            println!(
                "desktop count={count} alert={} reopen={reopen}",
                alert.is_some()
            );
        }
    }
}

pub(super) fn event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::Ready => {
            if APP.set(app.clone()).is_err() {
                return;
            }
            #[cfg(not(feature = "proof"))]
            {
                use gatekeeper_app::update::{Updates, schedule};
                unsafe extern "C" {
                    fn start_desktop(
                        invoke: extern "C" fn(i32, *const libc::c_char),
                        updates: bool,
                    );
                }
                unsafe { start_desktop(select, app.state::<Updates>().listed()) };
                schedule(app.clone());
            }
            let window = app.clone();
            Host::supervise(&app.state::<Arc<Mutex<Host>>>(), deliver, move |event| {
                let _ = window.emit_to("main", event, ());
            });
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            api.prevent_close();
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.hide();
            }
        }
        RunEvent::Reopen { .. } => reveal(app),
        RunEvent::ExitRequested { api, code, .. } => {
            let host = app.state::<Arc<Mutex<Host>>>();
            let Ok(mut host) = host.lock() else { return };
            match host.exit_requested(code) {
                Exit::Proceed => (),
                Exit::Wait => api.prevent_exit(),
                Exit::Confirm => {
                    api.prevent_exit();
                    drop(host);
                    reveal(app);
                    let _ = app.emit_to("main", "desktop", "quit");
                }
            }
        }
        RunEvent::Exit => {
            if let Ok(mut host) = app.state::<Arc<Mutex<Host>>>().lock() {
                host.shutdown();
            }
        }
        _ => (),
    }
}

#[cfg(all(test, not(feature = "proof")))]
#[test]
fn review_notifications_use_the_system_sound_only_when_enabled() {
    unsafe extern "C" {
        fn review_sound(enabled: bool) -> *const std::ffi::c_void;
        fn review_sound_blocked(status: isize, sound: isize) -> bool;
    }
    unsafe {
        assert!(review_sound(false).is_null());
        assert!(!review_sound(true).is_null());
        // UNAuthorizationStatus and UNNotificationSetting from UserNotifications.
        let (pending, denied, authorized, provisional) = (0, 1, 2, 3);
        let (unsupported, disabled, enabled) = (0, 1, 2);
        for sound in [unsupported, disabled, enabled] {
            assert!(!review_sound_blocked(pending, sound));
            assert!(review_sound_blocked(denied, sound));
            for status in [authorized, provisional] {
                assert_eq!(review_sound_blocked(status, sound), sound != enabled);
            }
        }
    }
}

#[test]
fn silent_when_denied_focused_or_no_longer_waiting() {
    unsafe extern "C" {
        fn should_notify(count: u64, granted: bool, focused: bool) -> bool;
    }
    unsafe {
        assert!(!should_notify(0, true, false));
        assert!(!should_notify(1, false, false));
        assert!(!should_notify(2, true, true));
        assert!(should_notify(4, true, false));
    }
}
