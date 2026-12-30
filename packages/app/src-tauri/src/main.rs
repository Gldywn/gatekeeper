use gatekeeper_app::{beekeeper, postgres, profiles, profiles::OpenError};
mod desktop;
mod editor;
mod feedback;
#[cfg(feature = "proof")]
mod proof;

use gatekeeper_app::{
    launch::Launch,
    service::{AuditSave, Exit, Host},
};
use std::sync::{Arc, Mutex};
use tauri::{
    Manager, TitleBarStyle, WebviewWindow, WebviewWindowBuilder,
    ipc::{InvokeBody, Request},
    utils::config::WindowConfig,
    webview::NewWindowResponse,
};

const LOCAL: &str = "tauri://localhost/";

fn local_request<'a>(
    label: &str,
    url: &str,
    payload: &'a InvokeBody,
) -> Result<&'a serde_json::Value, ()> {
    match payload {
        InvokeBody::Json(body) if label == "main" && url == LOCAL => Ok(body),
        _ => Err(()),
    }
}

use serde_json::Value;
use std::time::{Duration, Instant};

static GESTURE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

extern "C" fn record_gesture(data: *const u8, len: usize) {
    if data.is_null() || len == 0 {
        return;
    }
    if let Ok(mut pending) = GESTURE.lock() {
        let bytes = unsafe { std::slice::from_raw_parts(data, len) };
        *pending = serde_json::from_slice(bytes)
            .ok()
            .map(|value| (Instant::now(), value));
    }
}

fn needs_gesture(body: &Value, protected: bool) -> bool {
    match body["action"].as_str() {
        Some("ask") => {
            let input = &body["input"];
            input["action"] == "send"
                || input["action"] == "shareResult"
                || (input["action"] == "share" && input["share"] == true)
        }
        Some("mode" | "autoMode" | "connect" | "trust" | "switchDatabase") => true,
        Some("review") => match body["decision"].as_str() {
            Some("approve" | "confirm" | "run") => true,
            Some("reject") => !body["reason"].is_null(),
            _ => false,
        },
        Some("save") => !body["testId"].is_null() || (protected && body["readOnly"] == false),
        _ => false,
    }
}

fn consume_gesture(body: &Value, pending: &mut Option<(Instant, Value)>) -> Result<(), ()> {
    let (at, action) = pending.take().ok_or(())?;
    // Never pass credentials or the rest of the draft through the gesture channel.
    let mut expected = if body["action"] == "trust" {
        // The host made this identifier for one draft, one server and one certificate.
        serde_json::json!({"action":"trust","offer":body["offer"]})
    } else if body["action"] == "save" {
        serde_json::json!({"action":"save","editId":body["editId"],"readOnly":body["readOnly"]})
    } else {
        body.clone()
    };
    if expected["action"] == "save" && !body["testId"].is_null() {
        expected["testId"] = body["testId"].clone();
    }
    if expected["action"] == "review" {
        expected.as_object_mut().ok_or(())?.remove("flags");
    }
    (at.elapsed() <= Duration::from_secs(1) && expected == action)
        .then_some(())
        .ok_or(())
}

fn key_page(body: &Value) -> Result<tauri::Url, ()> {
    let id = body["model"].as_str().ok_or(())?;
    if body != &serde_json::json!({"action":"openModelKeys","model":id}) {
        return Err(());
    }
    let models: Value =
        serde_json::from_str(include_str!("../../../service/src/cloud-models.json"))
            .map_err(|_| ())?;
    let model = models
        .as_object()
        .ok_or(())?
        .values()
        .find(|model| model["id"] == id)
        .ok_or(())?;
    tauri::Url::parse(model["keyPage"].as_str().ok_or(())?).map_err(|_| ())
}

// A notification can select a connection before the window regains focus.
// Remembering that selection authorizes nothing and must not wake the supervisor.
fn decides(body: &Value) -> bool {
    if body["action"] == "ask" {
        return !matches!(
            body["input"]["action"].as_str(),
            Some("list" | "open" | "requests")
        );
    }
    matches!(
        body["action"].as_str(),
        Some(
            "review"
                | "switchDatabase"
                | "connect"
                | "disconnect"
                | "mode"
                | "dismissSchema"
                | "export"
                | "exportAudit"
                | "importList"
                | "copy"
                | "feedback"
                | "openIssue"
                | "openModelKeys"
                | "settings"
                | "orderConnections"
                | "saveTag"
                | "deleteTag"
                | "save"
                | "trust"
                | "setUsage"
                | "setAlertSound"
                | "setFirstTab"
                | "setTabOrder"
                | "usageCommand"
                | "serviceAction"
                | "quit"
                | "saveModel"
                | "testModel"
                | "downloadModel"
                | "checkModel"
                | "cancelDownload"
                | "removeModel"
                | "remove"
                | "forget"
                | "revoke"
                | "withdraw"
                | "autoMode"
                | "permissions"
                | "releaseNotes"
                | "repository"
                | "installUpdate"
        )
    )
}

// Nobody can decide in a window they cannot see or are not using.
fn attended(
    body: &Value,
    visible: impl FnOnce() -> tauri::Result<bool>,
    focused: impl FnOnce() -> tauri::Result<bool>,
) -> Result<(), ()> {
    if decides(body) && !(visible().map_err(|_| ())? && focused().map_err(|_| ())?) {
        return Err(());
    }
    Ok(())
}

// The person's own file. A test or proof build never gets its path.
fn saved_connections(window: &WebviewWindow) -> Result<std::path::PathBuf, ()> {
    if cfg!(any(test, feature = "proof")) {
        return Err(());
    }
    let data = window.path().data_dir().map_err(|_| ())?;
    Ok(data.join("beekeeper-studio/app.db"))
}

#[tauri::command]
async fn shell(window: WebviewWindow, request: Request<'_>) -> Result<Value, ()> {
    let body = local_request(
        window.label(),
        window.url().map_err(|_| ())?.as_str(),
        request.body(),
    )?;
    // The only command that awaits its answer. The others run to their end here.
    #[cfg(not(feature = "proof"))]
    if body["action"] == "checkUpdate" {
        let id = serde_json::from_value(body["id"].clone()).map_err(|_| ())?;
        if body != &serde_json::json!({"action":"checkUpdate","id":id}) {
            return Err(());
        }
        return gatekeeper_app::update::check_now(window.app_handle(), id).await;
    }
    let host = window.state::<Arc<Mutex<Host>>>().inner().clone();
    let reply = run(window, body);
    if decides(body)
        && let Ok(mut host) = host.lock()
    {
        host.wake();
    }
    reply
}

fn run(window: WebviewWindow, body: &Value) -> Result<Value, ()> {
    if body == &serde_json::json!({"action": "version"}) {
        // An occluded snapshot window may stop receiving animation frames.
        #[cfg(feature = "proof")]
        window.set_focus().map_err(|_| ())?;
        return Ok(serde_json::json!({
            "version": window.package_info().version.to_string(),
            "commit": gatekeeper_app::LOCAL_COMMIT,
        }));
    }
    #[cfg(feature = "proof")]
    if body["action"]
        .as_str()
        .is_some_and(|s| s.starts_with("capture") || s == "proofFailed")
    {
        return proof::capture(window, body).map(Into::into);
    }
    let host = window.state::<Arc<Mutex<Host>>>();
    if body == &serde_json::json!({"action":"systemVersion"}) {
        return Ok(feedback::system_version().into());
    }
    attended(body, || window.is_visible(), || window.is_focused())?;
    if matches!(
        body["action"].as_str(),
        Some("editor" | "layout" | "testProgress" | "cancelOpening")
    ) {
        return editor::layout(&window, body);
    }
    if body == &serde_json::json!({"action":"importOffer"}) {
        return Ok(saved_connections(&window)
            .is_ok_and(|path| beekeeper::available(&path))
            .into());
    }
    // Without the host lock, since another app can make this wait.
    if body == &serde_json::json!({"action":"importList"}) {
        return Ok(beekeeper::list(&saved_connections(&window)?));
    }
    if let Some(enabled) = body["enabled"].as_bool()
        && body == &serde_json::json!({"action":"setAlertSound","enabled":enabled})
    {
        #[cfg(not(feature = "proof"))]
        unsafe {
            unsafe extern "C" {
                fn set_alert_sound(enabled: bool);
            }
            set_alert_sound(enabled);
        }
        return Ok(enabled.into());
    }
    if body == &serde_json::json!({"action":"usageCommand"}) {
        #[cfg(not(feature = "proof"))]
        unsafe {
            unsafe extern "C" {
                fn usage_command();
            }
            usage_command();
        }
        return Ok(true.into());
    }
    let repository = body == &serde_json::json!({"action":"repository"});
    if repository || body == &serde_json::json!({"action":"releaseNotes"}) {
        #[cfg(not(feature = "proof"))]
        unsafe {
            unsafe extern "C" {
                fn open_repository(releases: bool);
            }
            open_repository(!repository);
        }
        return Ok(true.into());
    }
    #[cfg(not(feature = "proof"))]
    {
        use gatekeeper_app::update;
        let app = window.app_handle();
        match body["action"].as_str() {
            Some("updateState") if body == &serde_json::json!({"action":"updateState"}) => {
                return Ok(update::state(app));
            }
            Some("updateOffer") if body == &serde_json::json!({"action":"updateOffer"}) => {
                return Ok(update::offer(app));
            }
            Some("cancelUpdate") => {
                let id = serde_json::from_value(body["id"].clone()).map_err(|_| ())?;
                if body != &serde_json::json!({"action":"cancelUpdate","id":id}) {
                    return Err(());
                }
                window.state::<update::Updates>().cancel(id);
                return Ok(true.into());
            }
            Some("installUpdate") => {
                let consent = body["confirmed"].as_bool().ok_or(())?;
                if body != &serde_json::json!({"action":"installUpdate","confirmed":consent}) {
                    return Err(());
                }
                return update::install(app, &host, consent);
            }
            _ => (),
        }
    }
    // Through the menu's path, which asks first while a query runs.
    if body == &serde_json::json!({"action":"quit"}) {
        window.app_handle().exit(0);
        return Ok(true.into());
    }
    if body == &serde_json::json!({"action":"quit","confirmed":true}) {
        if host.lock().map_err(|_| ())?.quit_now() {
            window.app_handle().exit(0);
        }
        return Ok(true.into());
    }
    if matches!(
        body["action"].as_str(),
        Some("exportAudit" | "cancelAudit" | "auditDays" | "auditCount")
    ) {
        return window.state::<AuditSave>().run(&host, body, |name| {
            #[cfg(feature = "proof")]
            return proof::audit_path(&window, name);
            #[cfg(not(feature = "proof"))]
            {
                use std::ffi::{CStr, CString, OsStr};
                use std::os::unix::ffi::OsStrExt;
                unsafe extern "C" {
                    fn audit_path(name: *const libc::c_char, path: *mut *mut libc::c_char) -> i32;
                }
                let name = CString::new(name).map_err(|_| ())?;
                let mut path = std::ptr::null_mut();
                match unsafe { audit_path(name.as_ptr(), &mut path) } {
                    0 => Ok(None),
                    1 if !path.is_null() => {
                        let dest = OsStr::from_bytes(unsafe { CStr::from_ptr(path) }.to_bytes())
                            .to_owned();
                        unsafe { libc::free(path.cast()) };
                        Ok(Some(dest.into()))
                    }
                    _ => Err(()),
                }
            }
        });
    }
    if matches!(body["action"].as_str(), Some("export" | "copy")) {
        let data = body["data"]
            .as_str()
            .filter(|s| s.len() <= 64 * 1024 * 1024)
            .ok_or(())?;
        if body["action"] == "copy" {
            unsafe extern "C" {
                fn copy_result(bytes: *const u8, count: usize) -> bool;
            }
            return unsafe { copy_result(data.as_ptr(), data.len()) }
                .then_some(true.into())
                .ok_or(());
        }
        let format = body["format"]
            .as_str()
            .filter(|s| matches!(*s, "csv" | "json"))
            .ok_or(())?;
        #[cfg(feature = "proof")]
        return proof::save(&window, format, data).map(Into::into);
        #[cfg(not(feature = "proof"))]
        {
            unsafe extern "C" {
                fn save_result(format: *const libc::c_char, bytes: *const u8, count: usize) -> i32;
            }
            let ext = std::ffi::CString::new(format).map_err(|_| ())?;
            return match unsafe { save_result(ext.as_ptr(), data.as_ptr(), data.len()) } {
                0 => Ok(false.into()),
                1 => Ok(true.into()),
                _ => Err(()),
            };
        }
    }
    if body["action"] == "openIssue" {
        return feedback::open(&host, body);
    }
    if body["action"] == "openModelKeys" {
        consume_gesture(body, &mut *GESTURE.lock().map_err(|_| ())?)?;
        feedback::launch(key_page(body)?)?;
        return Ok(true.into());
    }
    if matches!(
        body["action"].as_str(),
        Some("databases" | "switchDatabase")
    ) {
        if needs_gesture(body, false) {
            consume_gesture(body, &mut *GESTURE.lock().map_err(|_| ())?)?;
        }
        return Host::databases(&host, body);
    }
    if body["action"] == "permissions" {
        return Host::permissions(&host, &body["input"]);
    }
    if body["action"] == "ask" {
        // Consume before waiting for a busy host. A later gesture belongs to another action.
        let clicked = needs_gesture(body, false);
        if clicked {
            consume_gesture(body, &mut *GESTURE.lock().map_err(|_| ())?)?;
        }
        return Host::for_form(&host, false)?.ask_command(&body["input"], clicked);
    }
    // Let the supervisor renew the lease and provision relays during a slow probe.
    let (response, probes) = {
        let test = body["action"] == "test" || body["action"] == "trust";
        let mut host = Host::for_form(&host, test)?;
        let protected = body["action"] == "save"
            && !body["editId"].is_null()
            && host
                .protected_edit(serde_json::from_value(body["editId"].clone()).map_err(|_| ())?)?;
        if needs_gesture(body, protected) {
            consume_gesture(body, &mut *GESTURE.lock().map_err(|_| ())?)?;
        }
        (host.handle(body)?, host.probes.clone())
    };
    let result = Host::answer(&host, response, &probes)?;
    #[cfg(not(feature = "proof"))]
    if body == &serde_json::json!({"action":"service"}) {
        unsafe extern "C" {
            fn alert_sound(blocked: *mut bool) -> bool;
        }
        let mut blocked = false;
        let enabled = unsafe { alert_sound(&mut blocked) };
        let mut status = result;
        status["sound"] = serde_json::json!({"enabled":enabled,"blocked":blocked});
        return Ok(status);
    }
    Ok(result)
}

#[test]
fn ask_requires_one_foreground_gesture_for_the_exact_send_or_share() {
    use serde_json::json;
    let ask = |input: Value| json!({"action":"ask","input":input});
    let send =
        ask(json!({"action":"send","conversationId":"a","text":"Which orders?","share":false}));
    let share = ask(json!({"action":"share","conversationId":"a","share":true}));
    let result = ask(json!({"action":"shareResult","conversationId":"a","requestId":"r"}));
    for action in [&send, &share, &result] {
        assert!(attended(action, || Ok(true), || Ok(false)).is_err());
        assert!(attended(action, || Ok(false), || Ok(true)).is_err());
        assert!(needs_gesture(action, false));
        assert!(consume_gesture(action, &mut None).is_err());
        let mut pending = Some((Instant::now(), action.clone()));
        assert!(consume_gesture(action, &mut pending).is_ok());
        assert!(consume_gesture(action, &mut pending).is_err());
        for field in [
            "conversationId",
            "requestId",
            "profileId",
            "destinationRevision",
            "text",
            "agent",
            "share",
            "enableSchema",
        ] {
            let mut other = action.clone();
            other["input"][field] = json!("different");
            let mut pending = Some((Instant::now(), action.clone()));
            assert!(consume_gesture(&other, &mut pending).is_err());
            assert!(pending.is_none());
        }
    }
    assert!(!needs_gesture(
        &ask(json!({"action":"share","share":false})),
        false
    ));
    assert!(!decides(&ask(json!({"action":"open"}))));
}

#[test]
fn no_gesture_of_ask_passes_for_another() {
    use serde_json::json;
    let ask = |action: &str, more: Value| {
        let mut input =
            json!({"action":action,"conversationId":"a","profileId":"p","destinationRevision":"v"});
        input
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({"action":"ask","input":input})
    };
    let review = |more: Value| {
        let mut body = json!({"action":"review","profileId":"p","requestId":"r"});
        body.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        body
    };
    let gestures = [
        ask("send", json!({"agent":"claude","text":"Which orders?"})),
        // A proposed question is a Send of its own words, and a Send names its agent.
        ask("send", json!({"agent":"claude","text":"Which are late?"})),
        ask("send", json!({"agent":"codex-cli","text":"Which orders?"})),
        json!({"action":"ask","input":{"action":"share","conversationId":"a","share":true}}),
        ask("shareResult", json!({"requestId":"r"})),
        ask("shareResult", json!({"requestId":"s"})),
        review(json!({"decision":"reject","reason":"Which orders?"})),
        review(json!({"decision":"approve"})),
        review(json!({"decision":"confirm"})),
    ];
    for (i, made) in gestures.iter().enumerate() {
        for (j, wanted) in gestures.iter().enumerate() {
            assert!(needs_gesture(wanted, false));
            let mut pending = Some((Instant::now(), made.clone()));
            assert_eq!(consume_gesture(wanted, &mut pending).is_ok(), i == j);
        }
    }
}

#[test]
fn key_pages_accept_only_the_model_and_its_own_gesture() {
    use serde_json::json;
    let page = |model: &str| json!({"action":"openModelKeys","model":model});
    let gemini = page("gemini-decision-2");
    let jev = page("jev-1.16.0");
    assert_eq!(
        key_page(&gemini).unwrap().as_str(),
        "https://aistudio.google.com/apikey"
    );
    assert_eq!(
        key_page(&jev).unwrap().as_str(),
        "https://console.typesafe.ai/keys"
    );
    let mut extra = jev.clone();
    extra["url"] = json!("https://example.org/");
    for action in [
        page("unknown"),
        page("kev"),
        extra,
        json!({"model":"jev-1.16.0"}),
    ] {
        assert!(key_page(&action).is_err());
    }
    let mut pending = Some((Instant::now(), gemini));
    assert!(consume_gesture(&jev, &mut pending).is_err());
    assert!(consume_gesture(&jev, &mut None).is_err());
}

#[test]
fn a_hidden_or_unfocused_window_decides_nothing() {
    use serde_json::json;
    let allowed =
        |body: &Value, visible, focused| attended(body, || Ok(visible), || Ok(focused)).is_ok();
    let reviews = [
        "approve", "confirm", "run", "reject", "stop", "dismiss", "takeOver",
    ];
    let others = [
        "mode",
        "autoMode",
        "connect",
        "disconnect",
        "save",
        "openModelKeys",
        "testModel",
        "saveModel",
        "settings",
        "orderConnections",
        "saveTag",
        "deleteTag",
        "permissions",
        "setTabOrder",
        "serviceAction",
        "installUpdate",
        "remove",
        "forget",
        "revoke",
        "withdraw",
        "quit",
    ];
    let reviews = reviews.map(|d| json!({"action":"review","decision":d}));
    for body in reviews
        .into_iter()
        .chain(others.map(|a| json!({"action":a})))
    {
        assert!(allowed(&body, true, true), "{body}");
        assert!(!allowed(&body, false, true), "{body}");
        assert!(!allowed(&body, true, false), "{body}");
        assert!(!allowed(&body, false, false), "{body}");
        let unknown = || Err(tauri::Error::WindowNotFound);
        assert!(attended(&body, unknown, || Ok(true)).is_err(), "{body}");
        assert!(attended(&body, || Ok(true), unknown).is_err(), "{body}");
    }
    assert!(!decides(&json!({"action":"setLastConnection"})));
    for action in ["accesses", "history", "service", "setLastConnection"] {
        assert!(allowed(&json!({"action":action}), false, false), "{action}");
    }
}

#[test]
fn gestures_cover_mode_changes_and_each_approval_step() {
    use serde_json::json;
    for action in ["mode", "autoMode", "connect"] {
        assert!(needs_gesture(&json!({"action":action}), false));
    }
    for decision in ["approve", "confirm", "run"] {
        assert!(needs_gesture(
            &json!({"action":"review","decision":decision}),
            false
        ));
    }
    for decision in ["reject", "dismiss", "stop"] {
        assert!(!needs_gesture(
            &json!({"action":"review","decision":decision}),
            true
        ));
    }
    let note =
        json!({"action":"review","decision":"reject","reference":"one","reason":"Count only"});
    assert!(needs_gesture(&note, false));
    assert!(consume_gesture(&note, &mut None).is_err());
    let mut pending = Some((Instant::now(), note.clone()));
    assert!(consume_gesture(&note, &mut pending).is_ok());
    assert!(!needs_gesture(&json!({"action":"disconnect"}), true));
}

#[test]
fn a_test_result_needs_a_new_save_click_even_with_protection_on() {
    use serde_json::json;
    let save = json!({"action":"save","testId":"one","readOnly":true});
    assert!(needs_gesture(&save, false));
    for test in ["one", "two"] {
        let click = json!({"action":"save","testId":test,"editId":null,"readOnly":true});
        assert_eq!(
            consume_gesture(&save, &mut Some((Instant::now(), click))).is_ok(),
            test == "one"
        );
    }
}

#[test]
fn removing_protection_needs_a_click_for_this_edit() {
    use serde_json::json;
    let save = json!({"action":"save","editId":"one","readOnly":false,"fields":{}});
    assert!(needs_gesture(&save, true));
    assert!(!needs_gesture(&save, false));
    assert!(!needs_gesture(
        &json!({"action":"save","readOnly":true}),
        true
    ));
    assert!(consume_gesture(&save, &mut None).is_err());
    for edit in ["two", "one"] {
        let click = json!({"action":"save","editId":edit,"readOnly":false});
        let mut pending = Some((Instant::now(), click));
        assert_eq!(consume_gesture(&save, &mut pending).is_ok(), edit == "one");
    }
}

#[test]
fn waiving_auto_stop_needs_its_own_click_on_the_same_request() {
    for decision in ["approve", "confirm", "run"] {
        let ordinary = serde_json::json!({"action":"review","reference":"one","decision":decision});
        let mut exempt = ordinary.clone();
        exempt["withoutAutoStop"] = Value::Bool(true);
        assert!(needs_gesture(&exempt, false));
        let mut other = exempt.clone();
        other["reference"] = Value::String("two".into());
        for (clicked, sent) in [
            (&ordinary, &exempt),
            (&exempt, &ordinary),
            (&exempt, &other),
        ] {
            let mut gesture = Some((Instant::now(), clicked.clone()));
            assert!(consume_gesture(sent, &mut gesture).is_err());
            assert!(consume_gesture(clicked, &mut gesture).is_err());
        }
        let mut gesture = Some((Instant::now(), exempt.clone()));
        assert!(consume_gesture(&exempt, &mut gesture).is_ok());
        assert!(consume_gesture(&exempt, &mut gesture).is_err());
    }
}

#[test]
fn a_gesture_is_short_lived_and_single_use_for_exactly_one_action() {
    let action = serde_json::json!({"action":"review","reference":"one","decision":"approve"});
    let mut gesture = Some((Instant::now(), action.clone()));
    assert!(consume_gesture(&serde_json::json!({"action":"mode"}), &mut gesture).is_err());
    assert!(consume_gesture(&action, &mut gesture).is_err());
    gesture = Some((Instant::now() - Duration::from_secs(2), action.clone()));
    assert!(consume_gesture(&action, &mut gesture).is_err());
    gesture = Some((Instant::now(), action.clone()));
    assert!(consume_gesture(&action, &mut gesture).is_ok());
    assert!(consume_gesture(&action, &mut gesture).is_err());
}

#[test]
fn a_proof_needs_a_click_on_that_very_offer() {
    use serde_json::json;
    let click = json!({"action":"trust","offer":"one"});
    let mut body = json!({"action":"trust","offer":"one","password":"","fields":{}});
    assert!(needs_gesture(&body, false));
    assert!(attended(&body, || Ok(false), || Ok(true)).is_err());
    let mut pending = Some((Instant::now(), click.clone()));
    assert!(consume_gesture(&body, &mut pending).is_ok());
    assert!(consume_gesture(&body, &mut pending).is_err());
    // A click on another button, or on an earlier offer, proves nothing.
    for other in [
        json!({"action":"trust","offer":"two"}),
        json!({"action":"save","editId":null,"readOnly":false}),
    ] {
        assert!(consume_gesture(&body, &mut Some((Instant::now(), other))).is_err());
    }
    body["offer"] = json!("two");
    assert!(consume_gesture(&body, &mut Some((Instant::now(), click))).is_err());
}

#[test]
fn only_the_main_document_can_invoke_commands() {
    let json = InvokeBody::Json(serde_json::json!({"action": "version"}));
    assert!(local_request("main", LOCAL, &json).is_ok());
    assert!(local_request("other", LOCAL, &json).is_err());
    assert!(local_request("main", "tauri://localhost/other", &json).is_err());
    assert!(local_request("main", "https://localhost/", &json).is_err());
    assert!(local_request("main", LOCAL, &InvokeBody::Raw(vec![])).is_err());
}

#[cfg(not(feature = "proof"))]
fn setup(app: &tauri::App, _: &mut WindowConfig) -> tauri::Result<std::path::PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let root = app.path().app_data_dir()?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    Ok(root)
}

// A refused Keychain prompt is often a misclick: ask again rather than exit with nothing shown.
// `None` means the person chose Quit.
fn retry<T>(
    mut open: impl FnMut() -> Result<T, OpenError>,
    mut again: impl FnMut() -> bool,
) -> Option<Result<T, ()>> {
    loop {
        match open() {
            Ok(value) => return Some(Ok(value)),
            Err(OpenError::Refused) if again() => (),
            Err(OpenError::Refused) => return None,
            Err(OpenError::Other) => return Some(Err(())),
        }
    }
}

#[cfg(not(feature = "proof"))]
fn keychain_refused() -> bool {
    unsafe extern "C" {
        fn keychain_retry() -> bool;
    }
    unsafe { keychain_retry() }
}

#[cfg(feature = "proof")]
fn keychain_refused() -> bool {
    false
}

#[test]
fn a_refused_keychain_asks_again_until_declined() {
    let mut attempts = 0;
    let opened = retry(
        || {
            attempts += 1;
            if attempts < 3 {
                Err(OpenError::Refused)
            } else {
                Ok(attempts)
            }
        },
        || true,
    );
    assert_eq!(opened, Some(Ok(3)));
    let mut asked = 0;
    let mut ask = || {
        asked += 1;
        asked < 2
    };
    assert_eq!(retry(|| Err::<(), _>(OpenError::Refused), &mut ask), None);
    let other = retry(|| Err::<(), _>(OpenError::Other), &mut ask);
    assert_eq!((other, asked), (Some(Err(())), 2));
}

fn fit_window(config: &mut WindowConfig, work: tauri::LogicalSize<f64>) {
    config.width = config.width.min(work.width);
    if work.height < config.height {
        // AppKit would grow the window back under the Dock if the minimum were taller.
        config.min_height = config.min_height.map(|min| min.min(work.height));
        config.height = config.min_height.unwrap_or(work.height);
    }
}

#[test]
fn launch_fits_the_work_area_in_points() {
    let app: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let size = |w, h| {
        let mut config: WindowConfig =
            serde_json::from_value(app["app"]["windows"][0].clone()).unwrap();
        assert_eq!(
            (config.min_width, config.min_height),
            (Some(440.), Some(760.))
        );
        assert!(!config.create);
        fit_window(&mut config, tauri::LogicalSize::new(w, h));
        (config.width, config.height, config.min_height.unwrap())
    };
    assert_eq!(size(1400., 800.), (1200., 800., 760.));
    assert_eq!(size(1280., 780.), (1200., 760., 760.));
    assert_eq!(size(1000., 760.), (1000., 760., 760.));
    assert_eq!(size(1280., 700.), (1200., 700., 700.));
}

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--watch-group")) {
        gatekeeper_app::watch_group();
        std::process::exit(1);
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--watch-agent")) {
        gatekeeper_app::watch_agent(std::env::args_os().skip(2));
        std::process::exit(1);
    }
    #[cfg(feature = "proof")]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--fixture")) {
        std::process::exit(if proof::commands::helper().is_ok() {
            0
        } else {
            1
        });
    }
    let arg = std::env::args_os().nth(1);
    if let Some(change) = match arg.as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("--read") => Some(false),
        Some("--write") => Some(true),
        _ => None,
    } {
        std::process::exit(if postgres::read::from_host(change).is_ok() {
            0
        } else {
            1
        });
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--test-connection")) {
        std::process::exit(if postgres::probe().is_ok() { 0 } else { 1 });
    }
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "proof"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .invoke_handler(tauri::generate_handler![shell])
        .setup(|app| {
            #[cfg(feature = "proof")]
            use proof::setup;
            let mut config = app.config().app.windows[0].clone();
            if let Some(screen) = app.primary_monitor()? {
                fit_window(
                    &mut config,
                    screen.work_area().size.to_logical(screen.scale_factor()),
                );
            }
            let root = setup(app, &mut config)?;
            match Launch::acquire(&root) {
                Ok(launch) => {
                    let opened = retry(
                        || profiles::Profiles::open(&root, launch.installation_id),
                        keychain_refused,
                    );
                    // Quit leaves before any window, as a second launch does.
                    let Some(profiles) = opened else {
                        std::process::exit(0)
                    };
                    let profiles = profiles
                        .map_err(|()| std::io::Error::other("profile storage unavailable"))?;
                    let relay = std::env::current_exe()?.with_file_name("gatekeeper-relay");
                    let entry = relay.with_file_name(if cfg!(feature = "proof") {
                        "test-service"
                    } else {
                        "gatekeeper-service"
                    });
                    let host = Arc::new(Mutex::new(
                        Host::start(root.clone(), launch, profiles, relay, entry)
                            .map_err(|_| std::io::Error::other("service unavailable"))?,
                    ));
                    #[cfg(feature = "proof")]
                    proof::seed(&host)
                        .map_err(|_| std::io::Error::other("invalid proof settings"))?;
                    gatekeeper_app::usage::schedule(root, app.package_info().version.to_string());
                    app.manage(AuditSave::default());
                    app.manage(host)
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::process::exit(if Host::show_existing(&root) { 0 } else { 1 })
                }
                Err(e) => return Err(e.into()),
            };
            #[cfg(not(feature = "proof"))]
            app.manage(gatekeeper_app::update::Updates::new(
                gatekeeper_app::update::enabled(app.handle()),
                gatekeeper_app::update::misplaced(&std::env::current_exe()?),
            ));
            let window = WebviewWindowBuilder::from_config(app, &config)?
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(15., 17.))
                .incognito(true)
                .disable_drag_drop_handler()
                .on_navigation(|url| url.as_str() == LOCAL)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            window.with_webview(|web| unsafe {
                unsafe extern "C" {
                    fn bind_gestures(
                        ptr: *mut std::ffi::c_void,
                        accept: extern "C" fn(*const u8, usize),
                        proof: bool,
                        script: *const std::ffi::c_char,
                    );
                }
                let script = std::ffi::CString::new(include_str!("../gestures.js")).unwrap();
                bind_gestures(
                    web.inner().cast(),
                    record_gesture,
                    cfg!(feature = "proof"),
                    script.as_ptr(),
                );
            })?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("app failed")
        .run(|app, event| {
            desktop::event(app, event);
        });
}
