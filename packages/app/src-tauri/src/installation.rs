use crate::{
    local::{KEV, Snapshot, Store, enough_memory, sysctl},
    service::process::Child,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, ErrorKind::InvalidData, Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const PROTOCOL: u32 = 1;
const LIMIT: u32 = 8192;
// The first load reads 9 GB and compiles Metal kernels.
const READY: Duration = Duration::from_secs(180);
const REPLY: Duration = Duration::from_secs(60);
const BACKOFF: Duration = Duration::from_secs(30);
pub(crate) const IDLE: Duration = Duration::from_secs(300);

// One owned process with the model in memory. Dropping it ends the process.
struct Helper {
    child: Child,
    channel: BufReader<UnixStream>,
    snapshot: Snapshot,
    used: Instant,
    stops: u64,
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.channel.get_ref().shutdown(Shutdown::Both);
        self.child.finish();
    }
}

impl Helper {
    fn start(
        store: &Store,
        snapshot: &Snapshot,
        stop: &Mutex<Option<UnixStream>>,
        stops: u64,
    ) -> io::Result<Self> {
        let id = snapshot.generation.id;
        let [models, folder] = KEV.folders(store, id);
        let executable = KEV.bundle(store, id).join("Contents/MacOS/gatekeeper-kev");
        let (channel, side) = UnixStream::pair()?;
        channel.set_read_timeout(Some(READY))?;
        channel.set_write_timeout(Some(REPLY))?;
        *stop.lock().unwrap() = Some(channel.try_clone()?);
        let child = Child::spawn(&folder, &[executable.as_os_str()], None, &side)
            .map_err(|()| io::Error::from(InvalidData))?;
        drop(side);
        let mut helper = Self {
            child,
            channel: BufReader::new(channel),
            snapshot: snapshot.clone(),
            used: Instant::now(),
            stops,
        };
        // Nothing crosses the channel before the running code proves to be the pinned code.
        KEV.verify_process(helper.child.pid)?;
        let ready =
            helper.exchange(format!("{}\n", json!({"model":models.to_str()})).as_bytes())?;
        if ready["protocol"] != PROTOCOL || ready["limit"] != LIMIT {
            return Err(InvalidData.into());
        }
        #[cfg(feature = "proof")]
        println!("kev pid={} ready={ready}", helper.child.pid);
        helper.channel.get_ref().set_read_timeout(Some(REPLY))?;
        Ok(helper)
    }

    fn exchange(&mut self, line: &[u8]) -> io::Result<Value> {
        self.channel.get_mut().write_all(line)?;
        let mut reply = Vec::new();
        (&mut self.channel)
            .take(64 * 1024)
            .read_until(b'\n', &mut reply)?;
        self.used = Instant::now();
        if reply.last() != Some(&b'\n') {
            return Err(InvalidData.into());
        }
        Ok(serde_json::from_slice(&reply)?)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Status {
    Checking,
    Ready,
    Rejected,
    Retry(Instant),
}

pub(crate) struct Installation {
    pub store: Store,
    checked: Mutex<Option<(Snapshot, Status)>>,
    verified: Mutex<Option<Snapshot>>,
    // Held while loading, answering and ending, so there is never a second process.
    helper: Mutex<Option<Helper>>,
    stop: Mutex<Option<UnixStream>>,
    missing: AtomicBool,
    // Counts the stops. A helper from an earlier count is on its way out.
    stops: AtomicU64,
    loading: AtomicUsize,
}

impl Installation {
    pub fn new(root: &Path) -> Self {
        Self {
            store: Store::new(root),
            checked: Mutex::default(),
            verified: Mutex::default(),
            helper: Mutex::default(),
            stop: Mutex::default(),
            missing: AtomicBool::default(),
            stops: AtomicU64::default(),
            loading: AtomicUsize::default(),
        }
    }

    pub fn set(&self, snapshot: Snapshot, status: Status) {
        *self.checked.lock().unwrap() = Some((snapshot, status));
    }

    pub fn status(&self, snapshot: &Snapshot) -> Option<Status> {
        self.checked
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(s, _)| s == snapshot)
            .map(|(_, status)| *status)
    }

    fn open(&self, snapshot: &Snapshot) -> Result<Helper, Status> {
        let stops = self.stops.load(Ordering::Acquire);
        // A stop is no failure, so the next load need not wait.
        let failed = || {
            let stopped = self.stops.load(Ordering::Acquire) != stops;
            Status::Retry(Instant::now() + if stopped { Duration::ZERO } else { BACKOFF })
        };
        let current = || KEV.current(&self.store).as_ref().ok() == Some(snapshot);
        // The same inodes and change times mean the same bytes, so the 9 GB are only
        // digested once per launch. The helper is checked before every start.
        let known = self.verified.lock().unwrap().as_ref() == Some(snapshot);
        if (!known && KEV.verify_models(&self.store, snapshot, None).is_err())
            || KEV
                .verify_helper(&self.store, snapshot.generation.id)
                .is_err()
            || !current()
        {
            return Err(Status::Rejected);
        }
        *self.verified.lock().unwrap() = Some(snapshot.clone());
        // The files can come from a backup of a larger Mac.
        if !enough_memory() || self.stops.load(Ordering::Acquire) != stops {
            return Err(failed());
        }
        let helper =
            Helper::start(&self.store, snapshot, &self.stop, stops).map_err(|_| failed())?;
        if !current() {
            return Err(Status::Rejected);
        }
        Ok(helper)
    }

    pub fn inspect(self: &Arc<Self>, snapshot: Snapshot) -> Status {
        match self.status(&snapshot) {
            None => (),
            Some(Status::Retry(until)) if Instant::now() >= until => (),
            Some(status) => return status,
        }
        self.set(snapshot.clone(), Status::Checking);
        self.in_background(move |install| {
            // A read can load the same generation while Settings opens.
            let mut slot = install.helper.lock().unwrap();
            if !matches!(install.status(&snapshot), Some(Status::Checking)) {
                return;
            }
            let status = install.load(&mut slot, &snapshot);
            let mut checked = install.checked.lock().unwrap();
            if let Some((current, result @ Status::Checking)) = checked.as_mut()
                && *current == snapshot
            {
                *result = status;
            }
        });
        Status::Checking
    }

    fn in_background(self: &Arc<Self>, load: impl FnOnce(&Self) + Send + 'static) {
        self.loading.fetch_add(1, Ordering::AcqRel);
        let install = self.clone();
        thread::spawn(move || {
            load(&install);
            install.loading.fetch_sub(1, Ordering::AcqRel);
        });
    }

    fn discard_stopped(&self, slot: &mut Option<Helper>) {
        let stops = self.stops.load(Ordering::Acquire);
        if slot.as_ref().is_some_and(|h| h.stops != stops) {
            *slot = None;
        }
    }

    fn load(&self, slot: &mut Option<Helper>, snapshot: &Snapshot) -> Status {
        self.discard_stopped(slot);
        if slot.as_ref().is_none_or(|h| h.snapshot != *snapshot) {
            *slot = None;
            match self.open(snapshot) {
                Ok(helper) => *slot = Some(helper),
                Err(status) => {
                    if matches!(status, Status::Rejected) {
                        self.missing.store(true, Ordering::Release);
                    }
                    return status;
                }
            }
        }
        Status::Ready
    }

    // Loads ahead of the next read, or keeps a loaded model for another idle period.
    pub fn warm(self: &Arc<Self>) {
        // A load or an answer in progress already does both.
        let Ok(mut slot) = self.helper.try_lock() else {
            return;
        };
        let stops = self.stops.load(Ordering::Acquire);
        if let Some(helper) = slot.as_mut().filter(|h| h.stops == stops) {
            helper.used = Instant::now();
            return;
        }
        drop(slot);
        let Some(snapshot) = KEV.current(&self.store).ok().filter(|s| self.may_load(s)) else {
            return;
        };
        self.in_background(move |install| {
            let status = install.load(&mut install.helper.lock().unwrap(), &snapshot);
            install.set(snapshot, status);
        });
    }

    fn may_load(&self, snapshot: &Snapshot) -> bool {
        self.intact()
            && match self.status(snapshot) {
                Some(Status::Rejected) => false,
                Some(Status::Retry(until)) => Instant::now() >= until,
                _ => true,
            }
    }

    // False only while a load is worth waiting for, which this call starts if needed. A
    // failure settles too: the read then gets its unavailable answer and goes to a person.
    pub fn settled(self: &Arc<Self>) -> bool {
        self.warm();
        self.loading.load(Ordering::Acquire) == 0
    }

    pub fn intact(&self) -> bool {
        !self.missing.load(Ordering::Acquire)
    }

    pub fn activate(&self) {
        self.missing.store(false, Ordering::Release);
    }

    fn answer(&self, id: u64, line: &[u8]) -> Option<Value> {
        let mut slot = self.helper.lock().unwrap();
        self.discard_stopped(&mut slot);
        let snapshot = KEV.current(&self.store).ok().filter(|_| self.intact());
        let changed = slot
            .as_ref()
            .is_some_and(|h| Some(&h.snapshot) != snapshot.as_ref());
        let Some(snapshot) = snapshot.filter(|_| !changed) else {
            // Replaced files need a new choice, even if the old ones come back.
            self.missing.store(true, Ordering::Release);
            *slot = None;
            return None;
        };
        if slot.is_none() {
            if !self.may_load(&snapshot) {
                return None;
            }
            let status = self.load(&mut slot, &snapshot);
            self.set(snapshot.clone(), status);
        }
        match slot.as_mut()?.exchange(line) {
            Ok(mut reply) if reply["id"] == id => Some(reply["value"].take()),
            _ => {
                *slot = None;
                self.set(snapshot, Status::Retry(Instant::now() + BACKOFF));
                None
            }
        }
    }

    pub fn serve(&self, mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
        #[derive(Deserialize)]
        struct Request {
            id: u64,
        }
        let mut line = Vec::new();
        loop {
            line.clear();
            if (&mut input)
                .take(4 * 1024 * 1024)
                .read_until(b'\n', &mut line)?
                == 0
            {
                return Ok(());
            }
            if line.last() != Some(&b'\n') {
                return Err(InvalidData.into());
            }
            let Request { id } = serde_json::from_slice(&line)?;
            let value = self.answer(id, &line);
            writeln!(output, "{}", json!({"id":id,"value":value}))?;
            output.flush()?;
        }
    }

    // Closing the channel ends even a load or an answer in progress, without waiting.
    pub fn stop(self: &Arc<Self>) -> JoinHandle<()> {
        self.stops.fetch_add(1, Ordering::AcqRel);
        if let Some(channel) = self.stop.lock().unwrap().take() {
            let _ = channel.shutdown(Shutdown::Both);
        }
        let install = self.clone();
        thread::spawn(move || install.discard_stopped(&mut install.helper.lock().unwrap()))
    }

    // The process gets two seconds to leave before it is killed. The extra second
    // covers its reaping. A digest in progress holds no process.
    pub fn stop_now(self: &Arc<Self>) {
        let done = self.stop();
        let until = Instant::now() + Duration::from_secs(3);
        while !done.is_finished() && Instant::now() < until {
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn expire(self: &Arc<Self>, idle: Duration) {
        let Ok(slot) = self.helper.try_lock() else {
            return;
        };
        let Some(helper) = slot.as_ref() else {
            return;
        };
        // DISPATCH_MEMORYPRESSURE_CRITICAL is 4.
        let pressed = sysctl::<i32>(c"kern.memorystatus_vm_pressure_level") == Some(4);
        if !pressed && helper.used.elapsed() < idle {
            return;
        }
        let snapshot = helper.snapshot.clone();
        drop(slot);
        self.stop();
        if pressed {
            self.set(snapshot, Status::Retry(Instant::now() + BACKOFF));
        }
    }

    #[cfg(any(test, feature = "proof"))]
    pub fn pid(&self) -> Option<i32> {
        let stops = self.stops.load(Ordering::Acquire);
        let slot = self.helper.lock().unwrap();
        Some(slot.as_ref().filter(|h| h.stops == stops)?.child.pid)
    }
}

#[cfg(test)]
mod tests;
