use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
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
    _directory: File,
    installation_id: Uuid,
    nonce: Uuid,
    current: Option<Owner>,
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
        let path = root.join("installation");
        let mut options = OpenOptions::new();
        options
            .read(true)
            .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK);
        let installation_id = match options.open(&path) {
            Ok(file) => {
                private(&file, 0o600)?;
                let mut id = String::new();
                file.take(37).read_to_string(&mut id)?;
                Uuid::try_parse(&id)
                    .ok()
                    .filter(|v| v.to_string() == id && v.get_version_num() == 4)
                    .ok_or(io::ErrorKind::InvalidData)?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let mut file = options
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(path)?;
                private(&file, 0o600)?;
                let id = Uuid::new_v4();
                file.write_all(id.to_string().as_bytes())?;
                file.sync_all()?;
                id
            }
            Err(e) => return Err(e),
        };
        Ok(Self {
            _directory: directory,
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
}

fn private(file: &File, mode: u32) -> io::Result<()> {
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
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&path)
            .unwrap();
        path.canonicalize().unwrap()
    }

    #[test]
    fn exclusive_per_root_and_fenced_across_restarts() {
        let path = root();
        let mut app = Launch::acquire(&path).unwrap();
        assert_eq!(
            Launch::acquire(&path).err().unwrap().kind(),
            io::ErrorKind::WouldBlock
        );
        let first = app.start_child();
        assert!(app.accepts(first));
        let next = app.start_child();
        assert!(app.accepts(next) && !app.accepts(first));
        assert_eq!(first.launch_nonce, next.launch_nonce);
        assert_ne!(
            first.installation_id,
            Launch::acquire(&root()).unwrap().installation_id
        );
        drop(app);
        let mut reopened = Launch::acquire(&path).unwrap();
        let last = reopened.start_child();
        assert_eq!(first.installation_id, last.installation_id);
        assert_ne!(first.launch_nonce, last.launch_nonce);
        assert!(!reopened.accepts(next));
        assert!(reopened.accepts(last));
    }

    #[test]
    fn refuses_exposed_linked_or_damaged_identity() {
        let path = root();
        let id = path.join("installation");
        drop(Launch::acquire(&path).unwrap());
        let other = root();
        symlink(&id, other.join("installation")).unwrap();
        assert!(Launch::acquire(&other).is_err());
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
