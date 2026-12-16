pub mod launch;
#[cfg(feature = "proof")]
mod proof;

use launch::Launch;
use tauri::{
    Manager, TitleBarStyle, WebviewWindow, WebviewWindowBuilder,
    ipc::{InvokeBody, Request},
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

#[tauri::command(async)]
fn shell(window: WebviewWindow, request: Request<'_>) -> Result<String, ()> {
    let body = local_request(
        window.label(),
        window.url().map_err(|_| ())?.as_str(),
        request.body(),
    )?;
    if body == &serde_json::json!({"action": "version"}) {
        return Ok(window.package_info().version.to_string());
    }
    #[cfg(feature = "proof")]
    return proof::capture(window, body);
    #[cfg(not(feature = "proof"))]
    Err(())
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
fn setup(app: &tauri::App) -> tauri::Result<(std::path::PathBuf, f64)> {
    use std::os::unix::fs::DirBuilderExt;
    let root = app.path().app_data_dir()?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    Ok((root, 1000.))
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![shell])
        .setup(|app| {
            #[cfg(feature = "proof")]
            use proof::setup;
            let (root, width) = setup(app)?;
            match Launch::acquire(&root) {
                Ok(launch) => app.manage(launch),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::process::exit(0),
                Err(e) => return Err(e.into()),
            };
            WebviewWindowBuilder::new(app, "main", Default::default())
                .title("Gatekeeper")
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(15., 17.))
                .inner_size(width, 760.)
                .min_inner_size(440., 440.)
                .center()
                .incognito(true)
                .disable_drag_drop_handler()
                .on_navigation(|url| url.as_str() == LOCAL)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("app failed");
}
