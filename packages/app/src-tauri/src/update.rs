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
use tauri::async_runtime::{JoinHandle, block_on, channel, spawn};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::{Error, Update, Updater, UpdaterBuilder, UpdaterExt};
use uuid::Uuid;

const RELEASES: &str = "https://github.com/Gldywn/gatekeeper/releases/download/";
const TIMEOUT: Duration = Duration::from_secs(30);
// Bound transfers that trickle in below the read timeout, so one cannot hold every later check.
const CHECK: Duration = Duration::from_secs(60);
const DOWNLOAD: Duration = Duration::from_secs(15 * 60);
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
        mut update: Update,
        app: PathBuf,
        source: &str,
        limit: Duration,
        accept: impl Fn(&Path) -> bool,
    ) -> Result<Self, Cause> {
        if !update.download_url.as_str().starts_with(source) {
            log(
                "download",
                format!("{} is not a release", update.download_url),
            );
            return Err("download");
        }
        update.timeout = Some(limit);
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

// Ad hoc and proof builds have no team to require, and a build without the release key
// cannot verify anything: neither ever checks.
pub fn enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    let key = app.config().plugins.0.get("updater");
    let keyed = key.is_some_and(|k| k["pubkey"].as_str().is_some_and(|s| !s.is_empty()));
    keyed && unsafe { update_team() }
}

pub struct Updates {
    slot: Mutex<Slot>,
    // An async lock, so that a cancelled check also stops waiting for its turn.
    checking: tauri::async_runtime::Mutex<()>,
    on: bool,
    misplaced: bool,
}

#[derive(Default)]
struct Slot {
    found: Option<Update>,
    staged: Option<Arc<Staged>>,
    offer: bool,
    // The manual check behind the last result, until an automatic check shares that result.
    raised: Option<Uuid>,
    // The manual check that runs. Only its holder may publish a manual result.
    manual: Option<(Uuid, JoinHandle<()>)>,
    cancelled: Option<Uuid>,
    installing: bool,
    checks: u64,
}

impl Updates {
    pub fn new(on: bool, misplaced: bool) -> Self {
        Self {
            slot: Mutex::default(),
            checking: Default::default(),
            on,
            misplaced,
        }
    }

    pub fn on(&self) -> bool {
        self.on && !self.misplaced
    }

    // On a read-only volume the menu item stays, to explain the move.
    pub fn listed(&self) -> bool {
        self.on
    }

    // An offer waits until the window can show it, and is shown once.
    pub fn take_offer(&self) -> bool {
        self.slot
            .lock()
            .is_ok_and(|mut slot| std::mem::take(&mut slot.offer))
    }

    // Taken when a check is asked for: a check that ends in between answers for both.
    pub(crate) fn started(&self) -> u64 {
        self.slot.lock().map_or(0, |slot| slot.checks)
    }

    // One manual check at a time, and none that was cancelled before it got here.
    fn reserve(&self, id: Uuid, start: impl FnOnce(u64) -> JoinHandle<()>) -> Result<(), ()> {
        let mut slot = self.slot.lock().map_err(|_| ())?;
        if slot.manual.is_some() || slot.cancelled == Some(id) {
            return Err(());
        }
        slot.manual = Some((id, start(slot.checks)));
        Ok(())
    }

    fn release(&self, id: Uuid) {
        if let Ok(mut slot) = self.slot.lock() {
            slot.manual.take_if(|(running, _)| *running == id);
        }
    }

    // Dropping the task closes its connection, and the slot lock orders this with the result.
    pub fn cancel(&self, id: Uuid) {
        let Ok(mut slot) = self.slot.lock() else {
            return;
        };
        slot.cancelled = Some(id);
        if let Some((_, task)) = slot.manual.take_if(|(running, _)| *running == id) {
            task.abort();
        }
        if slot.raised == Some(id) {
            slot.offer = false;
        }
    }

    // One install at a time, until it fails or the app restarts. `None` means already staged.
    pub(crate) fn begin(&self) -> Result<Option<Update>, ()> {
        let mut slot = self.slot.lock().map_err(|_| ())?;
        if slot.installing {
            return Err(());
        }
        let wanted = match (&slot.found, &slot.staged) {
            (_, Some(_)) => None,
            (Some(update), None) => Some(update.clone()),
            (None, None) => return Err(()),
        };
        slot.installing = true;
        Ok(wanted)
    }

    pub(crate) fn end(&self) {
        if let Ok(mut slot) = self.slot.lock() {
            slot.installing = false;
        }
    }

    // A check during the download may have found another release or none.
    pub(crate) fn stage(&self, staged: Staged) -> Result<Arc<Staged>, ()> {
        let mut slot = self.slot.lock().map_err(|_| ())?;
        if slot.found.as_ref().map(|u| &u.version) != Some(&staged.update.version) {
            return Err(());
        }
        Ok(slot.staged.insert(Arc::new(staged)).clone())
    }

    // The one point where an install binds to its release, with the host held and before the
    // drain: a release withdrawn meanwhile installs nothing. A check after it changes only
    // what the next attempt installs.
    pub(crate) fn commit(&self, staged: &Arc<Staged>) -> bool {
        self.slot.lock().is_ok_and(|slot| {
            slot.staged.as_ref().is_some_and(|s| Arc::ptr_eq(s, staged))
                && slot.found.as_ref().map(|u| &u.version) == Some(&staged.update.version)
        })
    }
}

// An automatic check, which nothing cancels.
pub(crate) fn check(
    updates: &Updates,
    started: u64,
    updater: Result<Updater, ()>,
) -> Result<bool, ()> {
    block_on(run_check(updates, None, started, updater))
}

// One check at a time, so a slower check cannot overwrite a newer result.
async fn run_check(
    updates: &Updates,
    manual: Option<Uuid>,
    started: u64,
    updater: Result<Updater, ()>,
) -> Result<bool, ()> {
    let _turn = updates.checking.lock().await;
    {
        let mut slot = updates.slot.lock().map_err(|_| ())?;
        // The check that ended meanwhile already raised its offer, so it shows once.
        if slot.checks != started {
            // Unless it was cancelled, which withdrew the offer this one still owes.
            let raised = slot.raised.take();
            if raised.is_some() && raised == slot.cancelled {
                slot.offer = slot.found.is_some();
            }
            return Ok(slot.found.is_some());
        }
    }
    let found = updater?.check().await.map_err(|e| log("check", e))?;
    let mut slot = updates.slot.lock().map_err(|_| ())?;
    if manual.is_some() && slot.manual.as_ref().map(|(id, _)| *id) != manual {
        return Err(());
    }
    slot.checks += 1;
    // A release pointed back to an older one withdraws what was downloaded.
    if slot.staged.as_ref().map(|s| &s.update.version) != found.as_ref().map(|u| &u.version) {
        slot.staged = None;
    }
    // An automatic offer that still waits for the window survives a cancelled manual check.
    if !slot.offer || slot.raised.is_some() {
        slot.raised = manual;
    }
    slot.offer = found.is_some();
    slot.found = found;
    Ok(slot.offer)
}

fn settings(builder: UpdaterBuilder, limit: Duration) -> UpdaterBuilder {
    builder
        .configure_client(|client| client.connect_timeout(TIMEOUT).read_timeout(TIMEOUT))
        .timeout(limit)
}

fn updater<R: Runtime>(app: &AppHandle<R>) -> Result<Updater, ()> {
    settings(app.updater_builder(), CHECK)
        .build()
        .map_err(|e| log("check", e))
}

// A command runs on the async runtime, which cannot block on itself.
fn off_runtime<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, ()> {
    std::thread::spawn(work).join().map_err(|_| ())
}

// A monotonic clock stops while the Mac sleeps, so the wall clock decides when a day passed.
pub struct Schedule(SystemTime);

impl Schedule {
    fn due(&mut self, now: SystemTime) -> bool {
        if now < self.0 {
            return false;
        }
        self.0 = now + DAY;
        true
    }
}

// At launch, then once a day while the app runs, silently unless there is an update.
pub fn schedule<R: Runtime>(app: AppHandle<R>) {
    if !app.state::<Updates>().on() {
        return;
    }
    std::thread::spawn(move || {
        let mut next = Schedule(SystemTime::now());
        loop {
            if next.due(SystemTime::now()) {
                let updates = app.state::<Updates>();
                if check(&updates, updates.started(), updater(&app)) == Ok(true) {
                    let _ = app.emit_to("main", "desktop", "update");
                }
            }
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

// Check for Updates… is the only check that answers when nothing is new.
pub async fn check_now<R: Runtime>(app: &AppHandle<R>, id: Uuid) -> Result<Value, ()> {
    let updates = app.state::<Updates>();
    if updates.on && updates.misplaced {
        return Ok(json!("misplaced"));
    }
    if !updates.on() {
        return Err(());
    }
    let found = check_manually(app, id, updater(app)).await?;
    Ok(json!(if found { "available" } else { "current" }))
}

// Its own task, so that `Updates::cancel` can end it wherever it waits. The command awaits it
// without holding a runtime worker, which the cancellation needs.
async fn check_manually<R: Runtime>(
    app: &AppHandle<R>,
    id: Uuid,
    updater: Result<Updater, ()>,
) -> Result<bool, ()> {
    let updates = app.state::<Updates>();
    let (answer, mut result) = channel(1);
    let host = app.clone();
    updates.reserve(id, |started| {
        spawn(async move {
            let updates = host.state::<Updates>();
            let found = run_check(&updates, Some(id), started, updater).await;
            let _ = answer.send(found).await;
        })
    })?;
    let found = result.recv().await;
    updates.release(id);
    found.ok_or(())?
}

pub fn state<R: Runtime>(app: &AppHandle<R>) -> Value {
    json!({"misplaced": app.state::<Updates>().misplaced})
}

pub fn offer<R: Runtime>(app: &AppHandle<R>) -> Value {
    json!(app.state::<Updates>().take_offer())
}

#[derive(Debug, PartialEq)]
pub(crate) enum Replaced {
    Withdrawn,
    Held(Value),
    Failed { quit: bool },
    Installed { quit: bool },
}

// The service lets go as for a restart, and a quit during the installer waits for it.
pub(crate) fn replace(
    host: &Mutex<Host>,
    consent: bool,
    commit: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), ()>,
) -> Result<Replaced, ()> {
    {
        let mut host = host.lock().map_err(|_| ())?;
        if !commit() {
            return Ok(Replaced::Withdrawn);
        }
        if let Some(reply) = host.stop_for_update(consent)? {
            return Ok(Replaced::Held(reply));
        }
    }
    if install().is_err() {
        let quit = host.lock().map_err(|_| ())?.resume_after_update();
        return Ok(Replaced::Failed { quit });
    }
    let quit = host.lock().map_err(|_| ())?.finish_update();
    Ok(Replaced::Installed { quit })
}

// Without `consent`, waiting requests hold the install and the reply says so: the person
// decides before any is declined.
pub fn install<R: Runtime>(
    app: &AppHandle<R>,
    host: &Mutex<Host>,
    consent: bool,
) -> Result<Value, ()> {
    let updates = app.state::<Updates>();
    if !updates.on() {
        return Err(());
    }
    let wanted = updates.begin()?;
    let result = run(app, host, &updates, wanted, consent);
    if let Ok((reply, _)) = &result
        && let Some(cause) = reply["failed"].as_str()
        && let Ok(mut host) = host.lock()
    {
        use crate::usage::Failure;
        host.failure(match cause {
            "download" => Failure::UpdateDownload,
            "signature" => Failure::UpdateVerify,
            _ => Failure::UpdateInstall,
        });
    }
    if !matches!(result, Ok((_, true))) {
        updates.end();
    }
    result.map(|(reply, _)| reply)
}

fn run<R: Runtime>(
    app: &AppHandle<R>,
    host: &Mutex<Host>,
    updates: &Updates,
    wanted: Option<Update>,
    consent: bool,
) -> Result<(Value, bool), ()> {
    let staged = match wanted {
        Some(update) => {
            let current = tauri::utils::platform::current_exe().map_err(|_| ())?;
            let path =
                tauri_plugin_updater::extract_path_from_executable(&current).map_err(|_| ())?;
            let download = move || {
                tauri::async_runtime::block_on(Staged::download(
                    update, path, RELEASES, DOWNLOAD, accepted,
                ))
            };
            match off_runtime(download)? {
                Ok(staged) => updates.stage(staged)?,
                Err(cause) => return Ok((json!({"failed": cause}), false)),
            }
        }
        None => updates
            .slot
            .lock()
            .map_err(|_| ())?
            .staged
            .clone()
            .ok_or(())?,
    };
    match replace(
        host,
        consent,
        || updates.commit(&staged),
        || staged.install(),
    )? {
        Replaced::Withdrawn => Ok((json!({"failed": "install"}), false)),
        Replaced::Held(reply) => Ok((reply, false)),
        Replaced::Failed { quit } => {
            if quit {
                app.exit(0);
            }
            Ok((json!({"failed": "install"}), false))
        }
        Replaced::Installed { quit } => {
            // A quit asked during the install leaves the new version for the next launch.
            if quit {
                app.exit(0);
            } else {
                app.request_restart();
            }
            Ok((true.into(), true))
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
