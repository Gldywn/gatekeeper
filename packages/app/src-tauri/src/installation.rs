use crate::local::{Manifest, Snapshot};
use std::{
    io,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

impl Manifest {
    pub fn supported(&self) -> bool {
        self.fixture()
    }

    pub fn initialize(&self, _root: &Path, _snapshot: &Snapshot) -> io::Result<()> {
        #[cfg(test)]
        if self.fixture() && _root.join("fail-init").try_exists()? {
            return Err(io::ErrorKind::Other.into());
        }
        if self.fixture() {
            return Ok(());
        }
        Err(io::ErrorKind::InvalidData.into())
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Status {
    Checking,
    Ready,
    Rejected,
    Retry(Instant),
}

#[derive(Default)]
pub struct Installation {
    checked: Mutex<Option<(Snapshot, Status)>>,
    loading: Mutex<()>,
    missing: AtomicBool,
}

impl Installation {
    pub(crate) fn set(&self, snapshot: Snapshot, status: Status) {
        *self.checked.lock().unwrap() = Some((snapshot, status));
    }

    pub(crate) fn status(&self, snapshot: &Snapshot) -> Option<Status> {
        self.checked
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(s, _)| s == snapshot)
            .map(|(_, status)| *status)
    }

    pub(crate) fn inspect(
        self: &Arc<Self>,
        root: &Path,
        manifest: &'static Manifest,
        snapshot: Snapshot,
    ) -> Status {
        match self.status(&snapshot) {
            None => (),
            Some(Status::Retry(until)) if Instant::now() >= until => (),
            Some(status) => return status,
        }
        self.set(snapshot.clone(), Status::Checking);
        let root = root.to_owned();
        let install = self.clone();
        std::thread::spawn(move || {
            // A read can initialize the same generation while Settings opens.
            let _guard = install.loading.lock().unwrap();
            if !matches!(install.status(&snapshot), Some(Status::Checking)) {
                return;
            }
            let current = || manifest.current(&root).as_ref().ok() == Some(&snapshot);
            let status = if manifest.verify(&root, &snapshot, None).is_err() || !current() {
                Status::Rejected
            } else if manifest.initialize(&root, &snapshot).is_err() {
                Status::Retry(Instant::now() + Duration::from_secs(30))
            } else if !current() {
                Status::Rejected
            } else {
                Status::Ready
            };
            let mut checked = install.checked.lock().unwrap();
            if let Some((current, result @ Status::Checking)) = checked.as_mut()
                && *current == snapshot
            {
                *result = status;
            }
        });
        Status::Checking
    }

    pub fn intact(&self) -> bool {
        !self.missing.load(Ordering::Acquire)
    }

    pub fn activate(&self) {
        self.missing.store(false, Ordering::Release);
    }
}
