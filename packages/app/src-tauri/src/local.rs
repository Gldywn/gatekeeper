use crate::launch::private;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{CStr, CString, OsStr, c_char, c_int, c_void},
    fs::{self, File},
    io::{self, ErrorKind::InvalidData},
    os::fd::AsRawFd,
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

// The sandboxed helper can also write to the folder that holds the models. Everything else stays
// in the app's own folder, and models enter or leave the shared one with a single rename.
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
        file: c_int,
        size: u64,
        release: bool,
        context: *const c_void,
        progress: extern "C" fn(*const c_void, u64) -> bool,
    ) -> bool;
    fn gatekeeper_verify(
        file: c_int,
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

// The helper can put a link or a pipe under any name in the shared folder. Neither may lead
// this open elsewhere or make it wait.
fn open(path: &Path) -> io::Result<File> {
    File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

fn verify(path: &Path, sha256: &str, download: Option<&Download>) -> io::Result<()> {
    let file = open(path)?;
    let expected = CString::new(sha256)?;
    let context = download.map_or(std::ptr::null(), std::ptr::from_ref);
    let same = file.metadata()?.is_file()
        && unsafe {
            gatekeeper_verify(file.as_raw_fd(), expected.as_ptr(), context.cast(), active)
        };
    if !same {
        return Err(InvalidData.into());
    }
    Ok(())
}

fn absent(result: io::Result<()>) -> io::Result<()> {
    result.or_else(|e| match e.kind() {
        io::ErrorKind::NotFound => Ok(()),
        _ => Err(e),
    })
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
        let file = if copied {
            File::open(dest)?
        } else {
            let file = create(dest)?;
            let url = CString::new(pin.url.as_str())?;
            let ptr = std::ptr::from_ref(self).cast();
            if !unsafe {
                gatekeeper_download(
                    url.as_ptr(),
                    file.as_raw_fd(),
                    pin.size,
                    release,
                    ptr,
                    received,
                )
            } {
                return Err(InvalidData.into());
            }
            file
        };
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

    // The app's own folder. It holds the helper, the record that makes an installation current
    // and, during a download, every unfinished file.
    fn dir(&self, store: &Store) -> PathBuf {
        store.root.join(format!("{}.helper", self.id))
    }

    pub fn installed(&self, store: &Store) -> io::Result<bool> {
        self.dir(store).join("active").try_exists()
    }

    fn record(&self, store: &Store) -> io::Result<Generation> {
        let dir = self.dir(store);
        check_dir(&dir)?;
        let file = open(&dir.join("active"))?;
        private(&file, 0o600)?;
        if file.metadata()?.len() > 512 {
            return Err(InvalidData.into());
        }
        Ok(serde_json::from_reader(file)?)
    }

    // The models in the shared folder, then the helper in the app's own.
    pub fn folders(&self, store: &Store, id: Uuid) -> [PathBuf; 2] {
        [
            store.models.join(format!("{}.{id}", self.id)),
            self.dir(store).join(id.to_string()),
        ]
    }

    fn snapshot(&self, store: &Store, id: Uuid) -> io::Result<Snapshot> {
        check_dir(&self.dir(store))?;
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

    fn verify_files(&self, dir: &Path, task: Option<&Download>) -> io::Result<()> {
        for pin in &self.files {
            verify(&dir.join(&pin.path), &pin.sha256, task)?;
        }
        Ok(())
    }

    pub fn verify_models(&self, store: &Store, snapshot: &Snapshot) -> io::Result<()> {
        let id = snapshot.generation.id;
        self.verify_files(&self.folders(store, id)[0], None)?;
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
        let dir = self.dir(store);
        let keep = match self.record(store) {
            Ok(record) => {
                // Both generations must survive until the active rename is durable.
                sync(&dir)?;
                Some(record.id)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        if !dir.try_exists()? {
            return Ok(());
        }
        check_dir(&dir)?;
        absent(fs::remove_file(dir.join("active.new")))?;
        let partial = dir.join("partial");
        absent(fs::remove_dir_all(&partial))?;
        make_dir(&partial)?;
        // The names in the app's own folder tell what it made. The shared one is never listed.
        for entry in fs::read_dir(&dir)?.collect::<io::Result<Vec<_>>>()? {
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|n| Uuid::try_parse(n).ok()) else {
                continue;
            };
            if name != *id.to_string() || keep == Some(id) {
                continue;
            }
            // A rename follows no link. It takes the models out of the helper's reach before
            // anything is deleted, and before the name that says the app made them.
            let [models, helper] = self.folders(store, id);
            absent(fs::rename(models, partial.join(format!("{id}.models"))))?;
            fs::rename(helper, partial.join(name))?;
        }
        fs::remove_dir_all(partial)
    }

    pub fn remove(&self, store: &Store) -> io::Result<()> {
        let dir = self.dir(store);
        check_dir(&dir)?;
        absent(fs::remove_file(dir.join("active")))?;
        File::open(&dir)?.sync_all()?;
        self.cleanup(store)?;
        fs::remove_dir(dir)
    }

    fn prepare(&self, store: &Store) -> io::Result<(&Runtime, PathBuf)> {
        let runtime = self.runtime.as_ref().ok_or(io::ErrorKind::Unsupported)?;
        if !enough_memory() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        // The person removes an installation before downloading another one.
        if self.installed(store)? {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        self.cleanup(store)?;
        let dir = self.dir(store);
        if !dir.try_exists()? {
            make_dir(&dir)?;
        }
        check_dir(&dir)?;
        // One rename moves the finished models. Copying them instead would write in the shared
        // folder.
        if dir.metadata()?.dev() != store.models.metadata()?.dev() {
            return Err(io::ErrorKind::CrossesDevices.into());
        }
        let models = self.files.iter().map(|p| p.size).sum::<u64>();
        space(&dir, models + runtime.size + runtime.bytes)?;
        Ok((runtime, dir))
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
        let (runtime, dir) = manifest.prepare(store)?;
        let result = (|| {
            let mut state = Progress {
                download: self,
                offset: 0,
            };
            let partial = dir.join("partial");
            let [models, helper] = ["models", "helper"].map(|name| partial.join(name));
            for dir in [&partial, &models, &helper] {
                make_dir(dir)?;
            }
            for pin in &manifest.files {
                state.transfer(pin, &models.join(&pin.path), false)?;
            }
            let archive = partial.join(ARCHIVE);
            state.transfer(&runtime.archive(), &archive, true)?;
            runtime.unpack(&archive, &helper, self)?;
            manifest.verify_files(&models, Some(self))?;
            let id = Uuid::new_v4();
            let [shared, own] = manifest.folders(store, id);
            // The app's own folder comes first: its name lets a later launch collect the other.
            fs::rename(helper, own)?;
            File::open(&dir)?.sync_all()?;
            manifest.verify_helper(store, id)?;
            self.check()?;
            fs::rename(models, shared)?;
            File::open(&store.models)?.sync_all()?;
            let snapshot = manifest.snapshot(store, id)?;
            let draft = dir.join("active.new");
            let mut record = create(&draft)?;
            serde_json::to_writer(&mut record, &snapshot.generation)?;
            record.sync_all()?;
            let mut progress = self.progress.lock().unwrap();
            if progress.is_none() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            // Only this rename makes both directories visible to readers.
            fs::rename(draft, dir.join("active"))?;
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
