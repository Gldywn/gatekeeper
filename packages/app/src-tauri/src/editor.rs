use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::Emitter;
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Layout {
    action: String,
    edit_id: Option<Uuid>,
    attempt: Option<Uuid>,
    offer: Option<Uuid>,
    session: Option<Uuid>,
    areas: Vec<Area>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Area {
    kind: String,
    index: usize,
    disabled: bool,
    rect: [f64; 4],
}

unsafe extern "C" {
    fn layout_controls(
        window: *mut std::ffi::c_void,
        data: *const u8,
        size: usize,
        font: *const u8,
        length: usize,
        ui_font: *const u8,
        ui_length: usize,
        callback: extern "C" fn(*const u8, usize),
    );
    fn reveal_tail(id: *const libc::c_char, bytes: *const u8, len: usize) -> bool;
    fn confirm_setup(message: *const u8, len: usize) -> bool;
}

pub fn layout(window: &WebviewWindow, body: &Value) -> Result<Value, ()> {
    let host = window.state::<Arc<Mutex<Host>>>();
    if matches!(
        body["action"].as_str(),
        Some("testProgress" | "cancelOpening")
    ) {
        let id: Uuid = serde_json::from_value(body["attempt"].clone()).map_err(|_| ())?;
        if body != &json!({"action":body["action"],"attempt":id}) {
            return Err(());
        }
        let mut host = host.lock().map_err(|_| ())?;
        return if body["action"] == "testProgress" {
            host.test_progress(id)
        } else {
            host.local_action("cancel", id)
        };
    }
    let layout = Layout::deserialize(body).map_err(|_| ())?;
    for area in &layout.areas {
        if area.rect.iter().any(|d| !d.is_finite() || d.abs() > 1e6)
            || !matches!(
                area.kind.as_str(),
                "line"
                    | "terminal"
                    | "add"
                    | "choice"
                    | "menu"
                    | "up"
                    | "down"
                    | "remove"
                    | "test"
                    | "trust"
                    | "save"
                    | "retry"
                    | "output"
                    | "disconnect"
                    | "mask"
                    | "tail"
            )
        {
            return Err(());
        }
    }
    let mut native = json!(layout);
    if layout.action == "editor" {
        native["rows"] = host
            .lock()
            .map_err(|_| ())?
            .editor_steps(layout.session, layout.edit_id)?;
    }
    let data = serde_json::to_vec(&native).map_err(|_| ())?;
    let font = include_bytes!("../../../ui/src/assets/fonts/geist-mono-latin-wght-normal.woff2");
    let ui_font = include_bytes!("../../../ui/src/assets/fonts/geist-latin-wght-normal.woff2");
    window
        .with_webview(move |web| unsafe {
            layout_controls(
                web.inner().cast(),
                data.as_ptr(),
                data.len(),
                font.as_ptr(),
                font.len(),
                ui_font.as_ptr(),
                ui_font.len(),
                receive,
            );
        })
        .map_err(|_| ())?;
    Ok(Value::Null)
}

fn emit(value: Value) {
    if let Some(app) = desktop::APP.get() {
        let _ = app.emit_to("main", "controls", value.to_string());
    }
}

// This callback is registered only with the native controls. Neither an IPC
// action nor an emitted event can supply the editor's rows or trigger a click.
extern "C" fn receive(data: *const u8, len: usize) {
    let Some(app) = desktop::APP.get() else {
        return;
    };
    let Ok(input) =
        serde_json::from_slice::<Value>(unsafe { std::slice::from_raw_parts(data, len) })
    else {
        return;
    };
    if input.get("choices").is_some() {
        emit(input);
        return;
    }
    let host = app.state::<Arc<Mutex<Host>>>().inner().clone();
    std::thread::spawn(move || {
        if input["action"] == "clear" {
            if let Ok(host) = host.lock() {
                host.clear_output();
            }
            emit(json!({"clear":true}));
            return;
        }
        let result = submit(&host, &input).unwrap_or(json!({"error":true}));
        if input["action"] == "output" {
            let (Some(text), Some(id)) = (result.as_str(), input["attempt"].as_str()) else {
                return;
            };
            let Ok(key) = std::ffi::CString::new(id) else {
                return;
            };
            let visible = unsafe { reveal_tail(key.as_ptr(), text.as_ptr(), text.len()) };
            emit(json!({"action":"output","attempt":id,"result":visible}));
            return;
        }
        emit(json!({"action":input["action"],"session":input["session"],"result":result}));
    });
}

fn submit(host: &Mutex<Host>, input: &Value) -> Result<Value, ()> {
    let action = input["action"].as_str().ok_or(())?;
    if matches!(action, "retry" | "output" | "disconnect") {
        let id = serde_json::from_value(input["attempt"].clone()).map_err(|_| ())?;
        return host.lock().map_err(|_| ())?.local_action(action, id);
    }
    if !matches!(action, "test" | "trust" | "save") || input["draft"]["editId"] != input["editId"] {
        return Err(());
    }
    let session = serde_json::from_value(input["session"].clone()).map_err(|_| ())?;
    let mut draft = input["draft"].clone();
    draft["action"] = json!(action);
    draft["confirmed"] = json!(false);
    // AppKit held the offer when the person pressed its button. The page cannot name another one,
    // nor turn a press on Test connection into a proof.
    draft["offer"] = if action == "trust" {
        input["offer"].clone()
    } else {
        Value::Null
    };
    let mut consent = None;
    loop {
        let (reply, probes) = {
            let mut host = Host::for_form(host, action != "save")?;
            (
                host.local_edit(session, &draft, &input["rows"], consent.as_ref())?,
                host.probes.clone(),
            )
        };
        let reply = Host::answer(host, reply, &probes)?;
        if reply["connected"] == false
            && let Ok(mut host) = host.lock()
        {
            host.failure(gatekeeper_app::usage::Failure::ConnectionTest);
        }
        if reply["weak"] != true && reply["warning"].is_null() {
            return Ok(reply);
        }
        let prompt =
            serde_json::to_vec(&json!({"warning":reply["warning"],"user":draft["fields"]["user"]}))
                .map_err(|_| ())?;
        if !unsafe { confirm_setup(prompt.as_ptr(), prompt.len()) } {
            return Ok(Value::Null);
        }
        if reply["weak"] == true {
            draft["confirmed"] = json!(true);
        } else {
            consent = Some(reply["warning"].clone());
        }
    }
}

#[test]
fn a_layout_names_a_real_attempt_or_none() {
    let layout = |attempt: Value| {
        Layout::deserialize(json!({"action":"layout","areas":[],"attempt":attempt})).is_ok()
    };
    assert!(layout(Value::Null) && layout(json!(Uuid::new_v4())));
    assert!(!layout(json!("")));
}
