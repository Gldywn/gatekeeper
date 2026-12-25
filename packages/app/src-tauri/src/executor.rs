use crate::connection::{Cause, Connection};
#[cfg(target_os = "macos")]
use crate::{
    connection::Presented,
    trust::{Check, Refusal},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::os::{
    fd::OwnedFd,
    unix::{fs::DirBuilderExt, net::UnixStream},
};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError, RwLock, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |t| t.as_millis() as u64)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Run {
    pub attempt_id: String,
    pub sql: String,
    access: String,
    pub deadline: u64,
    pub timeout_ms: u32,
    pub max_rows: usize,
    pub max_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_check: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_check: Option<Value>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Job {
    pub connection: Connection,
    pub request: Run,
}

impl Run {
    /// A read, the only access the raw executor contract accepts.
    pub fn parse(body: &Value, lease: u64) -> Result<Self, ()> {
        Self::parse_as(body, lease, false)
    }

    /// A change the service bound to `write` or `destructive`. Automatic checks never apply.
    pub fn parse_change(body: &Value, lease: u64) -> Result<Self, ()> {
        Self::parse_as(body, lease, true)
    }

    pub fn writable(&self) -> bool {
        self.access != "read"
    }

    fn parse_as(body: &Value, lease: u64, change: bool) -> Result<Self, ()> {
        let mut run = Self::deserialize(body).map_err(|_| ())?;
        run.deadline = run.deadline.min(lease);
        let access = if change {
            matches!(run.access.as_str(), "write" | "destructive")
                && run.routine_check.is_none()
                && run.permission_check.is_none()
        } else {
            run.access == "read"
        };
        if !access
            || run.attempt_id.is_empty()
            || run.attempt_id.len() > 512
            || run.attempt_id.contains('\0')
            || run.sql.is_empty()
            || run.sql.len() > 1_048_576
            || run.sql.contains('\0')
            || run.deadline <= now()
            || run.timeout_ms > i32::MAX as u32
            || !(1..=if change { MAX_ROWS } else { 100_000 }).contains(&run.max_rows)
            || !(1..=8_388_608).contains(&run.max_bytes)
        {
            return Err(());
        }
        Ok(run)
    }
}

/// Rows a receipt keeps, as the service accepts them.
pub const MAX_ROWS: usize = 10_000;

/// The approved outcome as the service stores it: fields, counts and the longest prefix of rows
/// whose JSON encoding fits in `limit` bytes. None when even the outcome without rows does not.
/// The child finalizes a change with it before asking to commit, and the host caps every result
/// with it, so both cut at the same row.
pub(crate) fn receipt(mut result: Value, limit: usize) -> Option<Value> {
    let rows = std::mem::take(&mut result["rows"]);
    let rows = rows.as_array()?;
    // A change drains its rows, so it knows the total even past the cut.
    let total = result["rowCount"]
        .as_u64()
        .or((result["truncated"] != true).then_some(rows.len() as u64));
    let mut outcome = json!({
        "status": "approved", "fields": result["fields"], "rows": [],
        "truncated": result["truncated"], "rowCount": total,
    });
    if let Some(changed) = result["affectedRows"].as_u64() {
        outcome["affectedRows"] = json!(changed);
    }
    // A cut encodes one byte shorter. Reserve the extra byte only if the last row fits.
    if !rows.is_empty() {
        outcome["truncated"] = json!(true);
    }
    let mut size = serde_json::to_vec(&outcome).ok()?.len();
    if size > limit {
        return None;
    }
    let mut keep = 0;
    for row in rows.iter().take(MAX_ROWS) {
        size += serde_json::to_vec(row).ok()?.len() + usize::from(keep > 0);
        let complete = keep + 1 == rows.len() && result["truncated"] != true;
        if size > limit || (complete && size == limit) {
            break;
        }
        keep += 1;
    }
    if keep == rows.len() {
        outcome["truncated"] = result["truncated"].clone();
    }
    outcome["rows"] = Value::Array(rows[..keep].to_vec());
    Some(outcome)
}

pub fn failure(kind: &str, dispatched: bool, code: Option<String>) -> Value {
    // The wire contract uses fixed diagnostics. Never forward a server message.
    let message = match kind {
        "refused" => "The run request is invalid.",
        "timeout" => "The statement timed out.",
        "cancelled" => "The run was stopped.",
        "database" => "The statement failed.",
        _ => "The connection failed.",
    };
    let mut reply = json!({"ok":false,"kind":kind,"dispatched":dispatched,"message":message});
    if let Some(code) = code {
        reply["code"] = json!(code);
    }
    reply
}

#[derive(Default)]
pub struct Probes {
    stop: Mutex<Stop>,
    active: RwLock<()>,
}

impl Probes {
    pub fn test(&self, connection: Connection) -> Result<(), Cause> {
        #[cfg(feature = "proof")]
        if !isolated_database(&connection) {
            return if connection.fields.user == "analyst" {
                Ok(())
            } else {
                Err(Cause::Unknown)
            };
        }
        match self.probe(connection, Value::Null) {
            Ok(Value::Bool(true)) => Ok(()),
            Ok(value) => Err(serde_json::from_value(value).unwrap_or(Cause::Unknown)),
            Err(()) => Err(Cause::Unknown),
        }
    }

    /// A test the person asked for in the connection form. Nothing else may read a certificate.
    #[cfg(target_os = "macos")]
    pub fn check(&self, connection: Connection, check: Check) -> Result<Option<String>, Refusal> {
        #[derive(Deserialize)]
        struct Answer {
            cause: Cause,
            certificate: Option<Box<Presented>>,
        }
        #[cfg(feature = "proof")]
        if !isolated_database(&connection) {
            return self.test(connection).map(|()| None).map_err(Refusal::from);
        }
        match self.probe(connection, json!(check.mode())) {
            Ok(Value::Bool(true)) => Ok(None),
            Ok(value) if value["changeUser"].is_string() => {
                Ok(value["changeUser"].as_str().map(str::to_owned))
            }
            Ok(value) => Err(serde_json::from_value::<Answer>(value).map_or(
                Cause::Unknown.into(),
                |answer| Refusal {
                    cause: answer.cause,
                    certificate: answer.certificate,
                },
            )),
            Err(()) => Err(Cause::Unknown.into()),
        }
    }

    pub(crate) fn probe(&self, connection: Connection, structure: Value) -> Result<Value, ()> {
        #[cfg(feature = "proof")]
        if !isolated_database(&connection) {
            return Err(());
        }
        let _active = self.active.read().map_err(|_| ())?;
        if self.stop.lock().map_err(|_| ())?.closing {
            return Err(());
        }
        let mut payload = json!(connection);
        payload["structure"] = structure;
        let payload = serde_json::to_vec(&payload).map_err(|_| ())?;
        let mut dispatched = false;
        supervise(payload, None, &mut dispatched, &self.stop, None).map_err(|_| ())
    }

    pub(crate) fn interrupt(&self) {
        self.stop
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .closing = true;
    }

    pub fn close(&self) {
        self.interrupt();
        // Both explicit tests and background probes must reap their children before exit.
        drop(self.active.write().unwrap_or_else(PoisonError::into_inner));
    }
}

#[cfg(feature = "proof")]
pub(crate) fn isolated_database(connection: &Connection) -> bool {
    let f = &connection.fields;
    f.host == "127.0.0.1"
        && f.user == "gatekeeper_test"
        && f.port >= 10240
        && f.port != 54329
        && std::env::var("GATEKEEPER_TEST_PG_PORT").ok() == Some(f.port.to_string())
}

#[derive(Default)]
struct Stop {
    #[cfg(debug_assertions)]
    commit_wait_cap: Option<Duration>,
    closing: bool,
    done: bool,
    outcome: Option<Value>,
    waiting: Vec<mpsc::Sender<Value>>,
}

impl Stop {
    fn answer(&mut self, result: Value) {
        for waiter in self.waiting.drain(..) {
            let _ = waiter.send(result.clone());
        }
        self.outcome = (result["kind"] != "error").then_some(result);
    }
}

#[derive(Default)]
pub struct Executor {
    #[cfg(debug_assertions)]
    pub commit_wait_cap: Option<Duration>,
    closed: bool,
    used: HashMap<String, Arc<Mutex<Stop>>>,
    workers: Vec<JoinHandle<()>>,
}

// The host serializes directory changes through the driver's acknowledgment.
pub type Handoff = Box<dyn FnOnce(&mut dyn FnMut() -> io::Result<()>) -> io::Result<()> + Send>;

impl Executor {
    #[cfg(test)]
    pub(crate) fn hold_slots(&mut self) -> Vec<mpsc::Sender<()>> {
        (0..16)
            .map(|_| {
                let (hold, wait) = mpsc::channel();
                self.workers.push(std::thread::spawn(move || {
                    let _ = wait.recv();
                }));
                hold
            })
            .collect()
    }

    pub fn run(
        &mut self,
        connection: Connection,
        body: &Value,
        lease: u64,
        handoff: Option<Handoff>,
        reply: impl FnOnce(Value) + Send + 'static,
    ) {
        self.start(connection, Run::parse(body, lease), handoff, reply);
    }

    /// Runs a change the service bound to `write` or `destructive` in one read-write
    /// transaction, committed only on a confirmed outcome.
    pub fn run_change(
        &mut self,
        connection: Connection,
        body: &Value,
        lease: u64,
        handoff: Option<Handoff>,
        reply: impl FnOnce(Value) + Send + 'static,
    ) {
        self.start(connection, Run::parse_change(body, lease), handoff, reply);
    }

    pub(crate) fn has_capacity(&mut self) -> bool {
        self.workers.retain(|w| !w.is_finished());
        !self.closed && self.workers.len() < 16
    }

    fn start(
        &mut self,
        connection: Connection,
        run: Result<Run, ()>,
        handoff: Option<Handoff>,
        reply: impl FnOnce(Value) + Send + 'static,
    ) {
        let Ok(run) = run else {
            return reply(failure("refused", false, None));
        };
        if !self.has_capacity() || self.used.contains_key(&run.attempt_id) {
            return reply(failure("refused", false, None));
        }
        let stop = Arc::new(Mutex::new(Stop {
            #[cfg(debug_assertions)]
            commit_wait_cap: self.commit_wait_cap,
            ..Stop::default()
        }));
        self.used.insert(run.attempt_id.clone(), stop.clone());
        self.workers.push(std::thread::spawn(move || {
            let value = execute(connection, run, &stop, handoff);
            {
                let mut state = stop.lock().unwrap();
                state.done = true;
                state.answer(json!({"kind":"notFound"}));
            }
            reply(value);
        }));
    }

    pub(crate) fn committing(&self, id: &str) -> bool {
        self.used
            .get(id)
            .and_then(|s| s.try_lock().ok())
            .is_some_and(|s| {
                s.outcome
                    .as_ref()
                    .is_some_and(|v| v["kind"] == "committing")
            })
    }

    pub fn cancel(&self, id: &str) -> mpsc::Receiver<Value> {
        let (tx, rx) = mpsc::channel();
        if let Some(stop) = self.used.get(id) {
            let mut state = stop.lock().unwrap();
            if !state.done && !state.closing {
                if let Some(result) = &state.outcome {
                    let _ = tx.send(result.clone());
                } else {
                    state.waiting.push(tx);
                }
                return rx;
            }
        }
        let _ = tx.send(json!({"kind":"notFound"}));
        rx
    }

    pub(crate) fn interrupt(&self, id: &str) {
        if let Some(stop) = self.used.get(id) {
            stop.lock().unwrap_or_else(PoisonError::into_inner).closing = true;
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        for stop in self.used.values() {
            stop.lock().unwrap_or_else(PoisonError::into_inner).closing = true;
        }
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
        self.used.clear();
    }
}

impl Drop for Executor {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(target_os = "macos")]
struct QueryActivity(*mut std::ffi::c_void);

#[cfg(target_os = "macos")]
impl QueryActivity {
    fn begin() -> Self {
        unsafe extern "C" {
            fn begin_query_activity() -> *mut std::ffi::c_void;
        }
        Self(unsafe { begin_query_activity() })
    }
}

#[cfg(target_os = "macos")]
impl Drop for QueryActivity {
    fn drop(&mut self) {
        unsafe extern "C" {
            fn end_query_activity(token: *mut std::ffi::c_void);
        }
        unsafe { end_query_activity(self.0) };
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn running_query_holds_a_system_activity() {
    assert!(!QueryActivity::begin().0.is_null());
}

fn execute(
    connection: Connection,
    request: Run,
    stop: &Mutex<Stop>,
    handoff: Option<Handoff>,
) -> Value {
    #[cfg(target_os = "macos")]
    let _activity = QueryActivity::begin();
    let job = Job {
        connection,
        request,
    };
    let Ok(payload) = serde_json::to_vec(&job) else {
        return failure("refused", false, None);
    };
    let mut dispatched = false;
    supervise(payload, Some(&job.request), &mut dispatched, stop, handoff).unwrap_or_else(|e| {
        let state = stop.lock().unwrap();
        // The host can reject the handoff because Stop arrived while it held the lock.
        let sent = state.outcome.as_ref().is_some_and(|v| v["kind"] == "sent")
            || (!dispatched && !state.waiting.is_empty());
        failure(
            if state.closing {
                "connection"
            } else if sent && (!dispatched || e.kind() == io::ErrorKind::TimedOut) {
                "cancelled"
            } else if !dispatched && now() >= job.request.deadline {
                "refused"
            } else if e.kind() == io::ErrorKind::TimedOut {
                "timeout"
            } else {
                "connection"
            },
            dispatched,
            None,
        )
    })
}

// A single DataRow can be much larger than the retention cap. Bound the libpq
// process as well as the decoded response in the parent.
#[cfg(target_os = "linux")]
fn check_memory(pid: u32) -> io::Result<()> {
    let path = format!("/proc/{pid}/status");
    let status = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let rss = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))
        .and_then(|line| line.split_whitespace().next())
        .and_then(|v| v.parse::<u64>().ok());
    if rss.is_some_and(|kb| kb > 256 * 1024) {
        return Err(io::ErrorKind::OutOfMemory.into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn check_memory(pid: u32) -> io::Result<()> {
    let mut task = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = size_of::<libc::proc_taskinfo>() as i32;
    let n = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTASKINFO,
            0,
            task.as_mut_ptr().cast(),
            size,
        )
    };
    if n == size && unsafe { task.assume_init() }.pti_resident_size > 256 * 1024 * 1024 {
        return Err(io::ErrorKind::OutOfMemory.into());
    }
    Ok(())
}

// PostgreSQL disables statement_timeout during COMMIT. Only this deadline bounds the wait.
fn commit_wait(timeout_ms: u32) -> Duration {
    if timeout_ms == 0 {
        Duration::from_secs(600)
    } else {
        Duration::from_millis(u64::from(timeout_ms) + 1000).max(Duration::from_secs(31))
    }
}

fn supervise(
    mut payload: Vec<u8>,
    request: Option<&Run>,
    dispatched: &mut bool,
    stop: &Mutex<Stop>,
    mut handoff: Option<Handoff>,
) -> io::Result<Value> {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let (mut pipe, peer) = UnixStream::pair()?;
    pipe.set_write_timeout(Some(Duration::from_secs(2)))?;
    pipe.set_read_timeout(Some(Duration::from_millis(10)))?;
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg(match request {
        Some(run) if run.writable() => "--write",
        Some(_) => "--read",
        None => "--test-connection",
    })
    .env_clear()
    .env("OPENSSL_CONF", "/dev/null")
    .current_dir(&dir)
    .stdin(Stdio::from(OwnedFd::from(peer.try_clone()?)))
    .stdout(Stdio::from(OwnedFd::from(peer)))
    .stderr(Stdio::null());
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let result = (|| {
        let mut child = cmd.spawn()?;
        drop(cmd);
        let mut until = Some(Instant::now() + Duration::from_secs(12));
        let running_deadline = |run: &Run| {
            (run.timeout_ms > 0)
                .then(|| Instant::now() + Duration::from_millis(u64::from(run.timeout_ms) + 1000))
        };
        let stop_deadline = |until: Option<Instant>| {
            let grace = Instant::now() + Duration::from_secs(3);
            Some(until.map_or(grace, |end| end.min(grace)))
        };
        let mut decided = false;
        let value = (|| {
            payload.push(b'\n');
            pipe.write_all(&payload)?;
            if request.is_none() {
                pipe.shutdown(std::net::Shutdown::Write)?;
            }
            let mut out = Vec::new();
            let mut buf = [0; 65536];
            let mut stopping = false;
            // Any stop request before the commit decision rolls a change back, even one whose
            // cancel could not be sent: the person asked for no change.
            let mut asked = false;
            loop {
                if until.is_some_and(|end| Instant::now() >= end)
                    || (!*dispatched && request.is_some_and(|run| now() >= run.deadline))
                {
                    if asked {
                        return Err(io::ErrorKind::BrokenPipe.into());
                    }
                    return Err(io::ErrorKind::TimedOut.into());
                }
                check_memory(child.id())?;
                {
                    let mut state = stop.lock().unwrap();
                    if state.closing {
                        return Err(io::ErrorKind::Interrupted.into());
                    }
                    if !state.waiting.is_empty() && !stopping {
                        if !*dispatched {
                            state.answer(json!({"kind":"sent"}));
                            return Err(io::ErrorKind::Interrupted.into());
                        }
                        pipe.write_all(b"S")?;
                        until = stop_deadline(until);
                        stopping = true;
                        asked = true;
                    }
                }
                match pipe.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => out.extend_from_slice(&buf[..n]),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e),
                }
                if out.len() > 64 * 1024 * 1024 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if stopping && (out.starts_with(b"sent\n") || out.starts_with(b"error\n")) {
                    let result = if out[0] == b's' {
                        out.drain(..5);
                        json!({"kind":"sent"})
                    } else {
                        out.drain(..6);
                        stopping = false;
                        json!({"kind":"error","message":"The stop request could not be sent."})
                    };
                    stop.lock().unwrap().answer(result);
                }
                if out == b"ready\n" {
                    let run = request
                        .filter(|_| !*dispatched)
                        .ok_or(io::ErrorKind::InvalidData)?;
                    let mut send = || -> io::Result<()> {
                        let mut state = stop.lock().unwrap();
                        if state.closing {
                            return Err(io::ErrorKind::Interrupted.into());
                        }
                        if !state.waiting.is_empty() {
                            state.answer(json!({"kind":"sent"}));
                            return Err(io::ErrorKind::Interrupted.into());
                        }
                        if now() >= run.deadline {
                            return Err(io::ErrorKind::TimedOut.into());
                        }
                        *dispatched = true;
                        until = running_deadline(run);
                        pipe.write_all(b"R")?;
                        pipe.set_read_timeout(Some(Duration::from_secs(1)))?;
                        let mut ack = [0];
                        pipe.read_exact(&mut ack)?;
                        if ack != *b"D" {
                            return Err(io::ErrorKind::InvalidData.into());
                        }
                        pipe.set_read_timeout(Some(Duration::from_millis(10)))
                    };
                    if let Some(authorize) = handoff.take() {
                        authorize(&mut send)?;
                    } else {
                        send()?;
                    }
                    out.clear();
                }
                if out == b"commit\n" {
                    let run = request
                        .filter(|run| *dispatched && run.writable() && !decided)
                        .ok_or(io::ErrorKind::InvalidData)?;
                    let mut state = stop.lock().unwrap();
                    if state.closing {
                        return Err(io::ErrorKind::Interrupted.into());
                    }
                    // A change can finish draining after the server stopped timing it.
                    let expired =
                        until.is_some_and(|end| Instant::now() + Duration::from_secs(1) >= end);
                    let commit = !expired && !asked && state.waiting.is_empty();
                    if commit {
                        // From here a stop can no longer undo the change.
                        state.outcome = Some(json!({"kind":"committing"}));
                        let wait = commit_wait(run.timeout_ms);
                        #[cfg(debug_assertions)]
                        let wait = state.commit_wait_cap.map_or(wait, |cap| wait.min(cap));
                        until = Some(Instant::now() + wait);
                    } else {
                        state.answer(json!({"kind":"sent"}));
                        until = stop_deadline(until);
                    }
                    pipe.write_all(if commit { b"C" } else { b"A" })?;
                    decided = true;
                    out.clear();
                }
                if request.is_some() && out.ends_with(b"\n") {
                    let mut state = stop.lock().unwrap();
                    state.done = true;
                    state.answer(json!({"kind":"notFound"}));
                    break;
                }
            }
            serde_json::from_slice(&out).map_err(io::Error::other)
        })();
        drop(pipe);
        // EOF asks the child to cancel the backend. Give its bounded cancel time to finish.
        let interrupt = *dispatched
            && !decided
            && value.as_ref().is_err_and(|e| {
                matches!(
                    e.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::TimedOut
                )
            });
        if value.is_ok() || interrupt {
            let grace = Instant::now() + Duration::from_millis(if interrupt { 2250 } else { 500 });
            while Instant::now() < grace && child.try_wait()?.is_none() {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        if child.try_wait()?.is_none() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        if request.is_none() && value.is_ok() && !status.success() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        value
    })();
    // The child leaves the authorities it checked here. None may outlive the test.
    let _ = fs::remove_dir_all(dir);
    result
}

#[test]
fn commit_has_its_own_reply_deadline() {
    for (limit, seconds) in [
        (0, 600),
        (100, 31),
        (30_000, 31),
        (60_000, 61),
        (1_800_000, 1801),
    ] {
        assert_eq!(commit_wait(limit), Duration::from_secs(seconds));
    }
}

#[test]
fn rejects_malformed_runs_and_expired_leases() {
    let run = json!({"attemptId":"a","sql":" select 1 ","access":"read","timeoutMs":3000,"deadline":now()+60_000,"maxRows":1,"maxBytes":1});
    assert_eq!(Run::parse(&run, u64::MAX).unwrap().sql, " select 1 ");
    assert!(Run::parse(&run, now()).is_err());
    for (field, value) in [
        ("sql", json!("a\0b")),
        ("access", json!("write")),
        ("attemptId", json!("")),
        ("deadline", json!(-1)),
        ("timeoutMs", json!(-1)),
        ("maxRows", json!(1.1)),
        ("maxBytes", json!(0)),
    ] {
        let mut invalid = run.clone();
        invalid[field] = value;
        assert!(Run::parse(&invalid, u64::MAX).is_err());
    }
}

#[test]
fn accepts_a_change_only_through_its_explicit_parse() {
    let run = json!({"attemptId":"a","sql":"UPDATE t SET v = 1","access":"write","timeoutMs":3000,"deadline":now()+60_000,"maxRows":1,"maxBytes":1});
    for access in ["write", "destructive"] {
        let mut change = run.clone();
        change["access"] = json!(access);
        assert!(Run::parse(&change, u64::MAX).is_err());
        assert!(Run::parse_change(&change, u64::MAX).unwrap().writable());
    }
    let mut read = run.clone();
    read["access"] = json!("read");
    assert!(Run::parse_change(&read, u64::MAX).is_err());
    assert!(!Run::parse(&read, u64::MAX).unwrap().writable());
    for field in ["routineCheck", "permissionCheck"] {
        let mut automatic = run.clone();
        automatic[field] = json!([]);
        assert!(Run::parse_change(&automatic, u64::MAX).is_err());
    }
    assert!(Run::parse_change(&run, now()).is_err());
}

#[test]
fn caps_a_change_at_the_rows_its_receipt_can_hold() {
    let run = json!({"attemptId":"a","sql":"UPDATE t SET v = 1","access":"write","timeoutMs":3000,"deadline":now()+60_000,"maxRows":MAX_ROWS,"maxBytes":1});
    assert!(Run::parse_change(&run, u64::MAX).is_ok());
    let mut more = run.clone();
    more["maxRows"] = json!(MAX_ROWS + 1);
    assert!(Run::parse_change(&more, u64::MAX).is_err());
    more["access"] = json!("read");
    assert!(Run::parse(&more, u64::MAX).is_ok());
}

#[test]
fn receipt_cuts_where_the_encoding_stops_fitting() {
    let result = |rows: Value, total: u64| {
        json!({"ok":true,"fields":[{"name":"v","typeOid":25}],"rows":rows,"truncated":false,
            "rowCount":total,"affectedRows":total})
    };
    let one = receipt(result(json!([["a"]]), 1), usize::MAX).unwrap();
    let limit = serde_json::to_vec(&one).unwrap().len();
    assert_eq!(one["rows"], json!([["a"]]));
    assert_eq!(receipt(result(json!([["a"]]), 1), limit).unwrap(), one);
    // A longer count alone pushes the only row out, and the cut is recorded with the total.
    let cut = receipt(result(json!([["a"]]), 10), limit).unwrap();
    assert_eq!(cut["rows"], json!([]));
    assert_eq!(
        (cut["truncated"].clone(), cut["rowCount"].clone()),
        (json!(true), json!(10))
    );
    let empty = receipt(result(json!([["a"]]), 1), 115).unwrap();
    assert_eq!(empty["rows"], json!([]));
    assert_eq!(empty["truncated"], true);
    assert!(receipt(result(json!([["a"]]), 1), 114).is_none());
    let prefix = receipt(result(json!([["a"], ["b"]]), 2), limit - 1).unwrap();
    assert_eq!(prefix["rows"], json!([["a"]]));
    assert_eq!(prefix["truncated"], true);
    // Without room for the fields and counts there is no receipt at all.
    assert!(receipt(result(json!([]), 1), 20).is_none());
    // The host caps the child's finalized receipt to the same rows.
    let mut finished = cut.clone();
    finished.as_object_mut().unwrap().remove("status");
    finished["ok"] = json!(true);
    assert_eq!(receipt(finished, limit).unwrap(), cut);
}
