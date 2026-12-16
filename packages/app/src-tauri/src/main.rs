pub mod launch;

use launch::Launch;
use std::fs::DirBuilder;
use std::os::unix::fs::DirBuilderExt;
use tauri::{
    Manager, TitleBarStyle, WebviewWindow, WebviewWindowBuilder,
    ipc::{InvokeBody, Request},
    webview::NewWindowResponse,
};

const LOCAL: &str = "tauri://localhost/";

#[tauri::command]
fn shell(window: WebviewWindow, request: Request<'_>) -> Result<(), ()> {
    if window.label() != "main" || window.url().map_err(|_| ())?.as_str() != LOCAL {
        return Err(());
    }
    let InvokeBody::Json(body) = request.body() else {
        return Err(());
    };
    if body != &serde_json::json!({"action": "close"}) {
        return Err(());
    }
    window.close().map_err(|_| ())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![shell])
        .setup(|app| {
            let root = app.path().app_data_dir()?;
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&root)?;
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
                .inner_size(1000., 760.)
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
