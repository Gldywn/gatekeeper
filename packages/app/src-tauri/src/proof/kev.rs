use super::Run;
use crate::{Arc, Host, Mutex};
use serde_json::Value;
use std::{
    ffi::c_char,
    fs, thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};

unsafe extern "C" {
    fn sandbox_check(pid: i32, operation: *const c_char, kind: i32, ...) -> i32;
}

pub(super) fn exercise(window: &WebviewWindow, step: &str) -> Result<String, ()> {
    let state = window.state::<Arc<Mutex<Host>>>();
    let kev = || {
        let report = state.lock().map_err(|_| ())?.kev();
        Ok::<_, ()>(report)
    };
    match step {
        "untouched" => {
            // Opening the page must not have downloaded, installed or started anything.
            if kev()? != (false, false, None) {
                return Err(());
            }
            println!("verified no transfer before Download");
        }
        "scored" => {
            let until = Instant::now() + Duration::from_secs(600);
            // After a restart nothing has loaded the model yet.
            while !state.lock().map_err(|_| ())?.wake_kev() {
                if Instant::now() >= until {
                    return Err(());
                }
                thread::sleep(Duration::from_millis(250));
            }
            let root = &window.state::<Run>().root;
            let answer = root.join("prove-kev.json");
            let _ = fs::remove_file(&answer);
            fs::write(root.join("prove-kev"), []).map_err(|_| ())?;
            while !answer.exists() {
                if Instant::now() >= until {
                    return Err(());
                }
                thread::sleep(Duration::from_millis(250));
            }
            let text = fs::read_to_string(answer).map_err(|_| ())?;
            println!("kev report {text}");
            let report: Value = serde_json::from_str(&text).map_err(|_| ())?;
            let (true, false, Some(pid)) = kev()? else {
                return Err(());
            };
            // Only a Developer ID helper runs in the App Sandbox. kev:proof knows which one it is.
            let sandboxed = unsafe { sandbox_check(pid, std::ptr::null(), 0) } == 1;
            println!("kev pid={pid} sandboxed={sandboxed}");
            if report["ok"] != true {
                return Err(());
            }
            println!("verified the scorer through the app");
        }
        "removed" => {
            if kev()? != (false, false, None) {
                return Err(());
            }
            println!("verified removal of the files and the process");
        }
        "restored" => {
            let (true, false, Some(_)) = kev()? else {
                return Err(());
            };
            println!("verified a restart from the installed files");
        }
        _ => return Err(()),
    }
    Ok(String::new())
}
