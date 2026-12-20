// The plugin verifies the minisign signature. The bundle must also carry this app's own
// Developer ID team and identifier, so a stolen update key alone cannot ship code.
use crate::service::Host;
use serde_json::{Value, json};
use std::ffi::CString;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

const RELEASES: &str = "https://github.com/Gldywn/gatekeeper/releases/download/";
const TIMEOUT: Duration = Duration::from_secs(30);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

unsafe extern "C" {
    fn update_team() -> bool;
    fn update_signature(path: *const libc::c_char) -> bool;
}

fn log(stage: &str, error: impl std::fmt::Display) {
    eprintln!("update {stage} failed: {error}");
}

// The step the window names when an update fails.
pub type Cause = &'static str;

pub struct Staged {
    update: Update,
    bytes: Vec<u8>,
}

impl Staged {
    // The plugin verifies the bytes it downloads. `app` is the bundle the update replaces.
    // Only an archive announced under `source` is fetched at all.
    pub async fn download(
        update: Update,
        app: PathBuf,
        source: &str,
        accept: impl Fn(&Path) -> bool,
    ) -> Result<Self, Cause> {
        if !update.download_url.as_str().starts_with(source) {
            log(
                "download",
                format!("{} is not a release", update.download_url),
            );
            return Err("download");
        }
        let bytes = update.download(|_, _| (), || ()).await.map_err(|e| {
            let signed = matches!(
                e,
                Error::Minisign(_)
                    | Error::Base64(_)
                    | Error::SignatureUtf8(_)
                    | Error::SignedVersionMismatch { .. }
                    | Error::MissingSignedVersion
            );
            log("download", e);
            if signed { "signature" } else { "download" }
        })?;
        let scratch = Scratch::beside(&app).map_err(|()| "install")?;
        unpack(&bytes, &scratch.0)?;
        if !accept(&scratch.0) {
            log("check", "the bundle does not carry this app's signature");
            return Err("signature");
        }
        Ok(Self { update, bytes })
    }

    // The plugin verifies the same bytes again, then unpacks them as `unpack` did.
    pub fn install(&self) -> Result<(), ()> {
        self.update
            .install(&self.bytes)
            .map_err(|e| log("install", e))
    }
}

struct Scratch(PathBuf);

impl Scratch {
    // The same folder choice as the plugin's extraction, so both unpack onto the same
    // volume and file system.
    fn beside(app: &Path) -> Result<Self, ()> {
        let device = fs::symlink_metadata(app).map_err(|_| ())?.dev();
        let root = [
            Some(std::env::temp_dir()),
            app.parent().map(Path::to_path_buf),
        ]
        .into_iter()
        .flatten()
        .find(|dir| dir.metadata().is_ok_and(|m| m.dev() == device))
        .ok_or(())?;
        let path = root.join(format!(
            "gatekeeper-update-{}.app",
            uuid::Uuid::new_v4().simple()
        ));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|_| ())?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Mirrors the plugin's extraction so the bundle checked is the bundle installed. The plugin
// joins paths unchecked, so an entry that could leave the bundle is refused here first.
fn unpack(bytes: &[u8], bundle: &Path) -> Result<(), Cause> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    for entry in archive.entries().map_err(|_| "signature")? {
        let mut entry = entry.map_err(|_| "signature")?;
        let path: PathBuf = entry
            .path()
            .map_err(|_| "signature")?
            .iter()
            .skip(1)
            .collect();
        if !path.components().all(|c| matches!(c, Component::Normal(_)))
            || !matches!(
                entry.header().entry_type(),
                tar::EntryType::Regular | tar::EntryType::Directory
            )
        {
            log("check", "the archive has an entry outside the bundle");
            return Err("signature");
        }
        let target = bundle.join(&path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| "install")?;
        }
        entry.unpack(&target).map_err(|_| "install")?;
    }
    Ok(())
}

fn accepted(bundle: &Path) -> bool {
    CString::new(bundle.as_os_str().as_encoded_bytes())
        .is_ok_and(|path| unsafe { update_signature(path.as_ptr()) })
}

// The disk image and App Translocation's read-only copy cannot take an update, and an
// agent set up from there loses its relay once that volume goes away.
pub fn misplaced(path: &Path) -> bool {
    let Ok(path) = CString::new(path.as_os_str().as_encoded_bytes()) else {
        return true;
    };
    let mut volume: libc::statfs = unsafe { std::mem::zeroed() };
    let failed = unsafe { libc::statfs(path.as_ptr(), &mut volume) } != 0;
    failed || volume.f_flags & libc::MNT_RDONLY as u32 != 0
}

pub struct Updates {
    slot: Mutex<Slot>,
    misplaced: bool,
}

#[derive(Default)]
struct Slot {
    found: Option<Update>,
    staged: Option<Arc<Staged>>,
}

impl Updates {
    pub fn new(misplaced: bool) -> Self {
        Self {
            slot: Mutex::default(),
            misplaced,
        }
    }
}

// Ad hoc and proof builds have no team to require, and a build without the release key
// cannot verify anything: neither ever checks.
pub fn enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    let key = app.config().plugins.0.get("updater");
    let keyed = key.is_some_and(|k| k["pubkey"].as_str().is_some_and(|s| !s.is_empty()));
    keyed && unsafe { update_team() }
}

fn check<R: Runtime>(app: &AppHandle<R>) -> Result<bool, ()> {
    let updater = app
        .updater_builder()
        .configure_client(|client| client.connect_timeout(TIMEOUT).read_timeout(TIMEOUT))
        .build()
        .map_err(|e| log("check", e))?;
    let found = tauri::async_runtime::block_on(updater.check()).map_err(|e| log("check", e))?;
    let updates = app.state::<Updates>();
    let mut slot = updates.slot.lock().map_err(|_| ())?;
    // A release pointed back to an older one withdraws what was downloaded.
    if slot.staged.as_ref().map(|s| &s.update.version) != found.as_ref().map(|u| &u.version) {
        slot.staged = None;
    }
    slot.found = found;
    Ok(slot.found.is_some())
}

// A command runs on the async runtime, which cannot block on itself.
fn off_runtime<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, ()> {
    std::thread::spawn(work).join().map_err(|_| ())
}

// At launch, then once a day while the app runs, silently unless there is an update. A
// monotonic clock stops while the Mac sleeps, so the wall clock decides when a day passed.
pub fn schedule<R: Runtime>(app: AppHandle<R>) {
    if app.state::<Updates>().misplaced {
        return;
    }
    std::thread::spawn(move || {
        let mut next = SystemTime::now();
        loop {
            if SystemTime::now() >= next {
                next = SystemTime::now() + DAY;
                if check(&app) == Ok(true) {
                    let _ = app.emit_to("main", "desktop", "update");
                }
            }
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

// Check for Updates… is the only check that answers when nothing is new.
pub fn check_now<R: Runtime>(app: &AppHandle<R>) -> Result<Value, ()> {
    if app.state::<Updates>().misplaced {
        return Ok(json!("misplaced"));
    }
    let app = app.clone();
    let found = off_runtime(move || check(&app))??;
    Ok(json!(if found { "available" } else { "current" }))
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> Result<Value, ()> {
    let updates = app.state::<Updates>();
    let available = updates.slot.lock().map_err(|_| ())?.found.is_some();
    Ok(json!({"available": available, "misplaced": updates.misplaced}))
}

// Checks the update first, then lets the service go as its restart does: a running read
// keeps everything as it is, and the reply names its connection.
pub fn install<R: Runtime>(app: &AppHandle<R>, host: &Mutex<Host>) -> Result<Value, ()> {
    let updates = app.state::<Updates>();
    let wanted = {
        let slot = updates.slot.lock().map_err(|_| ())?;
        match (&slot.found, &slot.staged) {
            (_, Some(_)) => None,
            (Some(update), None) => Some(update.clone()),
            (None, None) => return Err(()),
        }
    };
    if let Some(update) = wanted {
        let current = tauri::utils::platform::current_exe().map_err(|_| ())?;
        let path = tauri_plugin_updater::extract_path_from_executable(&current).map_err(|_| ())?;
        let download = move || {
            tauri::async_runtime::block_on(Staged::download(update, path, RELEASES, accepted))
        };
        let staged = match off_runtime(download)? {
            Ok(staged) => staged,
            Err(cause) => return Ok(json!({"failed": cause})),
        };
        let mut slot = updates.slot.lock().map_err(|_| ())?;
        if slot.found.as_ref().map(|u| &u.version) != Some(&staged.update.version) {
            return Err(());
        }
        slot.staged = Some(Arc::new(staged));
    }
    let staged = updates
        .slot
        .lock()
        .map_err(|_| ())?
        .staged
        .clone()
        .ok_or(())?;
    if let Some(reply) = host.lock().map_err(|_| ())?.stop_for_update()? {
        return Ok(reply);
    }
    if staged.install().is_err() {
        host.lock().map_err(|_| ())?.resume_after_update();
        return Ok(json!({"failed": "install"}));
    }
    app.request_restart();
    Ok(true.into())
}

#[cfg(test)]
mod tests;
