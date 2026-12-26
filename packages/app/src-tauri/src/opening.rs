//! Only the native host owns an opening. A driver gets the prepared route alone.

use crate::{
    connection::{Cause, Connection, Presented, Tls},
    executor::Probes,
    launch::check_dir,
    profiles::Setup,
    trust::{Check, Refusal},
};
use std::collections::BTreeMap;
use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs;
use std::io::{self, Read};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::os::{
    fd::AsRawFd,
    unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt},
        net::UnixStream,
    },
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[cfg(test)]
pub(crate) mod tests;

pub(crate) struct Account {
    pub shell: PathBuf,
    home: PathBuf,
    user: String,
}

impl Account {
    #[cfg(any(test, not(feature = "proof")))]
    fn lookup() -> Result<Self, ()> {
        // Copy the strings before getpwuid_r's caller-owned scratch buffer goes away.
        unsafe {
            let uid = libc::getuid();
            let mut buf = vec![0; 65536];
            let mut account = std::mem::zeroed();
            let mut found = std::ptr::null_mut();
            if libc::getpwuid_r(uid, &mut account, buf.as_mut_ptr(), buf.len(), &mut found) != 0
                || found.is_null()
                || account.pw_uid != uid
            {
                return Err(());
            }
            let copy = |ptr: *const libc::c_char| {
                if ptr.is_null() {
                    return Err(());
                }
                std::ffi::CStr::from_ptr(ptr)
                    .to_str()
                    .map(str::to_owned)
                    .map_err(|_| ())
            };
            let shell = PathBuf::from(copy(account.pw_shell)?);
            let home = PathBuf::from(copy(account.pw_dir)?);
            let user = copy(account.pw_name)?;
            if !shell.is_absolute() || !home.is_absolute() || user.is_empty() {
                return Err(());
            }
            Ok(Self { shell, home, user })
        }
    }

    #[cfg(not(any(test, feature = "proof")))]
    pub fn resolve(_: &Path) -> Result<Self, ()> {
        Self::lookup()
    }

    #[cfg(any(test, feature = "proof"))]
    pub fn resolve(root: &Path) -> Result<Self, ()> {
        let home = root.join("fixture home");
        if !home.is_dir() || home.canonicalize().map_err(|_| ())? != home {
            return Err(());
        }
        Ok(Self {
            shell: home.join(if home.join("unsupported").exists() {
                "unsupported"
            } else {
                "zsh"
            }),
            home,
            user: "fixture".into(),
        })
    }

    fn args(&self) -> Result<&'static [&'static str], ()> {
        match self.shell.file_name().and_then(|s| s.to_str()) {
            Some("zsh") => Ok(&["-l", "-i", "+o", "MONITOR", "-c", "--"]),
            Some("bash") => Ok(&["--login", "-i", "+m", "-c", "--"]),
            _ => Err(()),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Failure {
    Unsupported,
    Command(usize),
    Taken,
    Timeout,
    Probe(Cause, bool),
    Connection,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Stage {
    Running(usize),
    Waiting,
    Checking,
    Ready,
    Failed(Failure),
    Cancelled,
}

const LIMIT: usize = 16384;
const TICK: Duration = Duration::from_millis(20);
const FINISH: Duration = Duration::from_secs(if cfg!(test) { 6 } else { 300 });
const ADDRESS: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });

pub(crate) struct Progress {
    pub stage: Stage,
    tail: Option<Vec<u8>>,
    pids: Vec<(i32, i32)>,
    address: Option<SocketAddr>,
}

impl Progress {
    pub fn route(&self, mut conn: Connection) -> Option<Connection> {
        if !self.ready() {
            return None;
        }
        pin(&mut conn, self.address?);
        Some(conn)
    }

    pub fn ready(&self) -> bool {
        self.stage == Stage::Ready
            && self
                .pids
                .iter()
                .all(|&(pid, leader)| supervised(pid, leader))
    }

    pub fn clear(&mut self) {
        self.tail = None;
    }

    pub fn has_output(&self) -> bool {
        self.tail.as_ref().is_some_and(|s| !s.is_empty())
    }

    pub fn output(&self) -> String {
        let mut out = String::new();
        let text = String::from_utf8_lossy(self.tail.as_deref().unwrap_or_default());
        let mut input = text.chars();
        while let Some(c) = input.next() {
            match c {
                '\x1b' => match input.next() {
                    Some('[') => {
                        input.find(|ch| ('@'..='~').contains(ch));
                    }
                    Some(']' | 'P' | '^' | '_') => {
                        let mut escape = false;
                        for ch in input.by_ref() {
                            if ch == '\x07' || (escape && ch == '\\') {
                                break;
                            }
                            escape = ch == '\x1b';
                        }
                    }
                    _ => (),
                },
                '\n' | '\t' => out.push(c),
                '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => (),
                _ if !c.is_control() => out.push(c),
                _ => (),
            }
        }
        out
    }
}

// Never release a leader's PID until after the last group signal. In particular,
// a successful foreground exit does not prove that its descendants are gone.
fn exited(pid: i32) -> Result<Option<bool>, ()> {
    unsafe {
        let mut info = std::mem::zeroed();
        if libc::waitid(
            libc::P_PID,
            pid as _,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) != 0
        {
            return Err(());
        }
        Ok((info.si_pid() != 0).then(|| info.si_code == libc::CLD_EXITED && info.si_status() == 0))
    }
}

/// Runs one agent of Ask in this process's own group. The whole group ends when the agent leaves,
/// or when the service lets go of descriptor 3, even by crashing.
pub fn watch_agent(mut command: impl Iterator<Item = OsString>) {
    use std::os::fd::FromRawFd;
    unsafe {
        // The agent must not inherit the descriptor that ends it.
        if libc::getpgrp() != libc::getpid() || libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) != 0
        {
            return;
        }
        let mut socket = UnixStream::from_raw_fd(3);
        let Some(program) = command.next() else {
            return;
        };
        let Ok(mut agent) = std::process::Command::new(program).args(command).spawn() else {
            return;
        };
        thread::spawn(move || {
            let _ = agent.wait();
            libc::killpg(libc::getpid(), libc::SIGKILL);
        });
        while matches!(socket.read(&mut [0]), Err(e) if e.kind() == io::ErrorKind::Interrupted) {}
        libc::killpg(libc::getpid(), libc::SIGKILL);
    }
}

// How long the person's startup files may take before Ask goes on without their agents.
const ENVIRONMENT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 10 });

/// What the person's own terminal gives a program, read once from their login shell.
pub(crate) fn environment(root: &Path, stop: &AtomicBool) -> Result<BTreeMap<String, String>, ()> {
    let account = Account::resolve(root)?;
    // Startup files can print anything, but not this.
    let mark = Uuid::new_v4().simple().to_string();
    let line = format!(
        "/usr/bin/awk 'BEGIN {{ printf \"{mark}\"; for (k in ENVIRON) printf \"%s=%s{mark}\", k, ENVIRON[k] }}' </dev/null"
    );
    let group = Group::spawn(&account, 1, &line, root)?;
    let until = Instant::now() + ENVIRONMENT;
    let mut text = Vec::new();
    loop {
        // Asked before the last read, which then finds the last writes.
        let over = exited(group.pid)?.is_some();
        let mut buf = [0; LIMIT];
        while let Ok(n @ 1..) = (&group.output).read(&mut buf) {
            text.extend_from_slice(&buf[..n]);
            // No environment is that long, and it must fit one message to the service.
            if text.len() > 256 * 1024 {
                return Err(());
            }
        }
        if over {
            break;
        }
        if Instant::now() >= until || stop.load(Ordering::Acquire) {
            return Err(());
        }
        group.wait_for_output();
    }
    let text = String::from_utf8_lossy(&text);
    let mut values: Vec<_> = text.split(&mark).skip(1).collect();
    values.pop().ok_or(())?;
    Ok(values
        .into_iter()
        .filter_map(|value| value.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect())
}

// A separate leader owns no command or target. Its inherited socket is
// the only lifetime signal. If the owner disappears, even a silent tunnel
// that never writes to stdout must lose its listener.
pub fn watch_group() {
    use std::os::fd::FromRawFd;
    unsafe {
        if libc::getpgrp() != libc::getpid() {
            return;
        }
        let mut socket = UnixStream::from_raw_fd(0);
        if socket.peer_addr().is_err() {
            return;
        }
        libc::signal(libc::SIGTERM, libc::SIG_IGN);
        loop {
            match socket.read(&mut [0]) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                _ => break,
            }
        }
        // Never accept a process identifier or signal from the caller.
        libc::killpg(libc::getpid(), libc::SIGKILL);
    }
}

fn supervised(pid: i32, leader: i32) -> bool {
    exited(leader) == Ok(None) && exited(pid) == Ok(None) && unsafe { libc::getpgid(pid) == leader }
}

fn reap(pid: i32) {
    unsafe {
        while libc::waitpid(pid, std::ptr::null_mut(), 0) < 0
            && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
        {}
    }
}

struct CommandDirs {
    cwd: PathBuf,
    temp: PathBuf,
}

impl CommandDirs {
    fn temp(id: &str) -> PathBuf {
        PathBuf::from(format!("/private/tmp/gkc-{id}"))
    }

    fn create(root: &Path, id: u64) -> io::Result<Self> {
        // Shells may load configuration from ancestors of the working directory.
        // Keep it out of shared temp space and use its name for crash recovery.
        let id = format!("{id:016x}");
        let cwd = root.join(format!("command-{id}"));
        let temp = Self::temp(&id);
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700).create(&cwd)?;
        if let Err(e) = builder.create(&temp) {
            let _ = fs::remove_dir(&cwd);
            return Err(e);
        }
        let dirs = Self { cwd, temp };
        check_dir(&dirs.cwd)?;
        check_dir(&dirs.temp)?;
        Ok(dirs)
    }

    fn remove_unmounted(&self, mounts: &[libc::statfs]) {
        // A mount can name the same private directory through a different parent.
        let names = [self.temp.file_name(), self.cwd.file_name()];
        if mounts.is_empty() {
            return;
        }
        for mount in mounts {
            let bytes = mount.f_mntonname.map(|c| (c as u8).to_ascii_lowercase());
            let Ok(name) = CStr::from_bytes_until_nul(&bytes) else {
                return;
            };
            let path = Path::new(OsStr::from_bytes(name.to_bytes()));
            if !path.is_absolute() || path.iter().any(|part| names.contains(&Some(part))) {
                return;
            }
        }
        // A tool can change the mode. The sticky parent prevents another user
        // from replacing a directory we own between this check and removal.
        match self.temp.symlink_metadata() {
            Ok(meta) if meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } => {
                if fs::remove_dir_all(&self.temp).is_err() {
                    return;
                }
            }
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(_) => return,
        }
        let _ = fs::remove_dir_all(&self.cwd);
    }
}

impl Drop for CommandDirs {
    fn drop(&mut self) {
        // remove_dir_all may cross mounts. Leave a spare slot to detect a growing table.
        let count = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
        if count <= 0 {
            return;
        }
        let capacity = count as usize + 1;
        let Ok(bytes) = i32::try_from(capacity * size_of::<libc::statfs>()) else {
            return;
        };
        let mut mounts = vec![unsafe { std::mem::zeroed() }; capacity];
        let read = unsafe { libc::getfsstat(mounts.as_mut_ptr(), bytes, libc::MNT_NOWAIT) };
        if read > 0 && read <= count {
            self.remove_unmounted(&mounts[..read as usize]);
        }
    }
}

// The installation lock excludes a live host. Never search shared temp space.
pub(crate) fn clean_commands(root: &Path) {
    let Ok(entries) = root.read_dir() else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(id) = name.to_str().and_then(|s| s.strip_prefix("command-"))
            && id.len() == 16
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            && entry.file_type().is_ok_and(|t| t.is_dir())
        {
            drop(CommandDirs {
                cwd: entry.path(),
                temp: CommandDirs::temp(id),
            });
        }
    }
}

struct Group {
    number: usize,
    pid: i32,
    leader: i32,
    _lifetime: UnixStream,
    output: UnixStream,
    _dirs: CommandDirs,
    stopping: Option<Instant>,
}

impl Group {
    fn spawn(account: &Account, number: usize, line: &str, root: &Path) -> Result<Self, ()> {
        unsafe extern "C" {
            fn spawn_setup(
                dir: *const libc::c_char,
                argv: *const *const libc::c_char,
                env: *const *const libc::c_char,
                group: i32,
                input: i32,
                out: i32,
                err: i32,
            ) -> i32;
        }
        let dirs = CommandDirs::create(root, Uuid::new_v4().as_u64_pair().1).map_err(|_| ())?;
        let shell = account.shell.to_str().ok_or(())?;
        let home = account.home.to_str().ok_or(())?;
        let args = std::iter::once(shell)
            .chain(account.args()?.iter().copied())
            .chain([line])
            .map(CString::new)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        let env = [
            format!("HOME={home}"),
            format!("USER={}", account.user),
            format!("LOGNAME={}", account.user),
            format!("SHELL={shell}"),
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin".into(),
            "LANG=en_US.UTF-8".into(),
            format!("TMPDIR={}", dirs.temp.display()),
        ]
        .into_iter()
        .map(CString::new)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| ())?;
        let pointers = |strings: &[CString]| {
            strings
                .iter()
                .map(|s| s.as_ptr())
                .chain([std::ptr::null()])
                .collect::<Vec<_>>()
        };
        let cwd = CString::new(dirs.cwd.as_os_str().as_encoded_bytes()).map_err(|_| ())?;
        let executable = std::env::current_exe().map_err(|_| ())?;
        let binary = CString::new(executable.as_os_str().as_encoded_bytes()).map_err(|_| ())?;
        #[cfg(not(test))]
        let guard_args = [binary.as_ptr(), c"--watch-group".as_ptr(), std::ptr::null()];
        #[cfg(test)]
        let guard_args = [
            binary.as_ptr(),
            c"--ignored".as_ptr(),
            c"--exact".as_ptr(),
            c"opening::tests::watch".as_ptr(),
            std::ptr::null(),
        ];
        let (lifetime, guard) = UnixStream::pair().map_err(|_| ())?;
        // A single queue preserves write order across stdout and stderr.
        let (output, writer) = UnixStream::pair().map_err(|_| ())?;
        output.set_nonblocking(true).map_err(|_| ())?;
        if guard.as_raw_fd() <= 2 || writer.as_raw_fd() <= 2 {
            return Err(());
        }
        let leader = unsafe {
            spawn_setup(
                cwd.as_ptr(),
                guard_args.as_ptr(),
                [std::ptr::null()].as_ptr(),
                0,
                guard.as_raw_fd(),
                -1,
                -1,
            )
        };
        if leader <= 1 {
            return Err(());
        }
        let pid = unsafe {
            spawn_setup(
                cwd.as_ptr(),
                pointers(&args).as_ptr(),
                pointers(&env).as_ptr(),
                leader,
                -1,
                writer.as_raw_fd(),
                writer.as_raw_fd(),
            )
        };
        if pid <= 1 {
            unsafe {
                libc::killpg(leader, libc::SIGKILL);
            }
            reap(leader);
            return Err(());
        }
        Ok(Self {
            number,
            pid,
            leader,
            _lifetime: lifetime,
            output,
            _dirs: dirs,
            stopping: None,
        })
    }

    // An exec'd program can become a session leader or leave the group.
    // Both child IDs remain reserved until after the final signal. Never
    // target an unrelated group the row might have joined.
    fn signal(&self, signal: i32) {
        unsafe {
            libc::killpg(self.leader, signal);
            libc::killpg(self.pid, signal);
            if signal == libc::SIGKILL || libc::getpgid(self.pid) != self.leader {
                libc::kill(self.pid, signal);
            }
        }
    }

    fn stop(&mut self) -> Instant {
        if let Some(until) = self.stopping {
            return until;
        }
        self.signal(libc::SIGTERM);
        let until = Instant::now() + Duration::from_secs(2);
        self.stopping = Some(until);
        until
    }

    fn wait_for_output(&self) {
        // A full socket stalls the command. Wake on writes, even between liveness checks.
        let mut fd = libc::pollfd {
            fd: self.output.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut fd, 1, TICK.as_millis() as i32) };
        if fd.revents & libc::POLLHUP != 0 {
            // A command may close both descriptors long before it exits.
            thread::sleep(TICK);
        }
    }

    fn drain(&mut self, state: &Mutex<Progress>) {
        // Drain everything already queued, including the final writes after exit.
        // A descendant can keep writing, so never wait for EOF.
        let mut queued = 0i32;
        while unsafe { libc::ioctl(self.output.as_raw_fd(), libc::FIONREAD, &mut queued) } < 0 {
            if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                return;
            }
        }
        let mut buf = [0; LIMIT];
        while queued > 0 {
            let n = match self.output.read(&mut buf[..LIMIT.min(queued as usize)]) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            queued -= n as i32;
            let Ok(mut progress) = state.lock() else {
                return;
            };
            if let Some(tail) = &mut progress.tail {
                tail.drain(..(tail.len() + n).saturating_sub(LIMIT));
                tail.extend_from_slice(&buf[..n]);
            }
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        let until = self.stop();
        while Instant::now() < until && exited(self.pid) == Ok(None) {
            thread::sleep(TICK);
        }
        self.signal(libc::SIGKILL);
        reap(self.pid);
        reap(self.leader);
    }
}

pub(crate) struct Attempt {
    pub id: Uuid,
    pub total: usize,
    probes: Arc<Probes>,
    pub state: Arc<Mutex<Progress>>,
    // What a refused server showed to a test in the form.
    pub certificate: Arc<Mutex<Option<Box<Presented>>>>,
    pub change_user: Arc<Mutex<Option<String>>>,
    worker: Option<JoinHandle<()>>,
}

impl Attempt {
    /// `check` belongs to a test in the form, which ends with its answer. An opening has none, so
    /// nothing an agent asks for can read a certificate.
    pub fn launch(root: PathBuf, setup: Setup, conn: Connection, check: Option<Check>) -> Self {
        let probes = Arc::new(Probes::default());
        let driver = probes.clone();
        let mut attempt = Self::ask(root, setup, conn, check, move |route, check| match check {
            Some(check) => driver.check(route, check),
            None => driver.test(route).map(|()| None).map_err(Refusal::from),
        });
        attempt.probes = probes;
        attempt
    }

    pub(crate) fn ask(
        root: PathBuf,
        setup: Setup,
        conn: Connection,
        check: Option<Check>,
        answer: impl FnOnce(Connection, Option<Check>) -> Result<Option<String>, Refusal>
        + Send
        + 'static,
    ) -> Self {
        let certificate = Arc::new(Mutex::new(None));
        let shown = certificate.clone();
        let change_user = Arc::new(Mutex::new(None));
        let user = change_user.clone();
        let mut attempt = Self::spawn(root, setup, conn, check.is_some(), move |route| {
            answer(route, check)
                .map(|name| {
                    *user.lock().unwrap_or_else(PoisonError::into_inner) = name;
                })
                .map_err(|refusal| {
                    *shown.lock().unwrap_or_else(PoisonError::into_inner) = refusal.certificate;
                    refusal.cause
                })
        });
        attempt.certificate = certificate;
        attempt.change_user = change_user;
        attempt
    }

    #[cfg(test)]
    pub fn start(
        root: PathBuf,
        setup: Setup,
        conn: Connection,
        probe: impl FnOnce(Connection) -> Result<(), Cause> + Send + 'static,
    ) -> Self {
        Self::spawn(root, setup, conn, false, probe)
    }

    fn spawn(
        root: PathBuf,
        setup: Setup,
        conn: Connection,
        disposable: bool,
        probe: impl FnOnce(Connection) -> Result<(), Cause> + Send + 'static,
    ) -> Self {
        let state = Arc::new(Mutex::new(Progress {
            stage: Stage::Running(1),
            tail: Some(Vec::new()),
            pids: Vec::new(),
            address: None,
        }));
        let total = setup.steps.len();
        let mut run = Run {
            state: state.clone(),
            retained: vec![],
            disposable,
        };
        let worker = thread::spawn(move || {
            let result = run.open(&root, setup, conn, probe);
            if let Err(failure) = result {
                let mut progress = run.state.lock().unwrap_or_else(PoisonError::into_inner);
                if progress.stage != Stage::Cancelled {
                    progress.stage = Stage::Failed(failure);
                }
            }
            // All retained groups get the same grace period. Keep each
            // leader reserved until the last signal to its process group.
            for group in run.retained.iter_mut().rev() {
                group.stop();
            }
            while run.retained.pop().is_some() {}
        });
        Self {
            id: Uuid::new_v4(),
            total,
            probes: Arc::default(),
            certificate: Arc::default(),
            change_user: Arc::default(),
            state,
            worker: Some(worker),
        }
    }

    pub fn clear_output(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    pub fn cancel(&self) {
        let mut progress = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        progress.stage = Stage::Cancelled;
        progress.clear();
        drop(progress);
        self.probes.interrupt();
    }

    pub fn finished(&self) -> bool {
        self.worker.as_ref().is_none_or(JoinHandle::is_finished)
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.cancel();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct Run {
    state: Arc<Mutex<Progress>>,
    retained: Vec<Group>,
    disposable: bool,
}

impl Run {
    fn poll(&mut self) -> Result<(), Failure> {
        if self.state.lock().map_err(|_| Failure::Connection)?.stage == Stage::Cancelled {
            return Err(Failure::Connection);
        }
        for group in &mut self.retained {
            group.drain(&self.state);
            if !supervised(group.pid, group.leader) {
                group.drain(&self.state);
                return Err(Failure::Command(group.number));
            }
        }
        Ok(())
    }

    fn stage(&mut self, stage: Stage) -> Result<(), Failure> {
        self.poll()?;
        let mut state = self.state.lock().map_err(|_| Failure::Connection)?;
        if state.stage == Stage::Cancelled {
            return Err(Failure::Connection);
        }
        state.stage = stage;
        Ok(())
    }

    fn open(
        &mut self,
        root: &Path,
        setup: Setup,
        mut conn: Connection,
        probe: impl FnOnce(Connection) -> Result<(), Cause> + Send + 'static,
    ) -> Result<(), Failure> {
        if !setup.valid() || !conn.fields.valid() {
            return Err(Failure::Connection);
        }
        let f = &conn.fields;
        // A retry resolves the host again. Only the original host can justify offering it.
        let local_host = f.local();
        let account = Account::resolve(root).map_err(|_| Failure::Command(1))?;
        account.args().map_err(|_| Failure::Unsupported)?;
        // A sign-in can make a previously unresolvable private name reachable.
        let retained = setup.steps.iter().any(|s| s.keep);
        let mut local = vec![];
        if retained {
            local = self.resolve(&f.host, f.port, Instant::now() + Duration::from_secs(2))?;
            local.retain(|a| a.ip().is_loopback());
            for &addr in &local {
                vacant(addr)?;
            }
        }
        for (i, step) in setup.steps.into_iter().enumerate() {
            let number = i + 1;
            let failure = Failure::Command(number);
            self.stage(Stage::Running(number))?;
            #[cfg(feature = "proof")]
            if number == 2 {
                while std::fs::read_to_string(account.home.join("mode"))
                    .as_deref()
                    .ok()
                    == Some("slow")
                {
                    self.poll()?;
                    thread::sleep(TICK);
                }
            }
            if step.keep && self.retained.is_empty() {
                for &addr in &local {
                    vacant(addr)?;
                }
            }
            self.poll()?;
            let mut group = {
                let state = self.state.lock().map_err(|_| Failure::Connection)?;
                if state.stage == Stage::Cancelled {
                    return Err(failure);
                }
                Group::spawn(&account, number, &step.line, root).map_err(|_| failure)?
            };
            if step.keep {
                self.retained.push(group);
                continue;
            }
            let until = Instant::now() + FINISH;
            loop {
                self.poll()?;
                group.drain(&self.state);
                if Instant::now() >= until {
                    return Err(failure);
                }
                if exited(group.leader) != Ok(None) {
                    return Err(failure);
                }
                if let Some(ok) = exited(group.pid).map_err(|_| failure)? {
                    group.drain(&self.state);
                    if !ok {
                        return Err(failure);
                    }
                    break;
                }
                group.wait_for_output();
            }
        }
        self.stage(Stage::Waiting)?;
        let until = Instant::now() + ADDRESS;
        let candidates = if local.is_empty() {
            let mut addrs = self.resolve(&f.host, f.port, until)?;
            // Never adopt a loopback listener that was not checked before launch.
            addrs.retain(|a| !retained || !a.ip().is_loopback());
            addrs
        } else {
            local
        };
        if candidates.is_empty() {
            return Err(Failure::Timeout);
        }
        let addr = 'wait: loop {
            for &addr in &candidates {
                self.poll()?;
                if Instant::now() >= until {
                    return Err(Failure::Timeout);
                }
                if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
                    break 'wait addr;
                }
            }
            thread::sleep(Duration::from_millis(100));
        };
        pin(&mut conn, addr);
        self.stage(Stage::Checking)?;
        let worker = thread::spawn(move || probe(conn));
        while !worker.is_finished() {
            if let Err(e) = self.poll() {
                let _ = worker.join();
                return Err(e);
            }
            thread::sleep(TICK);
        }
        worker
            .join()
            .map_err(|_| Failure::Connection)?
            .map_err(|cause| Failure::Probe(cause, local_host))?;
        self.poll()?;
        {
            let mut state = self.state.lock().map_err(|_| Failure::Connection)?;
            if state.stage == Stage::Cancelled {
                return Err(Failure::Connection);
            }
            if !self.disposable {
                state.pids = self.retained.iter().map(|g| (g.pid, g.leader)).collect();
            }
            state.address = Some(addr);
            state.clear();
            state.stage = Stage::Ready;
        }
        if self.disposable {
            return Ok(());
        }
        loop {
            self.poll()?;
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn resolve(
        &mut self,
        host: &str,
        port: u16,
        until: Instant,
    ) -> Result<Vec<SocketAddr>, Failure> {
        if let Ok(ip) = host.parse() {
            return Ok(vec![SocketAddr::new(ip, port)]);
        }
        let host = host.to_owned();
        let worker = thread::spawn(move || {
            (host.as_str(), port)
                .to_socket_addrs()
                .map(|addrs| addrs.collect())
        });
        while !worker.is_finished() {
            self.poll()?;
            if Instant::now() >= until {
                return Ok(vec![]);
            }
            thread::sleep(TICK);
        }
        Ok(worker.join().ok().and_then(Result::ok).unwrap_or_default())
    }
}

fn pin(conn: &mut Connection, addr: SocketAddr) {
    conn.pinned = true;
    let f = &mut conn.fields;
    if f.tls == Tls::VerifyFull {
        f.server_name = f.verified_name().to_owned();
    }
    f.host = addr.ip().to_string();
}

fn vacant(addr: SocketAddr) -> Result<(), Failure> {
    if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
        return Err(Failure::Taken);
    }
    match TcpListener::bind(addr) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => Err(Failure::Taken),
        Err(_) => Err(Failure::Connection),
    }
}
