use crate::launch::private;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{CString, c_char, c_void},
    fs::{self, File},
    io::{self, ErrorKind::InvalidData, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
};
use uuid::Uuid;

pub(crate) type Pin = (&'static str, u64, &'static str);
pub(crate) struct Repository {
    pub name: &'static str,
    pub revision: &'static str,
    pub files: &'static [Pin],
}

#[derive(Clone)]
struct Helper {
    archive: Pin,
    bundle: &'static str,
    executable: &'static str,
    identity: &'static str,
    files: Vec<Pin>,
}

#[derive(Clone)]
pub(crate) struct Manifest {
    pub id: &'static str,
    pub repositories: &'static [Repository],
    helper: Option<Helper>,
}

pub(crate) static LAYA: Manifest = Manifest {
    id: crate::laya::ID,
    repositories: &[crate::laya::REPOSITORY],
    helper: None,
};

#[cfg(all(debug_assertions, any(test, feature = "proof")))]
pub(crate) static FIXTURE: std::sync::LazyLock<Manifest> = std::sync::LazyLock::new(|| {
    let (archive, files) =
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/fixture.json"))).unwrap();
    const HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    Manifest {
        id: "kev-4b-fixture-r1",
        repositories: &[
            Repository {
                name: "fixture/base",
                revision: "1111111111111111111111111111111111111111",
                files: &[("base/config.json", 3, HASH)],
            },
            Repository {
                name: "fixture/adapter",
                revision: "2222222222222222222222222222222222222222",
                files: &[("adapter/head", 3, HASH)],
            },
        ],
        helper: Some(Helper {
            archive,
            files,
            bundle: "Fixture.app",
            executable: "Fixture.app/Contents/MacOS/fixture",
            identity: "dev.trygatekeeper.fixture",
        }),
    }
});

pub(crate) fn catalog() -> impl Iterator<Item = &'static Manifest> {
    [
        &LAYA,
        #[cfg(all(debug_assertions, any(test, feature = "proof")))]
        &*FIXTURE,
    ]
    .into_iter()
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
    fn helper_signature(path: *const c_char, identity: *const c_char, fixture: bool) -> bool;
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

fn verify(path: &Path, pin: Pin, download: Option<&Download>) -> io::Result<()> {
    let file = CString::new(path.as_os_str().as_encoded_bytes())?;
    let expected = CString::new(pin.2)?;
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

fn create(path: &Path, executable: bool) -> io::Result<File> {
    fs::create_dir_all(path.parent().ok_or(InvalidData)?)?;
    File::options()
        .write(true)
        .create_new(true)
        .mode(if executable { 0o700 } else { 0o600 })
        .open(path)
}

impl Progress<'_> {
    fn transfer(
        &mut self,
        source: &str,
        dest: &Path,
        pin: Pin,
        release: bool,
        fixture: bool,
    ) -> io::Result<()> {
        self.download.check()?;
        if pin.0.split('/').any(|p| matches!(p, "" | "." | "..")) {
            return Err(InvalidData.into());
        }
        let file = create(dest, false)?;
        if fixture {
            #[cfg(all(debug_assertions, any(test, feature = "proof")))]
            (&file).write_all(if release {
                include_bytes!(concat!(env!("OUT_DIR"), "/fixture.zip"))
            } else {
                b"abc"
            })?;
            #[cfg(not(all(debug_assertions, any(test, feature = "proof"))))]
            return Err(InvalidData.into());
        } else {
            let url = CString::new(format!("{source}/{}", pin.0))?;
            let path = CString::new(dest.as_os_str().as_encoded_bytes())?;
            let ptr = std::ptr::from_ref(self).cast();
            if !unsafe {
                gatekeeper_download(url.as_ptr(), path.as_ptr(), pin.1, release, ptr, received)
            } {
                return Err(InvalidData.into());
            }
        }
        if file.metadata()?.len() != pin.1 {
            return Err(InvalidData.into());
        }
        file.sync_all()?;
        self.offset += pin.1;
        if !received(std::ptr::from_ref(self).cast(), 0) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        Ok(())
    }
}

impl Helper {
    fn validate(&self, root: &Path, fixture: bool) -> io::Result<()> {
        let path = CString::new(root.join(self.bundle).as_os_str().as_encoded_bytes())?;
        let id = CString::new(self.identity)?;
        if !unsafe { helper_signature(path.as_ptr(), id.as_ptr(), fixture) } {
            return Err(InvalidData.into());
        }
        Ok(())
    }

    fn unpack(&self, archive: &Path, target: &Path, task: &Download) -> io::Result<()> {
        verify(archive, self.archive, Some(task))?;
        // Never let archive paths, links or mode bits select a destination. The
        // signed manifest pins the order, size and digest of every regular file.
        for mode in ["-Z1", "-p"] {
            task.check()?;
            let mut child = Command::new("/usr/bin/unzip")
                .env_clear()
                .current_dir(archive.parent().ok_or(InvalidData)?)
                .arg(mode)
                .arg(archive.file_name().ok_or(InvalidData)?)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;
            let mut input = child.stdout.take().unwrap();
            let result: io::Result<()> = (|| {
                let mut buffer = vec![0; 128 * 1024];
                for &(name, size, _) in &self.files {
                    if !Path::new(name).starts_with(self.bundle)
                        || name.split('/').any(|p| matches!(p, "" | "." | ".."))
                    {
                        return Err(InvalidData.into());
                    }
                    if mode == "-Z1" {
                        let expected = format!("{name}\n");
                        let mut line = vec![0; expected.len()];
                        input.read_exact(&mut line)?;
                        if line != expected.as_bytes() {
                            return Err(InvalidData.into());
                        }
                    } else {
                        let mut out = create(&target.join(name), name == self.executable)?;
                        let mut rest = size;
                        while rest != 0 {
                            task.check()?;
                            let chunk = rest.min(buffer.len() as u64) as usize;
                            input.read_exact(&mut buffer[..chunk])?;
                            out.write_all(&buffer[..chunk])?;
                            rest -= chunk as u64;
                        }
                        out.sync_all()?;
                    }
                }
                if input.read(&mut buffer[..1])? != 0 {
                    return Err(InvalidData.into());
                }
                Ok(())
            })();
            if result.is_err() {
                let _ = child.kill();
            }
            let status = child.wait()?;
            result?;
            if !status.success() {
                return Err(InvalidData.into());
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Generation {
    pub id: Uuid,
    model: u64,
    helper: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Snapshot {
    pub generation: Generation,
    stamps: Vec<(u64, i64, i64)>,
}

fn inspect(root: &Path, pins: &[Pin], stamps: &mut Vec<(u64, i64, i64)>) -> io::Result<()> {
    fn walk(
        root: &Path,
        dir: &Path,
        pins: &[Pin],
        stamps: &mut Vec<(u64, i64, i64)>,
    ) -> io::Result<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let relative = path.strip_prefix(root).unwrap();
            let info = path.symlink_metadata()?;
            if info.is_dir() && pins.iter().any(|p| Path::new(p.0).starts_with(relative)) {
                walk(root, &path, pins, stamps)?;
            } else if info.is_file()
                && info.nlink() == 1
                && pins
                    .iter()
                    .any(|p| relative == Path::new(p.0) && info.len() == p.1)
            {
                stamps.push((info.ino(), info.ctime(), info.ctime_nsec()));
            } else {
                return Err(InvalidData.into());
            }
        }
        Ok(())
    }
    let count = stamps.len();
    walk(root, root, pins, stamps)?;
    if stamps.len() - count != pins.len() {
        return Err(InvalidData.into());
    }
    Ok(())
}

impl Manifest {
    pub fn bytes(&self) -> u64 {
        self.repositories
            .iter()
            .flat_map(|repo| repo.files)
            .map(|p| p.1)
            .sum::<u64>()
            + self.helper.as_ref().map_or(0, |h| h.archive.1)
    }

    pub fn fixture(&self) -> bool {
        #[cfg(all(debug_assertions, any(test, feature = "proof")))]
        if self.id == FIXTURE.id {
            return true;
        }
        false
    }

    fn dirs(&self, root: &Path) -> Vec<PathBuf> {
        let mut paths = vec![root.join(self.id)];
        if self.helper.is_some() {
            paths.push(root.join(format!("{}.helper", self.id)));
        }
        paths
    }

    fn record(&self, root: &Path) -> io::Result<Generation> {
        let dir = root.join(self.id);
        check_dir(&dir)?;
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

    fn snapshot(&self, root: &Path, id: Uuid) -> io::Result<Snapshot> {
        let mut stamps = Vec::new();
        let dirs = self.dirs(root);
        let mut inodes = Vec::new();
        for dir in &dirs {
            check_dir(dir)?;
            let path = dir.join(id.to_string());
            check_dir(&path)?;
            inodes.push(path.symlink_metadata()?.ino());
        }
        let pins: Vec<_> = self
            .repositories
            .iter()
            .flat_map(|repo| repo.files)
            .copied()
            .collect();
        inspect(&dirs[0].join(id.to_string()), &pins, &mut stamps)?;
        if let Some(helper) = &self.helper {
            inspect(&dirs[1].join(id.to_string()), &helper.files, &mut stamps)?;
        }
        stamps.sort_unstable();
        Ok(Snapshot {
            generation: Generation {
                id,
                model: inodes[0],
                helper: inodes.get(1).copied(),
            },
            stamps,
        })
    }

    pub fn current(&self, root: &Path) -> io::Result<Snapshot> {
        let record = self.record(root)?;
        let snapshot = self.snapshot(root, record.id)?;
        if snapshot.generation != record {
            return Err(InvalidData.into());
        }
        Ok(snapshot)
    }

    pub fn path(&self, root: &Path, snapshot: &Snapshot) -> PathBuf {
        root.join(self.id).join(snapshot.generation.id.to_string())
    }

    pub fn verify(
        &self,
        root: &Path,
        snapshot: &Snapshot,
        task: Option<&Download>,
    ) -> io::Result<()> {
        let path = self.path(root, snapshot);
        for &pin in self.repositories.iter().flat_map(|repo| repo.files) {
            verify(&path.join(pin.0), pin, task)?;
        }
        if let Some(helper) = &self.helper {
            let dir = self.dirs(root)[1].join(snapshot.generation.id.to_string());
            for &pin in &helper.files {
                verify(&dir.join(pin.0), pin, task)?;
            }
            helper.validate(&dir, self.fixture())?;
        }
        if &self.snapshot(root, snapshot.generation.id)? != snapshot {
            return Err(InvalidData.into());
        }
        Ok(())
    }

    // Only the launch-lock owner collects unreferenced generations, never a
    // reader. An unreadable record is not evidence that a generation is unused.
    pub fn cleanup(&self, root: &Path) -> io::Result<()> {
        self.collect(root, |dir| File::open(dir)?.sync_all())
    }

    fn collect(&self, root: &Path, sync: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
        let keep = match self.record(root) {
            Ok(record) => {
                // Both generations must survive until the active rename is durable.
                sync(&root.join(self.id))?;
                record.id.to_string()
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e),
        };
        for dir in self.dirs(root) {
            if !dir.try_exists()? {
                continue;
            }
            check_dir(&dir)?;
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if name == "active.new" || name == "helper.zip" {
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

    pub fn remove(&self, root: &Path) -> io::Result<()> {
        let dir = root.join(self.id);
        check_dir(&dir)?;
        match fs::remove_file(dir.join("active")) {
            Ok(()) => File::open(&dir)?.sync_all()?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        self.cleanup(root)?;
        for dir in self.dirs(root).into_iter().rev() {
            if dir.try_exists()? {
                fs::remove_dir(dir)?;
            }
        }
        Ok(())
    }

    fn prepare(&self, root: &Path) -> io::Result<Vec<PathBuf>> {
        self.cleanup(root)?;
        let dirs = self.dirs(root);
        for dir in &dirs {
            if !dir.try_exists()? {
                make_dir(dir)?;
            }
            check_dir(dir)?;
        }
        let helper = self
            .helper
            .as_ref()
            .map_or(0, |h| h.files.iter().map(|p| p.1).sum::<u64>());
        let shared = dirs.len() == 1 || dirs[0].metadata()?.dev() == dirs[1].metadata()?.dev();
        space(&dirs[0], self.bytes() + if shared { helper } else { 0 })?;
        if !shared {
            space(&dirs[1], helper)?;
        }
        Ok(dirs)
    }
}

fn space(dir: &Path, needed: u64) -> io::Result<()> {
    let path = CString::new(dir.as_os_str().as_encoded_bytes())?;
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

    pub fn install(&self, root: &Path) -> io::Result<()> {
        self.fetch(root, &LAYA).map(drop)
    }

    pub(crate) fn fetch(&self, root: &Path, manifest: &Manifest) -> io::Result<Snapshot> {
        self.check()?;
        let dirs = manifest.prepare(root)?;
        let result = (|| {
            let mut state = Progress {
                download: self,
                offset: 0,
            };
            let staging = dirs[0].join("partial");
            make_dir(&staging)?;
            for repo in manifest.repositories {
                let source = format!(
                    "https://huggingface.co/{}/resolve/{}",
                    repo.name, repo.revision
                );
                for &pin in repo.files {
                    state.transfer(
                        &source,
                        &staging.join(pin.0),
                        pin,
                        false,
                        manifest.fixture(),
                    )?;
                }
            }
            if let Some(helper) = &manifest.helper {
                let archive = dirs[0].join("helper.zip");
                state.transfer(
                    "https://github.com/Gldywn/gatekeeper/releases/download",
                    &archive,
                    helper.archive,
                    true,
                    manifest.fixture(),
                )?;
                let target = dirs[1].join("partial");
                make_dir(&target)?;
                helper.unpack(&archive, &target, self)?;
                fs::remove_file(archive)?;
            }
            let id = Uuid::new_v4();
            for dir in &dirs {
                self.check()?;
                fs::rename(dir.join("partial"), dir.join(id.to_string()))?;
                File::open(dir)?.sync_all()?;
            }
            let snapshot = manifest.snapshot(root, id)?;
            manifest.verify(root, &snapshot, Some(self))?;
            self.check()?;
            // A first install can retry initialization offline. Never replace
            // an existing installation with one that cannot initialize.
            if dirs[0].join("active").try_exists()? {
                manifest.initialize(root, &snapshot)?;
                if manifest.snapshot(root, id)? != snapshot {
                    return Err(InvalidData.into());
                }
            }
            let draft = dirs[0].join("active.new");
            let mut record = create(&draft, false)?;
            serde_json::to_writer(&mut record, &snapshot.generation)?;
            record.sync_all()?;
            let mut progress = self.progress.lock().unwrap();
            if progress.is_none() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            // Only this rename makes both directories visible to readers.
            fs::rename(draft, dirs[0].join("active"))?;
            *progress = None;
            Ok(snapshot)
        })();
        // Publication is final. Failed collection is retried at the next launch.
        let _ = manifest.cleanup(root);
        result
    }
}

#[cfg(test)]
pub(crate) fn invalid_bundle(root: &Path) -> PathBuf {
    let dir = &LAYA.prepare(root).unwrap()[0];
    let id = Uuid::new_v4();
    let folder = dir.join(id.to_string());
    make_dir(&folder).unwrap();
    for &(name, bytes, _) in crate::laya::REPOSITORY.files {
        create(&folder.join(name), false)
            .unwrap()
            .set_len(bytes)
            .unwrap();
    }
    let snapshot = LAYA.snapshot(root, id).unwrap();
    serde_json::to_writer(
        create(&dir.join("active"), false).unwrap(),
        &snapshot.generation,
    )
    .unwrap();
    folder
}

#[cfg(all(test, debug_assertions))]
mod tests;
