use serde::{Deserialize, Serialize};
use std::ffi::CStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Owner {
    installation_id: Uuid,
    launch_nonce: Uuid,
    child_generation: Uuid,
}

pub struct Launch {
    directory: File,
    pub installation_id: Uuid,
    nonce: Uuid,
    current: Option<Owner>,
}

impl Drop for Launch {
    fn drop(&mut self) {
        // A concurrent spawn may hold a duplicate until exec closes it.
        let _ = self.directory.unlock();
    }
}

impl Launch {
    pub fn acquire(root: &Path) -> io::Result<Self> {
        if !root.is_absolute() || root.canonicalize()?.as_os_str() != root.as_os_str() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let directory = File::options()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW_ANY)
            .open(root)?;
        private(&directory, 0o700)?;
        // Lock the directory itself. A crash releases it without a stale lockfile to unlink.
        directory.try_lock()?;
        let dir = directory.as_raw_fd();
        let open = |name: &CStr, flags| -> io::Result<File> {
            let flags = flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
            // Both names are single components relative to the locked directory.
            let fd = unsafe { libc::openat(dir, name.as_ptr(), flags, 0o600i32) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            let file = unsafe { File::from_raw_fd(fd) };
            private(&file, 0o600)?;
            Ok(file)
        };
        let name = c"installation";
        let installation_id = match open(name, libc::O_RDONLY) {
            Ok(file) => {
                let mut id = String::new();
                file.take(37).read_to_string(&mut id)?;
                Uuid::try_parse(&id)
                    .ok()
                    .filter(|v| v.to_string() == id && v.get_version_num() == 4)
                    .ok_or(io::ErrorKind::InvalidData)?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                // A failed first write can leave a draft, never a partial identity.
                let draft = c"installation.new";
                let mut file = open(draft, libc::O_CREAT | libc::O_WRONLY)?;
                file.set_len(0)?;
                let id = Uuid::new_v4();
                file.write_all(id.to_string().as_bytes())?;
                file.sync_all()?;
                let result = unsafe {
                    libc::renameatx_np(dir, draft.as_ptr(), dir, name.as_ptr(), libc::RENAME_EXCL)
                };
                if result != 0 {
                    return Err(io::Error::last_os_error());
                }
                directory.sync_all()?;
                id
            }
            Err(e) => return Err(e),
        };
        Ok(Self {
            directory,
            installation_id,
            nonce: Uuid::new_v4(),
            current: None,
        })
    }

    pub fn start_child(&mut self) -> Owner {
        let owner = Owner {
            installation_id: self.installation_id,
            launch_nonce: self.nonce,
            child_generation: Uuid::new_v4(),
        };
        self.current = Some(owner);
        owner
    }

    pub fn accepts(&self, owner: Owner) -> bool {
        self.current == Some(owner)
    }

    // A relaunch after an update starts before this process has finished exiting.
    pub fn release(&self) {
        let _ = self.directory.unlock();
    }
}

pub(crate) fn check_dir(path: &Path) -> io::Result<()> {
    let dir = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    private(&dir, 0o700)
}

pub(crate) fn private(file: &File, mode: u32) -> io::Result<()> {
    use libc::{c_int, c_void, geteuid};
    unsafe extern "C" {
        fn acl_get_fd_np(fd: c_int, kind: c_int) -> *mut c_void;
        fn acl_free(acl: *mut c_void) -> c_int;
    }
    let metadata = file.metadata()?;
    if metadata.uid() != unsafe { geteuid() }
        || metadata.mode() & 0o7777 != mode
        || (mode == 0o600 && (!metadata.is_file() || metadata.nlink() != 1))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // Darwin can grant access through an extended ACL despite owner-only mode bits.
    const ACL_TYPE_EXTENDED: c_int = 0x100;
    let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), ACL_TYPE_EXTENDED) };
    if !acl.is_null() {
        unsafe { acl_free(acl) };
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::NotFound {
        Ok(())
    } else {
        Err(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder, Permissions};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};

    fn root() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        path.canonicalize().unwrap()
    }

    #[test]
    fn exclusive_per_root_and_fenced_across_restarts() {
        let path = root();
        let mut app = Launch::acquire(&path).unwrap();
        let error = Launch::acquire(&path).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        let first = app.start_child();
        assert!(app.accepts(first));
        let next = app.start_child();
        assert!(app.accepts(next) && !app.accepts(first));
        assert_eq!(first.launch_nonce, next.launch_nonce);
        let independent = Launch::acquire(&root()).unwrap();
        assert_ne!(first.installation_id, independent.installation_id);
        let _inherited = app.directory.try_clone().unwrap();
        drop(app);
        let mut reopened = Launch::acquire(&path).unwrap();
        let last = reopened.start_child();
        assert_eq!(first.installation_id, last.installation_id);
        assert_ne!(first.launch_nonce, last.launch_nonce);
        assert!(!reopened.accepts(next));
        assert!(reopened.accepts(last));
    }

    #[test]
    fn release_lets_the_next_launch_start_before_exit() {
        let path = root();
        let app = Launch::acquire(&path).unwrap();
        let _inherited = app.directory.try_clone().unwrap();
        app.release();
        let next = Launch::acquire(&path).unwrap();
        assert_eq!(next.installation_id, app.installation_id);
    }

    #[test]
    fn interrupted_first_write_does_not_block_reopening() {
        let path = root();
        let draft = path.join("installation.new");
        fs::write(&draft, "partial").unwrap();
        fs::set_permissions(&draft, Permissions::from_mode(0o600)).unwrap();
        let id = Launch::acquire(&path).unwrap().installation_id;
        assert!(!draft.exists());
        assert_eq!(Launch::acquire(&path).unwrap().installation_id, id);
    }

    #[test]
    fn refuses_exposed_linked_or_damaged_identity() {
        let path = root();
        let id = path.join("installation");
        drop(Launch::acquire(&path).unwrap());
        let before = fs::read(&id).unwrap();
        for name in ["installation", "installation.new"] {
            let linked = root();
            symlink(&id, linked.join(name)).unwrap();
            assert!(Launch::acquire(&linked).is_err());
            assert_eq!(fs::read(&id).unwrap(), before);
        }
        fs::write(&id, "invalid").unwrap();
        assert!(Launch::acquire(&path).is_err());
        fs::write(&id, Uuid::new_v4().to_string()).unwrap();
        fs::set_permissions(&id, Permissions::from_mode(0o644)).unwrap();
        assert!(Launch::acquire(&path).is_err());
        let public = root();
        fs::set_permissions(&public, Permissions::from_mode(0o755)).unwrap();
        assert!(Launch::acquire(&public).is_err());
    }
}
