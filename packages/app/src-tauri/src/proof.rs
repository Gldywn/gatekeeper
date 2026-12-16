#[cfg(not(debug_assertions))]
compile_error!("Capture is only available in a debug build");

use block2::RcBlock;
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSImage, NSWindow};
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::WKWebView;
use std::{env, fs::File, io::Write, path::PathBuf, sync::mpsc, time::Duration};
use tauri::{App, Manager, WebviewWindow};

struct Run {
    root: PathBuf,
    requested: tauri::LogicalSize<f64>,
}

pub fn setup(
    app: &App,
    config: &mut tauri::utils::config::WindowConfig,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let path = PathBuf::from(env::var("GATEKEEPER_TEST_ROOT")?);
    if app.config().identifier != "dev.trygatekeeper.proof"
        || !path.is_absolute()
        || !path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|s| uuid::Uuid::try_parse(s).is_ok())
    {
        return Err("invalid test root or bundle".into());
    }
    match env::var("GATEKEEPER_TEST_WIDTH")?.as_str() {
        "default" => (),
        "short" => super::fit_window(config, tauri::LogicalSize::new(1200., 700.)),
        width @ ("440" | "1000") => {
            config.width = width.parse()?;
            config.height = 760.;
        }
        _ => return Err("invalid width".into()),
    };
    println!(
        "proof pid={} cwd={} state={} requested={}x{}",
        std::process::id(),
        env::current_dir()?.display(),
        path.display(),
        config.width,
        config.height
    );
    app.manage(Run {
        root: path.clone(),
        requested: tauri::LogicalSize::new(config.width, config.height),
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(75));
        handle.exit(1);
    });
    Ok(path)
}

pub fn capture(window: WebviewWindow, body: &serde_json::Value) -> Result<String, ()> {
    // Keep diagnostics finite. Never forward arbitrary web content to the terminal.
    if let Some(
        check @ ("panel moved" | "inactive window" | "pointer over rail" | "collapse" | "expand"
        | "timing" | "escape" | "focus" | "snapshot"),
    ) = body["check"].as_str()
        && body == &serde_json::json!({"action":"proofFailed","check":check})
    {
        eprintln!("proof failed: {check}");
        window.app_handle().exit(1);
        return Ok(String::new());
    }
    let frame_name;
    let name = if body == &serde_json::json!({"action":"capture02"}) {
        let screen = window.current_monitor().map_err(|_| ())?.ok_or(())?;
        let scale = screen.scale_factor();
        let work = screen.work_area();
        let content = window.inner_size().map_err(|_| ())?;
        println!(
            "screen={:?} work={:?} at {:?} frame={:?} at {:?} content={:?}",
            screen.size().to_logical::<f64>(scale),
            work.size.to_logical::<f64>(scale),
            work.position.to_logical::<f64>(scale),
            window
                .outer_size()
                .map_err(|_| ())?
                .to_logical::<f64>(scale),
            window
                .outer_position()
                .map_err(|_| ())?
                .to_logical::<f64>(scale),
            content.to_logical::<f64>(scale)
        );
        if content != window.state::<Run>().requested.to_physical::<u32>(scale) {
            return Err(());
        }
        "02"
    } else if body == &serde_json::json!({"action":"captureEmpty"}) {
        "empty"
    } else if body == &serde_json::json!({"action":"captureOpen"}) {
        "open"
    } else if body == &serde_json::json!({"action":"captureRail"}) {
        window.set_focus().map_err(|_| ())?;
        "rail"
    } else if body == &serde_json::json!({"action":"capture41"}) {
        "41"
    } else if body == &serde_json::json!({"action":"captureContext"}) {
        "context"
    } else if let Some(
        id @ ("03" | "04" | "05" | "05a" | "05b" | "05c" | "32" | "33" | "34" | "35" | "36" | "37"
        | "39" | "TLS" | "07" | "50" | "51"),
    ) = body["action"]
        .as_str()
        .and_then(|action| action.strip_prefix("capture"))
        && body == &serde_json::json!({"action":format!("capture{id}")})
    {
        id
    } else if let Some(frame) = body["frame"].as_u64().filter(|n| *n < 128)
        && body == &serde_json::json!({"action":"captureLoader","frame":frame})
    {
        frame_name = format!("loader-{frame:03}");
        &frame_name
    } else {
        return Err(());
    };
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |view| {
            // Tauri supplies a WKWebView on the main thread. Copy the bitmap before the callback returns.
            let done = RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
                let bytes = unsafe { image.as_ref() }
                    .and_then(|i| i.TIFFRepresentation())
                    .map(|data| data.to_vec());
                let _ = tx.send(bytes);
            });
            unsafe {
                let webview = &*view.inner().cast::<WKWebView>();
                webview.takeSnapshotWithConfiguration_completionHandler(None, &done);
            }
        })
        .map_err(|_| ())?;
    let data = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| ())?
        .ok_or(())?;
    let path = window
        .state::<Run>()
        .root
        .join(format!("{name}-{}.tiff", std::process::id()));
    use std::os::unix::fs::OpenOptionsExt;
    File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(&data))
        .map_err(|_| ())?;
    println!(
        "captured {name} focused={}",
        window.is_focused().map_err(|_| ())?
    );
    if name == "open" {
        window.with_webview(|view| {
            // Deliver Escape only to this snapshot window, never to the foreground app.
            let Some(target) = (unsafe { view.ns_window().cast::<NSWindow>().as_ref() }) else { return };
            let key = NSString::from_str("\u{1b}");
            for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
                if let Some(event) = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                    kind, Default::default(), NSEventModifierFlags::empty(), 0., target.windowNumber(), None, &key, &key, false, 53,
                ) {
                    target.sendEvent(&event);
                }
            }
        }).map_err(|_| ())?;
    } else if name == "41" {
        window.close().map_err(|_| ())?;
    }
    Ok(String::new())
}
