#[cfg(not(debug_assertions))]
compile_error!("Capture is only available in a debug build");

use block2::RcBlock;
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSImage, NSWindow};
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::WKWebView;
use std::{env, fs::File, io::Write, path::PathBuf, sync::mpsc, time::Duration};
use tauri::{App, Manager, WebviewWindow};
mod acceptance;
pub mod commands;
mod kev;

struct Run {
    tickets: std::sync::Mutex<Vec<String>>,
    root: PathBuf,
    samples: std::sync::Mutex<Vec<std::process::Child>>,
    requested: tauri::LogicalSize<f64>,
    cancelled: std::sync::atomic::AtomicBool,
}

pub fn audit_path(window: &WebviewWindow, name: &str) -> Result<Option<PathBuf>, ()> {
    if !name.starts_with("gatekeeper-audit-trail-billing-") || !name.ends_with(".json") {
        return Err(());
    }
    Ok(Some(
        window
            .state::<Run>()
            .root
            .join(format!("audit-{}.json", std::process::id())),
    ))
}

pub fn save(window: &WebviewWindow, format: &str, data: &str) -> Result<bool, ()> {
    let run = window.state::<Run>();
    // The test chooser cancels once, then supplies a path inside its own root.
    if !run
        .cancelled
        .swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return Ok(false);
    }
    write_capture(window, "result", format, data.as_bytes())?;
    Ok(true)
}

pub fn seed(host: &std::sync::Mutex<super::Host>) -> Result<(), ()> {
    let Ok(value) = env::var("GATEKEEPER_TEST_PG_PORT") else {
        return Ok(());
    };
    let port = value.parse::<u16>().map_err(|_| ())?;
    if port < 10240 || port == 54329 {
        return Err(());
    }
    if env::var_os("GATEKEEPER_TEST_COMMANDS").is_some() {
        commands::setup(port)?;
    }
    if env::var_os("GATEKEEPER_TEST_ACCEPT").is_some() && acceptance::reused(host, port)? {
        return Ok(());
    }
    for (name, database) in [
        ("Billing", "gatekeeper_test"),
        ("Warehouse", "gatekeeper_warehouse"),
    ] {
        if name == "Warehouse"
            && env::var_os("GATEKEEPER_TEST_MULTI").is_none()
            && env::var_os("GATEKEEPER_TEST_ACCEPT").is_none()
        {
            break;
        }
        host.lock().map_err(|_|())?.handle(&serde_json::json!({"action":"save","fields":{
      "name":name,"host":"127.0.0.1","port":port,"database":database,"user":"gatekeeper_test","tls":"disable"
    },"password":uuid::Uuid::new_v4().to_string(),"confirmed":true,"readOnly":true}))?;
    }
    Ok(())
}

pub fn setup(
    app: &App,
    config: &mut tauri::utils::config::WindowConfig,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let path = PathBuf::from(env::var("GATEKEEPER_TEST_ROOT")?);
    if app.config().identifier != "dev.trygatekeeper.proof"
        || !path.is_absolute()
        || path
            .file_name()
            .and_then(|n| n.to_str())
            .is_none_or(|s| uuid::Uuid::try_parse(s).is_err())
    {
        return Err("invalid test root or bundle".into());
    }
    match env::var("GATEKEEPER_TEST_WIDTH")?.as_str() {
        "default" => (),
        "1900" => {
            config.width = 1900.;
            config.height = 960.;
        }
        "short" => super::fit_window(config, tauri::LogicalSize::new(1200., 700.)),
        width @ ("440" | "1000") => {
            config.width = width.parse()?;
            config.height = 760.;
            config.resizable = false;
            if env::var_os("GATEKEEPER_TEST_PG_PORT").is_some() {
                config.center = false;
                config.x = Some(24.);
                config.y = Some(48.);
            }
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
        tickets: Default::default(),
        root: path.clone(),
        samples: Default::default(),
        requested: tauri::LogicalSize::new(config.width, config.height),
        cancelled: Default::default(),
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(
            if env::var("GATEKEEPER_TEST_MODEL").is_ok_and(|mode| mode.starts_with("kev")) {
                // Two installations with their digests, two loads and the scorer checks.
                1500
            } else if env::var_os("GATEKEEPER_TEST_ACCEPT").is_some()
                || env::var_os("GATEKEEPER_TEST_COMMANDS").is_some()
            {
                155
            } else {
                90
            },
        ));
        handle.exit(1);
    });
    Ok(path)
}

pub fn capture(window: WebviewWindow, body: &serde_json::Value) -> Result<String, ()> {
    if env::var_os("GATEKEEPER_TEST_COMMANDS").is_some() {
        if body == &serde_json::json!({"action":"captureRead"}) {
            return Ok("commands".into());
        }
        if let Some(key) = body["key"].as_str()
            && body == &serde_json::json!({"action":"captureControl","key":key})
        {
            return commands::exercise(&window, key);
        }
    }
    if env::var_os("GATEKEEPER_TEST_ACCEPT").is_some() {
        if body == &serde_json::json!({"action":"captureRead"}) {
            return Ok(match env::var("GATEKEEPER_TEST_MODEL").as_deref() {
                Ok(_) => "model",
                Err(_) => "accept",
            }
            .into());
        }
        if let Some(stage) = body["stage"].as_str()
            && body == &serde_json::json!({"action":"captureAcceptance","stage":stage})
        {
            return acceptance::exercise(&window, stage);
        }
    }
    if let Some(step) = body["step"].as_str()
        && body == &serde_json::json!({"action":"captureKev","step":step})
    {
        return kev::exercise(&window, step);
    }
    if body == &serde_json::json!({"action":"captureFocus"}) {
        window.app_handle().show().map_err(|_| ())?;
        window.set_focus().map_err(|_| ())?;
        return Ok(String::new());
    }
    if body == &serde_json::json!({"action":"captureRead"}) {
        let mode = env::var("GATEKEEPER_TEST_MODEL").unwrap_or_default();
        return Ok(if mode.starts_with("kev") {
            &mode
        } else if env::var_os("GATEKEEPER_TEST_DESKTOP").is_some() {
            "desktop"
        } else if env::var_os("GATEKEEPER_TEST_LIFE").is_some() {
            "life"
        } else if env::var_os("GATEKEEPER_TEST_PG_PORT").is_some() {
            "review"
        } else {
            ""
        }
        .into());
    }
    if let (Some(name), Some(ms), Some(frames)) = (
        body["name"].as_str(),
        body["ms"].as_u64(),
        body["frames"].as_u64(),
    ) && matches!(
        name,
        "dashboard"
            | "settings-open"
            | "settings-close"
            | "confirm-open"
            | "confirm-close"
            | "results-open"
            | "results-close"
    ) && body
        == &serde_json::json!({"action":"captureTiming","name":name,"ms":ms,"frames":frames})
    {
        println!("timing {name} {ms} ms, {frames} frames");
        return Ok(String::new());
    }
    // Keep diagnostics finite. Never forward arbitrary web content to the terminal.
    if let Some(
        check @ ("panel moved" | "inactive window" | "pointer over rail" | "collapse" | "expand"
        | "timing" | "escape" | "focus" | "snapshot" | "read" | "next" | "scroll"
        | "draft" | "retry draft" | "start" | "move" | "reject" | "history" | "export"
        | "settings" | "targets" | "switch" | "sentinels" | "billing" | "lifecycle"
        | "hide" | "about" | "quit" | "acceptance" | "arm" | "change" | "receipt"
        | "disconnect" | "hold"),
    ) = body["check"].as_str()
        && body == &serde_json::json!({"action":"proofFailed","check":check})
    {
        eprintln!("proof failed: {check}");
        let _ = sample(&window, "close");
        window.app_handle().exit(1);
        return Ok(String::new());
    }
    if let Some(
        client @ ("codex-cli" | "claude-code" | "opencode" | "warehouse" | "close" | "read"
        | "prepare" | "firstReady" | "secondReady" | "metadata" | "verify" | "queue"
        | "decisions" | "exports" | "finish" | "create" | "update" | "receipt" | "again"
        | "hold" | "feedback" | "targets" | "sentinels" | "permission" | "busy" | "about"
        | "quit" | "hide" | "reopen" | "settings" | "login" | "restart"),
    ) = body["sample"].as_str()
        && body == &serde_json::json!({"action":"captureSample","sample":client})
    {
        if sample(&window, client).is_err() {
            eprintln!("synthetic relay check failed");
            let _ = sample(&window, "close");
            window.app_handle().exit(1);
            return Err(());
        }
        if matches!(client, "create" | "update" | "again" | "hold") {
            let run = window.state::<Run>();
            let tickets = run.tickets.lock().map_err(|_| ())?;
            let count = if client == "again" { 2 } else { 1 };
            let first = tickets.len().checked_sub(count).ok_or(())?;
            return serde_json::to_string(&tickets[first..]).map_err(|_| ());
        }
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
        let expected = window.state::<Run>().requested.to_physical::<u32>(scale);
        // The title bar can add one logical point to the measured content height.
        if content.width != expected.width
            || content.height.abs_diff(expected.height) as f64 > scale
        {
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
    } else if let (Some(selector), Some(row)) =
        (body["selector"].as_str(), body["clickedRow"].as_str())
        && selector.len() <= 512
        && row.len() <= 128
        && body
            == &serde_json::json!({"action":"captureIssue","selector":selector,"clickedRow":row})
    {
        // Keep webview diagnostics beside the private snapshot, off the terminal.
        write_capture(&window, "Issue", "json", body.to_string().as_bytes())?;
        "Issue"
    } else if let Some(
        id @ ("03" | "04" | "08" | "05" | "05a" | "32" | "33" | "34" | "35" | "36" | "37" | "39"
        | "TLS" | "07" | "50" | "51" | "12" | "15" | "16" | "17" | "18" | "19" | "38" | "43"
        | "09" | "10" | "11" | "Usage" | "History" | "29" | "20" | "21" | "22" | "23" | "25"
        | "Billing" | "Issue" | "06" | "42" | "44" | "46" | "47" | "48" | "49" | "55" | "57"
        | "Reopened" | "Licenses" | "31" | "Three" | "Restored" | "Login" | "Check"
        | "Connect" | "Header" | "Unsupported" | "Shown" | "Removed" | "01" | "Tested"
        | "NoTls" | "Cancelled" | "24" | "26" | "Model" | "Concerns" | "Settings"
        | "Connection" | "Confirmation" | "Drafts" | "Results" | "Hold"),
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
    if matches!(name, "09" | "10" | "11") {
        window.set_focus().map_err(|_| ())?;
    }
    window
        .with_webview(move |view| {
            // Tauri supplies a WKWebView on the main thread. Copy the bitmap before the callback returns.
            let done = RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
                if !image.is_null() && env::var_os("GATEKEEPER_TEST_COMMANDS").is_some() {
                    unsafe extern "C" {
                        fn capture_controls(image: *mut std::ffi::c_void);
                    }
                    unsafe {
                        capture_controls(image.cast());
                    }
                }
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
    write_capture(&window, name, "tiff", &data)?;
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
        let _ = sample(&window, "close");
        window.app_handle().exit(0);
    }
    Ok(String::new())
}

fn write_capture(
    window: &WebviewWindow,
    name: &str,
    extension: &str,
    data: &[u8],
) -> Result<(), ()> {
    use std::os::unix::fs::OpenOptionsExt;
    let path = window
        .state::<Run>()
        .root
        .join(format!("{name}-{}.{extension}", std::process::id()));
    File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(data))
        .map_err(|_| ())
}

fn sample(window: &WebviewWindow, client: &str) -> Result<(), ()> {
    use serde_json::json;
    use std::io::{BufRead, BufReader};
    use std::os::fd::AsRawFd;
    let run = window.state::<Run>();
    let mut samples = run.samples.lock().map_err(|_| ())?;
    if matches!(client, "about" | "quit" | "settings" | "restart") {
        super::desktop::select(
            match client {
                "about" => 1,
                "settings" => 2,
                "restart" => 5,
                _ => 6,
            },
            std::ptr::null(),
        );
        return Ok(());
    }
    if matches!(client, "hide" | "reopen") {
        window.close().map_err(|_| ())?;
        for _ in 0..50 {
            if !window.is_visible().map_err(|_| ())? {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(800));
        if window.is_visible().map_err(|_| ())?
            || super::desktop::COUNT.load(std::sync::atomic::Ordering::Acquire) != 4
        {
            return Err(());
        }
        println!("verified hidden window and four pending reads");
        if client == "reopen" {
            let mut child = std::process::Command::new(env::current_exe().map_err(|_| ())?)
                // A restore prompt from an earlier proof blocks the second launch before setup.
                .args(["-ApplePersistenceIgnoreState", "YES"])
                .env_clear()
                .env("HOME", &run.root)
                .env("GATEKEEPER_TEST_ROOT", &run.root)
                .env(
                    "GATEKEEPER_TEST_WIDTH",
                    env::var("GATEKEEPER_TEST_WIDTH").map_err(|_| ())?,
                )
                .spawn()
                .map_err(|_| ())?;
            println!("sample pid={} second launch", child.id());
            for _ in 0..100 {
                if child.try_wait().map_err(|_| ())?.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            if child.try_wait().map_err(|_| ())?.is_none() {
                let _ = child.kill();
            }
            if !child.wait().map_err(|_| ())?.success() {
                return Err(());
            }
        } else {
            super::desktop::select(7, std::ptr::null());
        }
        for _ in 0..50 {
            if window.is_visible().map_err(|_| ())? {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        return Err(());
    }
    if matches!(client, "permission" | "busy" | "login") {
        let state = window.state::<super::Arc<super::Mutex<super::Host>>>();
        let mut host = state.lock().map_err(|_| ())?;
        if client == "busy" {
            return host.check_busy();
        }
        host.exercise_login(if client == "permission" { 2 } else { 0 });
        return Ok(());
    }
    if client == "exports" {
        let audit = run.root.join(format!("audit-{}.json", std::process::id()));
        let timeline: serde_json::Value =
            serde_json::from_slice(&std::fs::read(audit).map_err(|_| ())?).map_err(|_| ())?;
        if timeline[0]["sql"] != "SELECT 1"
            || timeline[0]["rows_returned"] != 1
            || timeline[0].get("rows").is_some()
            || timeline[0].get("fields").is_some()
        {
            return Err(());
        }
        println!("verified Audit Trail JSON with counts only");
        let result = run.root.join(format!("result-{}", std::process::id()));
        let csv = std::fs::read_to_string(result.with_extension("csv")).map_err(|_| ())?;
        let bytes = std::fs::read(result.with_extension("json")).map_err(|_| ())?;
        let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        if csv != "\u{feff}?column?\r\n1\r\n"
            || value["fields"][0]["name"] != "?column?"
            || value["rows"] != json!([["1"]])
            || value["rowCount"] != 1
            || value["truncated"] != false
        {
            return Err(());
        }
        println!("verified cancellation, CSV and JSON");
        return Ok(());
    }
    if matches!(client, "close" | "finish") {
        for mut child in samples.drain(..) {
            child.stdin.take();
            let status = child.wait().map_err(|_| ())?;
            println!("sample pid={} closed={status}", child.id());
        }
        if client == "finish" {
            window.app_handle().exit(0);
        }
        return Ok(());
    }
    if matches!(
        client,
        "firstReady"
            | "secondReady"
            | "metadata"
            | "verify"
            | "queue"
            | "decisions"
            | "targets"
            | "sentinels"
            | "feedback"
            | "create"
            | "update"
            | "receipt"
            | "again"
            | "hold"
    ) {
        let child = samples
            .iter_mut()
            .rev()
            .nth(usize::from(client == "firstReady"))
            .ok_or(())?;
        let mut out = BufReader::new(child.stdout.as_mut().ok_or(())?);
        let input = child.stdin.as_mut().ok_or(())?;
        let mut call = |id: i32, params: serde_json::Value| -> Result<serde_json::Value, ()> {
            if !params.is_null() {
                writeln!(
                    input,
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":params})
                )
                .map_err(|_| ())?;
            }
            let mut fd = libc::pollfd {
                fd: out.get_ref().as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let wait = if client == "metadata" { 30000 } else { 6500 };
            if unsafe { libc::poll(&mut fd, 1, wait) } <= 0 {
                return Err(());
            }
            let mut frame = String::new();
            out.read_line(&mut frame).map_err(|_| ())?;
            let response: serde_json::Value = serde_json::from_str(&frame).map_err(|_| ())?;
            if response["id"] != id {
                return Err(());
            }
            if client == "metadata"
                && response["result"]["isError"] == true
                && response["result"]["content"][0]["text"]
                    == "Still waiting for access or the connection. Call get_connection_info again."
            {
                return Ok(serde_json::Value::Null);
            }
            serde_json::from_str(
                response["result"]["content"][0]["text"]
                    .as_str()
                    .ok_or(())?,
            )
            .map_err(|_| ())
        };
        if matches!(client, "create" | "update" | "again" | "hold" | "receipt") {
            let mut ids = run.tickets.lock().map_err(|_| ())?;
            if client == "receipt" {
                let ticket = call(
                    87,
                    json!({"name":"get_query_result","arguments":{"request_id":ids.last().ok_or(())?}}),
                )?;
                let result = &ticket["terminal"];
                if result["affectedRows"] != 1
                    || result["rowCount"] != 1
                    || result["rows"][0][0] != "2"
                {
                    return Err(());
                }
                println!("verified committed update through relay");
                return Ok(());
            }
            // Set up the disposable table through the very same approval boundary.
            let update = "UPDATE public.proof_items SET id = id + 1 RETURNING id";
            let statements = match client {
                "create" => vec!["CREATE TABLE public.proof_items AS SELECT 1 AS id"],
                "update" => vec![update],
                "hold" => vec!["SELECT pg_sleep(0)"],
                _ => vec![update, "DELETE FROM public.proof_items"],
            };
            // The proof turns off protection with the first request still waiting.
            let target = if client == "create" {
                "Billing (read-only)"
            } else {
                "Billing"
            };
            let info = call(
                80,
                json!({"name":"get_connection_info","arguments":{"target":target}}),
            )?;
            if info["databaseName"] != "gatekeeper_test" {
                return Err(());
            }
            for sql in statements {
                let ticket = call(
                    81 + ids.len() as i32,
                    json!({"name":"submit_query","arguments":{
                    "target":target,"database_ref":info["databaseRef"],"sql":sql,"intent":"Test the connection"}}),
                )?;
                ids.push(ticket["requestId"].as_str().ok_or(())?.to_owned());
                std::thread::sleep(Duration::from_millis(10));
            }
            return Ok(());
        }
        if client == "feedback" {
            let result = call(
                80,
                json!({"name":"propose_feedback","arguments":{
                    "kind":"Bug report","title":"Audit Trail","description":"The list jumps."
                }}),
            )?;
            return (result == json!({"status":"pending_review"}))
                .then_some(())
                .ok_or(());
        }
        if matches!(client, "firstReady" | "secondReady") {
            let info = call(99, serde_json::Value::Null)?;
            if info["databaseName"] != "gatekeeper_test" {
                return Err(());
            }
            let ticket = call(
                3,
                json!({"name":"submit_query","arguments":{
                "target":"Billing (read-only)", "database_ref":info["databaseRef"],
                "sql":"SELECT 1", "intent":"Test the connection"}}),
            )?;
            return ticket["requestId"].is_string().then_some(()).ok_or(());
        }
        if client == "metadata" {
            let request =
                json!({"name":"get_connection_info","arguments":{"target":"Billing (read-only)"}});
            let start = std::time::Instant::now();
            if !call(8, request.clone())?.is_null()
                || start.elapsed() < Duration::from_millis(24900)
            {
                return Err(());
            }
            // Let at least two owner refreshes observe the empty waiting set.
            std::thread::sleep(Duration::from_millis(1500));
            let info = call(9, request)?;
            if info["databaseName"] != "gatekeeper_test" || info["mode"] != "read" {
                return Err(());
            }
            println!("verified one 25 second metadata timeout and successful retry during sign-in");
            return Ok(());
        }
        if client == "targets" {
            let info = call(
                20,
                json!({"name":"get_connection_info","arguments":{"target":"Warehouse (read-only)"}}),
            )?;
            if info["databaseName"] != "gatekeeper_warehouse"
                || info["schema"] != "public"
                || info["mode"] != "read"
                || info.get("user").is_some()
                || info.get("host").is_some()
            {
                return Err(());
            }
            println!("verified first contact through connection info");
            let billing = call(
                19,
                json!({"name":"get_connection_info","arguments":{"target":"Billing (read-only)"}}),
            )?;
            if billing["databaseName"] != "gatekeeper_test" {
                return Err(());
            }
            let schema = call(
                21,
                json!({"name":"get_schema","arguments":{"target":"Billing (read-only)","database_ref":billing["databaseRef"],"schema":"public"}}),
            )?;
            if schema["databaseName"] != "gatekeeper_test"
                || schema["tables"][0]["name"] != "invoices"
                || schema["tables"][0]["columns"][0]["primaryKey"] != true
                || schema["returned"] != 1
            {
                return Err(());
            }
            println!("verified schema grant and table structure");
            for (id, target, context, sql) in [
                (
                    22,
                    "Billing (read-only)",
                    &billing,
                    "SELECT marker, pg_sleep(5) FROM public.invoices",
                ),
                (
                    23,
                    "Warehouse (read-only)",
                    &info,
                    "SELECT marker FROM public.stock",
                ),
            ] {
                let ticket = call(
                    id,
                    json!({"name":"submit_query","arguments":{"target":target,"database_ref":context["databaseRef"],"sql":sql,"intent":"Test the connection"}}),
                )?;
                if !ticket["requestId"].is_string() {
                    return Err(());
                }
            }
            return Ok(());
        }
        if client == "sentinels" {
            let poll = call(24, json!({"name":"poll_results","arguments":{}}))?;
            let mut found = std::collections::BTreeSet::new();
            for (i, ticket) in poll["results"].as_array().ok_or(())?.iter().enumerate() {
                if ticket["state"] != "approved" {
                    continue;
                }
                let result = call(
                    25 + i as i32,
                    json!({"name":"get_query_result","arguments":{"request_id":ticket["requestId"]}}),
                )?;
                if let Some(marker) = result["terminal"]["rows"][0][0].as_str() {
                    found.insert(marker.to_owned());
                }
            }
            if !found.contains("billing-only") || !found.contains("warehouse-only") {
                return Err(());
            }
            println!("verified two distinct results on the original relay");
            return Ok(());
        }
        if client == "queue" {
            let info = call(
                10,
                json!({"name":"get_connection_info","arguments":{"target":"Billing (read-only)"}}),
            )?;
            if info["databaseName"] != "gatekeeper_test" {
                return Err(());
            }
            let columns = (1..=90)
                .map(|i| i.to_string())
                .collect::<Vec<_>>()
                .join(",\n");
            for (id, sql) in [
                (6, "SELECT CURRENT_USER, pg_sleep(2)".into()),
                (7, format!("SELECT {columns}")),
            ] {
                let ticket = call(
                    id,
                    json!({"name":"submit_query","arguments":{
                    "target":"Billing (read-only)","database_ref":info["databaseRef"],"sql":sql,"intent":"Test the connection"}}),
                )?;
                if ticket["requestId"].as_str().is_none() {
                    return Err(());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            return Ok(());
        }
        if client == "decisions" {
            let poll = call(8, json!({"name":"poll_results","arguments":{}}))?;
            let tickets = poll["results"].as_array().ok_or(())?;
            if tickets.len() != 3
                || tickets.iter().filter(|t| t["state"] == "rejected").count() != 1
            {
                return Err(());
            }
            for (id, ticket) in tickets
                .iter()
                .enumerate()
                .filter(|(_, t)| t["state"] == "approved")
            {
                let data = call(
                    9 + id as i32,
                    json!({"name":"get_query_result","arguments":{"request_id":ticket["requestId"]}}),
                )?;
                if data["terminal"]["rows"][0][0] == "gatekeeper_test" {
                    println!("verified saved user, next selection and change request");
                    return Ok(());
                }
            }
            return Err(());
        }
        let poll = call(4, json!({"name":"poll_results","arguments":{}}))?;
        let result = call(
            5,
            json!({"name":"get_query_result","arguments":{"request_id":poll["results"][0]["requestId"]}}),
        )?;
        if result["terminal"]["rows"][0][0] != "1" || result["terminal"]["rowCount"] != 1 {
            return Err(());
        }
        println!("verified one approved read through relay");
        return Ok(());
    }
    let prepare = client == "prepare";
    let read = client == "read" || prepare;
    let client = if read { "codex-cli" } else { client };
    let warehouse = client == "warehouse";
    let client = if warehouse { "codex-cli" } else { client };
    let mut child = window
        .state::<super::Arc<super::Mutex<super::Host>>>()
        .lock()
        .map_err(|_| ())?
        .sample(client)?;
    let result: Result<(), ()> = (|| {
        let input = child.stdin.as_mut().ok_or(())?;
        let mut output = BufReader::new(child.stdout.as_mut().ok_or(())?);
        let mut call =
            |id: i32, method: &str, params: serde_json::Value| -> Result<serde_json::Value, ()> {
                writeln!(
                    input,
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
                )
                .map_err(|_| ())?;
                let mut fd = libc::pollfd {
                    fd: output.get_ref().as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut fd, 1, 6500) } <= 0 {
                    return Err(());
                }
                let mut frame = String::new();
                output.read_line(&mut frame).map_err(|_| ())?;
                let response: serde_json::Value = serde_json::from_str(&frame).map_err(|_| ())?;
                if response["id"] != id
                    || response["result"].is_null()
                    || response["result"]["isError"] == true
                {
                    return Err(());
                }
                if id == 1 {
                    writeln!(
                        input,
                        "{}",
                        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
                    )
                    .map_err(|_| ())?;
                }
                Ok(response["result"].clone())
            };
        call(
            1,
            "initialize",
            json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":client,"version":"0.177.1"}}),
        )?;
        call(
            2,
            "tools/call",
            json!({"name":"set_session_label","arguments":{"label":if read{"Connection test"}else if warehouse{"Quarterly report"}else{"Invoice check"}}}),
        )?;
        if prepare {
            // The test drives sign-in in the window before either session can prepare SQL.
            writeln!(
                input,
                "{}",
                json!({"jsonrpc":"2.0","id":99,"method":"tools/call","params":{
                "name":"get_connection_info","arguments":{"target":"Billing (read-only)"}}})
            )
            .map_err(|_| ())?;
            return Ok(());
        }
        if client != "opencode" && env::var_os("GATEKEEPER_TEST_ACCEPT").is_none() {
            let desktop = env::var_os("GATEKEEPER_TEST_DESKTOP").is_some();
            let target = if warehouse {
                "Warehouse (read-only)"
            } else {
                "Billing (read-only)"
            };
            let reply = call(
                99,
                "tools/call",
                json!({"name":"get_connection_info","arguments":{"target":target}}),
            )?;
            let info: serde_json::Value =
                serde_json::from_str(reply["content"][0]["text"].as_str().ok_or(())?)
                    .map_err(|_| ())?;
            if info["databaseName"]
                != if warehouse {
                    "gatekeeper_warehouse"
                } else {
                    "gatekeeper_test"
                }
            {
                return Err(());
            }
            for id in 3..if desktop { 7 } else { 4 } {
                let sql = if env::var_os("GATEKEEPER_TEST_LIFE").is_some() || desktop && id == 3 {
                    "SELECT 1, pg_sleep(6)"
                } else {
                    "SELECT 1"
                };
                call(
                    id,
                    "tools/call",
                    json!({"name":"submit_query","arguments":{"target":target,"database_ref":info["databaseRef"],"sql":sql,"intent":"Test the connection"}}),
                )?;
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(());
    }
    println!("sample pid={} connected", child.id());
    samples.push(child);
    Ok(())
}
