use crate::launch::private;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{CStr, CString, OsStr, c_char, c_void},
    fs::{self, File},
    io::{self, ErrorKind::InvalidData},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use uuid::Uuid;

const BUNDLE: &str = "GatekeeperKev.app";
const ARCHIVE: &str = "GatekeeperKev.zip";

#[derive(Clone, Deserialize)]
pub(crate) struct Pin {
    path: String,
    url: String,
    size: u64,
    sha256: String,
}

// What kev:archive writes about the signed helper. A release adds the URL.
#[derive(Clone, Deserialize)]
struct Runtime {
    #[serde(default)]
    url: String,
    size: u64,
    sha256: String,
    cdhash: String,
    bytes: u64,
}

#[derive(Clone)]
pub(crate) struct Manifest {
    pub id: &'static str,
    files: Vec<Pin>,
    // Without a published helper this build can neither download nor run the model.
    runtime: Option<Runtime>,
}

pub(crate) static KEV: LazyLock<Manifest> = LazyLock::new(|| {
    #[derive(Deserialize)]
    struct Models {
        files: Vec<Pin>,
    }
    let models = include_str!("../../kev/models.json").to_owned();
    let release = include_str!("../../kev/release.json").to_owned();
    #[cfg(any(test, feature = "proof"))]
    let (models, release) = (
        source::read("models.json", models),
        source::read("pin.json", release),
    );
    Manifest {
        id: "kev-4b-139fdd94-1001bb4d-mlx-bf16-r1",
        files: serde_json::from_str::<Models>(&models).unwrap().files,
        runtime: serde_json::from_str(&release).unwrap(),
    }
});

// Tests install the tiny fixture the build writes, kev:proof the folder it prepares.
// A file missing there comes from its pinned URL.
#[cfg(any(test, feature = "proof"))]
mod source {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn folder() -> PathBuf {
        std::env::var_os("GATEKEEPER_TEST_KEV")
            .map_or_else(|| concat!(env!("OUT_DIR"), "/kev").into(), PathBuf::from)
    }

    pub fn read(name: &str, pinned: String) -> String {
        fs::read_to_string(folder().join(name)).unwrap_or(pinned)
    }

    pub fn copy(name: &str, dest: &Path) -> io::Result<bool> {
        let file = folder().join(name);
        if !file.try_exists()? {
            return Ok(false);
        }
        fs::copy(file, dest)?;
        fs::set_permissions(dest, fs::Permissions::from_mode(0o600))?;
        Ok(true)
    }
}

// The sandboxed helper can also write to the group that holds the models. The record
// and the helper itself therefore stay in the app's own folder.
pub(crate) struct Store {
    root: PathBuf,
    models: PathBuf,
}

impl Store {
    pub fn new(root: &Path) -> Self {
        let group = KEV.supported().then(container).flatten();
        Self {
            root: root.to_owned(),
            models: group.unwrap_or_else(|| root.to_owned()),
        }
    }
}

fn container() -> Option<PathBuf> {
    let mut path = [0; libc::PATH_MAX as usize];
    // An ad hoc build has no team, so it has no group either.
    unsafe { model_container(path.as_mut_ptr(), path.len()) }
        .then(|| OsStr::from_bytes(unsafe { CStr::from_ptr(path.as_ptr()) }.to_bytes()).into())
}

unsafe extern "C" {
    fn gatekeeper_download(
        source: *const c_char,
        path: *const c_char,
        size: u64,
        release: bool,
        context: *const c_void,
        progress: extern "C" fn(*const c_void, u64) -> bool,
    ) -> bool;
    fn gatekeeper_verify(
        path: *const c_char,
        hash: *const c_char,
        context: *const c_void,
        active: extern "C" fn(*const c_void) -> bool,
    ) -> bool;
    fn model_container(path: *mut c_char, size: usize) -> bool;
    fn helper_valid(path: *const c_char, cdhash: *const c_char) -> bool;
    fn helper_running(pid: i32, cdhash: *const c_char) -> bool;
    fn system_version(major: *mut usize, minor: *mut usize, patch: *mut usize);
}

pub(crate) fn sysctl<T: Default>(name: &CStr) -> Option<T> {
    let mut value = T::default();
    let mut size = size_of::<T>();
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            (&raw mut value).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0 && size == size_of::<T>()).then_some(value)
}

// Loading peaks at 15.5 GB and scoring keeps 9.4 GB, next to what the Mac already runs.
pub(crate) const MEMORY_GB: u64 = 24;
fn fits(memory: u64) -> bool {
    memory >= MEMORY_GB << 30
}

// The fixture needs no memory, and the machines that run the tests can have little.
pub(crate) fn enough_memory() -> bool {
    cfg!(test) || sysctl(c"hw.memsize").is_some_and(fits)
}

#[derive(Default)]
pub struct Download {
    pub progress: Mutex<Option<u64>>,
}

struct Progress<'a> {
    download: &'a Download,
    offset: u64,
}

extern "C" fn received(ptr: *const c_void, bytes: u64) -> bool {
    // Swift calls back synchronously while the stack frame below owns the context.
    let state = unsafe { &*ptr.cast::<Progress>() };
    if let Ok(mut guard) = state.download.progress.lock()
        && let Some(n) = guard.as_mut()
    {
        *n = state.offset.saturating_add(bytes);
        return true;
    }
    false
}

extern "C" fn active(ptr: *const c_void) -> bool {
    ptr.is_null() || unsafe { &*ptr.cast::<Download>() }.check().is_ok()
}

fn c_path(path: &Path) -> io::Result<CString> {
    Ok(CString::new(path.as_os_str().as_encoded_bytes())?)
}

fn verify(path: &Path, sha256: &str, download: Option<&Download>) -> io::Result<()> {
    let file = c_path(path)?;
    let expected = CString::new(sha256)?;
    let context = download.map_or(std::ptr::null(), std::ptr::from_ref);
    if !unsafe { gatekeeper_verify(file.as_ptr(), expected.as_ptr(), context.cast(), active) } {
        return Err(InvalidData.into());
    }
    Ok(())
}

fn make_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)
}

fn check_dir(path: &Path) -> io::Result<()> {
    let dir = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    private(&dir, 0o700)
}

fn create(path: &Path) -> io::Result<File> {
    File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

impl Progress<'_> {
    fn transfer(&mut self, pin: &Pin, dest: &Path, release: bool) -> io::Result<()> {
        self.download.check()?;
        #[cfg(any(test, feature = "proof"))]
        let copied = source::copy(&pin.path, dest)?;
        #[cfg(not(any(test, feature = "proof")))]
        let copied = false;
        if !copied {
            create(dest)?;
            let url = CString::new(pin.url.as_str())?;
            let path = c_path(dest)?;
            let ptr = std::ptr::from_ref(self).cast();
            if !unsafe {
                gatekeeper_download(
                    url.as_ptr(),
                    path.as_ptr(),
                    pin.size,
                    release,
                    ptr,
                    received,
                )
            } {
                return Err(InvalidData.into());
            }
        }
        let file = File::open(dest)?;
        if file.metadata()?.len() != pin.size {
            return Err(InvalidData.into());
        }
        file.sync_all()?;
        self.offset += pin.size;
        if !received(std::ptr::from_ref(self).cast(), 0) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        Ok(())
    }
}

impl Runtime {
    fn archive(&self) -> Pin {
        Pin {
            path: ARCHIVE.into(),
            url: self.url.clone(),
            size: self.size,
            sha256: self.sha256.clone(),
        }
    }

    fn unpack(&self, archive: &Path, target: &Path, task: &Download) -> io::Result<()> {
        // The pinned digest makes this the exact archive that was signed, so its own
        // paths and modes can be trusted.
        verify(archive, &self.sha256, Some(task))?;
        let mut child = Command::new("/usr/bin/ditto")
            .env_clear()
            .current_dir("/")
            .args(["-x", "-k"])
            .args([archive, target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        loop {
            if let Some(status) = child.try_wait()? {
                return status.success().then_some(()).ok_or(InvalidData.into());
            }
            if let Err(cancelled) = task.check() {
                let _ = child.kill();
                child.wait()?;
                return Err(cancelled);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Generation {
    pub id: Uuid,
    model: u64,
    helper: u64,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Snapshot {
    pub generation: Generation,
    stamps: Vec<(u64, i64, i64)>,
}

impl Manifest {
    pub fn supported(&self) -> bool {
        let (mut major, mut minor, mut patch) = (0, 0, 0);
        unsafe { system_version(&mut major, &mut minor, &mut patch) };
        // The helper's Metal libraries start at macOS 14. The app itself runs on 13.
        self.runtime.is_some() && major >= 14
    }

    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|p| p.size).sum::<u64>() + self.runtime.as_ref().map_or(0, |r| r.size)
    }

    // The models, then the helper beside the record that makes both current.
    fn dirs(&self, store: &Store) -> [PathBuf; 2] {
        [
            store.models.join(self.id),
            store.root.join(format!("{}.helper", self.id)),
        ]
    }

    pub fn installed(&self, store: &Store) -> io::Result<bool> {
        self.dirs(store)[1].join("active").try_exists()
    }

    fn record(&self, store: &Store) -> io::Result<Generation> {
        let dir = &self.dirs(store)[1];
        check_dir(dir)?;
        let file = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join("active"))?;
        private(&file, 0o600)?;
        if file.metadata()?.len() > 512 {
            return Err(InvalidData.into());
        }
        Ok(serde_json::from_reader(file)?)
    }

    pub fn folders(&self, store: &Store, id: Uuid) -> [PathBuf; 2] {
        self.dirs(store).map(|dir| dir.join(id.to_string()))
    }

    fn snapshot(&self, store: &Store, id: Uuid) -> io::Result<Snapshot> {
        for dir in &self.dirs(store) {
            check_dir(dir)?;
        }
        let [models, helper] = self.folders(store, id);
        check_dir(&models)?;
        check_dir(&helper)?;
        let mut stamps = Vec::new();
        for entry in fs::read_dir(&models)? {
            let entry = entry?;
            let info = entry.metadata()?;
            let name = entry.file_name();
            let pinned = |p: &Pin| name == *p.path && info.len() == p.size;
            if !info.is_file() || info.nlink() != 1 || !self.files.iter().any(pinned) {
                return Err(InvalidData.into());
            }
            stamps.push((info.ino(), info.ctime(), info.ctime_nsec()));
        }
        let bundle: Vec<_> = fs::read_dir(&helper)?.collect::<io::Result<_>>()?;
        if stamps.len() != self.files.len()
            || bundle.len() != 1
            || bundle[0].file_name() != BUNDLE
            || !bundle[0].file_type()?.is_dir()
        {
            return Err(InvalidData.into());
        }
        stamps.sort_unstable();
        Ok(Snapshot {
            generation: Generation {
                id,
                model: models.symlink_metadata()?.ino(),
                helper: helper.symlink_metadata()?.ino(),
            },
            stamps,
        })
    }

    pub fn current(&self, store: &Store) -> io::Result<Snapshot> {
        let record = self.record(store)?;
        let snapshot = self.snapshot(store, record.id)?;
        if snapshot.generation != record {
            return Err(InvalidData.into());
        }
        Ok(snapshot)
    }

    pub fn bundle(&self, store: &Store, id: Uuid) -> PathBuf {
        self.folders(store, id)[1].join(BUNDLE)
    }

    fn code_hash(&self) -> io::Result<CString> {
        let runtime = self.runtime.as_ref().ok_or(io::ErrorKind::Unsupported)?;
        Ok(CString::new(runtime.cdhash.as_str())?)
    }

    // The code hash seals every file of the bundle, so one check covers them all.
    pub fn verify_helper(&self, store: &Store, id: Uuid) -> io::Result<()> {
        let path = c_path(&self.bundle(store, id))?;
        let hash = self.code_hash()?;
        if !unsafe { helper_valid(path.as_ptr(), hash.as_ptr()) } {
            return Err(InvalidData.into());
        }
        Ok(())
    }

    pub fn verify_process(&self, pid: i32) -> io::Result<()> {
        let hash = self.code_hash()?;
        if !unsafe { helper_running(pid, hash.as_ptr()) } {
            return Err(InvalidData.into());
        }
        Ok(())
    }

    pub fn verify_models(
        &self,
        store: &Store,
        snapshot: &Snapshot,
        task: Option<&Download>,
    ) -> io::Result<()> {
        let id = snapshot.generation.id;
        let [models, _] = self.folders(store, id);
        for pin in &self.files {
            verify(&models.join(&pin.path), &pin.sha256, task)?;
        }
        if &self.snapshot(store, id)? != snapshot {
            return Err(InvalidData.into());
        }
        Ok(())
    }

    // Only the launch-lock owner collects unreferenced generations, never a
    // reader. An unreadable record is not evidence that a generation is unused.
    pub fn cleanup(&self, store: &Store) -> io::Result<()> {
        self.collect(store, |dir| File::open(dir)?.sync_all())
    }

    fn collect(&self, store: &Store, sync: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
        let dirs = self.dirs(store);
        let keep = match self.record(store) {
            Ok(record) => {
                // Both generations must survive until the active rename is durable.
                sync(&dirs[1])?;
                record.id.to_string()
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e),
        };
        for dir in dirs {
            if !dir.try_exists()? {
                continue;
            }
            check_dir(&dir)?;
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if name == "active.new" || name == ARCHIVE {
                    fs::remove_file(entry.path())?;
                } else if name == "partial"
                    || (name != keep
                        && Uuid::try_parse(name).is_ok_and(|id| id.to_string() == name))
                {
                    fs::remove_dir_all(entry.path())?;
                }
            }
        }
        Ok(())
    }

    pub fn remove(&self, store: &Store) -> io::Result<()> {
        let dirs = self.dirs(store);
        check_dir(&dirs[1])?;
        match fs::remove_file(dirs[1].join("active")) {
            Ok(()) => File::open(&dirs[1])?.sync_all()?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        self.cleanup(store)?;
        for dir in dirs {
            if dir.try_exists()? {
                fs::remove_dir(dir)?;
            }
        }
        Ok(())
    }

    fn prepare(&self, store: &Store) -> io::Result<(&Runtime, [PathBuf; 2])> {
        let runtime = self.runtime.as_ref().ok_or(io::ErrorKind::Unsupported)?;
        if !enough_memory() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        // The person removes an installation before downloading another one.
        if self.installed(store)? {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        self.cleanup(store)?;
        let dirs = self.dirs(store);
        for dir in &dirs {
            if !dir.try_exists()? {
                make_dir(dir)?;
            }
            check_dir(dir)?;
        }
        let models = self.files.iter().map(|p| p.size).sum::<u64>();
        let helper = runtime.size + runtime.bytes;
        let shared = dirs[0].metadata()?.dev() == dirs[1].metadata()?.dev();
        space(&dirs[0], models + if shared { helper } else { 0 })?;
        space(&dirs[1], helper)?;
        Ok((runtime, dirs))
    }
}

fn space(dir: &Path, needed: u64) -> io::Result<()> {
    let path = c_path(dir)?;
    let mut stats = std::mem::MaybeUninit::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats = unsafe { stats.assume_init() };
    if (stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64) < needed {
        return Err(io::ErrorKind::StorageFull.into());
    }
    Ok(())
}

impl Download {
    pub fn new() -> Self {
        Self {
            progress: Mutex::new(Some(0)),
        }
    }

    fn check(&self) -> io::Result<()> {
        if self.progress.lock().unwrap().is_none() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        Ok(())
    }

    pub(crate) fn fetch(&self, store: &Store, manifest: &Manifest) -> io::Result<Snapshot> {
        self.check()?;
        let (runtime, dirs) = manifest.prepare(store)?;
        let result = (|| {
            let mut state = Progress {
                download: self,
                offset: 0,
            };
            let staging = dirs.each_ref().map(|dir| dir.join("partial"));
            for dir in &staging {
                make_dir(dir)?;
            }
            for pin in &manifest.files {
                state.transfer(pin, &staging[0].join(&pin.path), false)?;
            }
            let archive = dirs[1].join(ARCHIVE);
            state.transfer(&runtime.archive(), &archive, true)?;
            runtime.unpack(&archive, &staging[1], self)?;
            fs::remove_file(archive)?;
            let id = Uuid::new_v4();
            for dir in &dirs {
                self.check()?;
                fs::rename(dir.join("partial"), dir.join(id.to_string()))?;
                File::open(dir)?.sync_all()?;
            }
            let snapshot = manifest.snapshot(store, id)?;
            manifest.verify_models(store, &snapshot, Some(self))?;
            manifest.verify_helper(store, id)?;
            self.check()?;
            let draft = dirs[1].join("active.new");
            let mut record = create(&draft)?;
            serde_json::to_writer(&mut record, &snapshot.generation)?;
            record.sync_all()?;
            let mut progress = self.progress.lock().unwrap();
            if progress.is_none() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            // Only this rename makes both directories visible to readers.
            fs::rename(draft, dirs[1].join("active"))?;
            *progress = None;
            Ok(snapshot)
        })();
        // Publication is final. Failed collection is retried at the next launch.
        let _ = manifest.cleanup(store);
        result
    }
}

#[cfg(test)]
mod tests;
