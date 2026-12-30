use super::*;
use std::ffi::{CString, OsStr};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use std::time::{Duration, Instant};

use bell::Bell;

// Sent between two replies when something changed that the host did not ask for.
const NOTICE: &[u8] = b"{\"changed\":true}\n";
// The same for a conversation of Ask, which the window alone reads.
const ASKED: &[u8] = b"{\"changed\":\"ask\"}\n";

pub(crate) struct Child {
    pub(crate) pid: i32,
    status: Option<ExitStatus>,
}

impl Child {
    pub(crate) fn spawn(
        root: &Path,
        args: &[&OsStr],
        input: Option<&UnixStream>,
        control: &UnixStream,
    ) -> Result<Self, ()> {
        unsafe extern "C" {
            fn spawn_service(
                dir: *const libc::c_char,
                argv: *const *const libc::c_char,
                env: *const *const libc::c_char,
                input: i32,
                control: i32,
            ) -> i32;
        }
        if args.is_empty() || input.is_some_and(|i| i.as_raw_fd() <= 2) || control.as_raw_fd() <= 2
        {
            return Err(());
        }
        let dir = CString::new(root.as_os_str().as_encoded_bytes()).map_err(|_| ())?;
        let home = CString::new([b"HOME=", dir.as_bytes()].concat()).map_err(|_| ())?;
        let args = args
            .iter()
            .map(|arg| CString::new(arg.as_encoded_bytes()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        let mut argv: Vec<_> = args.iter().map(|arg| arg.as_ptr()).collect();
        argv.push(std::ptr::null());
        // A pre_exec hook forces fork, keeping unrelated listeners alive until exec.
        let pid = unsafe {
            spawn_service(
                dir.as_ptr(),
                argv.as_ptr(),
                [home.as_ptr(), std::ptr::null()].as_ptr(),
                input.map_or(-1, AsRawFd::as_raw_fd),
                control.as_raw_fd(),
            )
        };
        (pid > 1).then_some(Self { pid, status: None }).ok_or(())
    }

    fn wait(&mut self, flags: i32) -> Result<Option<ExitStatus>, ()> {
        // stop can run again on drop. Never wait on or signal a recycled PID.
        while self.status.is_none() {
            let mut status = 0;
            match unsafe { libc::waitpid(self.pid, &mut status, flags) } {
                0 => break,
                -1 => {
                    let error = std::io::Error::last_os_error();
                    if error.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    #[cfg(test)]
                    eprintln!("waitpid({}) failed with {error}", self.pid);
                    return Err(());
                }
                _ => self.status = Some(ExitStatus::from_raw(status)),
            }
        }
        Ok(self.status)
    }

    fn kill(&mut self) -> Result<ExitStatus, ()> {
        if self.wait(libc::WNOHANG)?.is_none() {
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
        self.wait(0)?.ok_or(())
    }

    // The caller has closed the channel. A process that does not leave is killed.
    pub(crate) fn finish(&mut self) -> Option<i32> {
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until {
            if let Some(status) = self.wait(libc::WNOHANG).ok()? {
                return status.code();
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.kill().ok()?.code()
    }
}

#[test]
fn service_inherits_only_its_two_channels() {
    use std::os::fd::{FromRawFd, OwnedFd};
    let (other, side) = UnixStream::pair().unwrap();
    let (_native, local) = UnixStream::pair().unwrap();
    // F_DUPFD leaves CLOEXEC clear, as during a concurrent socket creation.
    let fd = unsafe { libc::fcntl(other.as_raw_fd(), libc::F_DUPFD, 64) };
    assert!(fd >= 64);
    let _inheritable = unsafe { OwnedFd::from_raw_fd(fd) };
    let check = |flag: &str, path: &str| {
        let args = ["/bin/test", flag, path].map(OsStr::new);
        Child::spawn(Path::new("/"), &args, Some(&local), &side)
            .unwrap()
            .wait(0)
            .unwrap()
            .unwrap()
            .code()
    };
    assert_eq!(check("-S", "/dev/fd/0"), Some(0));
    assert_eq!(check("-S", "/dev/fd/3"), Some(0));
    assert_eq!(check("-e", &format!("/dev/fd/{fd}")), Some(1));
}

pub(super) struct Process {
    child: Child,
    control: BufReader<UnixStream>,
    owner: Owner,
    #[cfg(test)]
    pub(super) calls: Vec<String>,
    lease: Option<Uuid>,
    pub key: [u8; 32],
    bell: Arc<Bell>,
    noticed: bool,
    pub(super) asked: bool,
    renewed: Instant,
    deadline: u64,
}

impl Drop for Process {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Process {
    #[cfg(feature = "proof")]
    pub(super) fn lose_child(&mut self) -> Result<(), ()> {
        self.child.kill().map(|_| ())
    }

    fn stop(&mut self) -> Option<i32> {
        let _ = self.control.get_ref().shutdown(std::net::Shutdown::Both);
        self.child.finish()
    }
}

impl Process {
    #[cfg(test)]
    pub(super) fn pid(&self) -> i32 {
        self.child.pid
    }

    // The next renewal finds a host whose lease ended while the Mac slept. Keep what this
    // returns: the child's own channel, and the other end of the one that answers for it.
    #[cfg(test)]
    pub(super) fn lapse(&mut self) -> (BufReader<UnixStream>, UnixStream) {
        let (control, mut peer) = UnixStream::pair().unwrap();
        let deadline = crate::executor::now() + 30_000;
        for reply in [
            Value::Null,
            json!({"owner":self.owner,"ownerLease":Uuid::new_v4(),"deadline":deadline}),
            json!({"deadline":deadline,"deadlines":[],"reviews":[]}),
        ] {
            writeln!(peer, "{reply}").unwrap();
        }
        let live = std::mem::replace(&mut self.control, BufReader::new(control));
        (live, peer)
    }

    pub(super) fn authority(&self) -> Option<(Uuid, u64)> {
        Some((self.lease?, self.deadline))
    }

    // Everything one child needs, once, from the only two places that start one.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        entry: &Path,
        root: &Path,
        sockets: &Path,
        owner: Owner,
        profiles: &mut Profiles,
        busy: &mut bool,
        kev: Arc<Installation>,
        bell: Arc<Bell>,
    ) -> Result<Self, ()> {
        let (control, side) = UnixStream::pair().map_err(|_| ())?;
        // A separate inherited socket lets the model answer without blocking lease renewal.
        let (native, local) = UnixStream::pair().map_err(|_| ())?;
        control
            .set_read_timeout(Some(Duration::from_secs(5)))
            .map_err(|_| ())?;
        control
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|_| ())?;
        let child = Child::spawn(root, &[entry.as_os_str()], Some(&local), &side)?;
        drop(local);
        drop(side);
        std::thread::spawn(move || {
            let _ = kev.serve(BufReader::new(&native), &native);
        });
        let mut service = Self {
            child,
            control: BufReader::new(control),
            owner,
            #[cfg(test)]
            calls: Vec::new(),
            lease: None,
            key: [0; 32],
            bell,
            noticed: false,
            asked: false,
            renewed: Instant::now(),
            deadline: 0,
        };
        let Ok(ready) = service
            .exchange(json!({"launch":owner,"stateDir":root,"socketDir":sockets,
            "seed":profiles.registry().seed,"askKey":profiles.registry().ask_key,"version":env!("CARGO_PKG_VERSION")}))
        else {
            let status = service.stop();
            *busy = status == Some(75);
            // Every launch fails the same way until someone moves the file, and the child's
            // stderr is discarded.
            if status == Some(65) {
                eprintln!("service start failed: app.sqlite comes from another app version");
            }
            #[cfg(test)]
            if let Some(status) = service.child.status {
                eprintln!(
                    "service pid={} exited before readiness with {status}",
                    service.child.pid
                );
            }
            return Err(());
        };
        if ready["protocol"] != 1
            || ready["pid"] != service.child.pid
            || ready["launch"] != json!(owner)
        {
            return Err(());
        }
        service.key = serde_json::from_value(ready["publicKey"].clone()).map_err(|_| ())?;
        if profiles
            .registry()
            .public
            .is_some_and(|key| key != service.key)
        {
            return Err(());
        }
        if ready["parser"] == false {
            eprintln!("SQL grammar unavailable. Every statement needs manual confirmation.");
        }
        // A broken stream can lose the acknowledgment of a committed switch.
        // Recover the directory before attach can reconcile against the wrong database.
        profiles.finish_switch(&ready["lastActivation"]);
        service.attach(profiles)?;
        #[cfg(feature = "proof")]
        println!(
            "service pid={} protocol=1 sockets={}",
            service.child.pid,
            sockets.display()
        );
        Ok(service)
    }

    fn exchange(&mut self, value: Value) -> Result<Value, ()> {
        let archive = value["input"]["command"] == "archive";
        let large = value["input"]["command"] == "collected"
            || (value["input"]["command"] == "ask"
                && value["input"]["input"]["action"] == "shareResult");
        let decision = value["input"]["action"]["kind"] == "resolve"
            || value["input"]["action"]["observation"].is_object();
        if self.child.wait(libc::WNOHANG)?.is_some() {
            return Err(());
        }
        let mut data = serde_json::to_vec(&value).map_err(|_| ())?;
        if data.len()
            > if decision {
                21 * 1024 * 1024
            } else if large {
                9 * 1024 * 1024
            } else {
                1024 * 1024
            }
        {
            return Err(());
        }
        data.push(b'\n');
        self.control.get_mut().write_all(&data).map_err(|_| ())?;
        let limit = if archive {
            12 * 1024 * 1024 + 3
        } else {
            1024 * 1024 + 1
        };
        let mut reply = self.line(limit)?;
        // The service sends one of each at most until its next command, so a stalled reply still
        // times out.
        while self.notice(&reply) {
            reply = self.line(limit)?;
        }
        // The supervisor sleeps on the socket and sees nothing of what this thread read from it.
        if self.noticed || self.asked || !self.control.buffer().is_empty() {
            self.bell.ring();
        }
        serde_json::from_slice(&reply).map_err(|_| ())
    }

    fn line(&mut self, limit: u64) -> Result<Vec<u8>, ()> {
        let mut line = Vec::new();
        (&mut self.control)
            .take(limit)
            .read_until(b'\n', &mut line)
            .map_err(|_| ())?;
        (line.last() == Some(&b'\n')).then_some(line).ok_or(())
    }

    fn notice(&mut self, line: &[u8]) -> bool {
        self.noticed |= line == NOTICE;
        self.asked |= line == ASKED;
        line == NOTICE || line == ASKED
    }

    /// Whether the service said that something changed since the last call. Nothing else may
    /// come unasked, except the notice of a conversation, kept in `asked`.
    pub(super) fn noticed(&mut self) -> Result<bool, ()> {
        let fd = self.control.get_ref().as_raw_fd();
        while !self.control.buffer().is_empty() || bell::poll(std::iter::once(fd), Duration::ZERO) {
            let line = self.line(ASKED.len() as u64)?;
            if !self.notice(&line) {
                return Err(());
            }
        }
        Ok(std::mem::take(&mut self.noticed))
    }

    // A copy to sleep on, never to read from. The child still sees its channel end while a copy
    // is open, since stopping it shuts the stream down.
    pub(super) fn source(&self) -> io::Result<OwnedFd> {
        self.control.get_ref().as_fd().try_clone_to_owned()
    }

    pub fn call(&mut self, input: Value) -> Result<Value, ()> {
        #[cfg(test)]
        if let Some(name) = input["action"]["kind"]
            .as_str()
            .or(input["command"].as_str())
        {
            self.calls.push(name.into());
        }
        let mut packet = json!({"owner":self.owner,"input":input});
        if let Some(lease) = self.lease {
            packet["ownerLease"] = json!(lease);
        }
        let reply = self.exchange(packet);
        if reply.is_err() {
            // Replies are ordered, not numbered. Never attribute a late reply to a later call.
            let _ = self.control.get_ref().shutdown(std::net::Shutdown::Both);
        }
        reply
    }

    pub(super) fn attach(&mut self, profiles: &Profiles) -> Result<(), ()> {
        let mut agents = json!({});
        for access in profiles.registry().registrations.values() {
            agents[access.id.to_string()] =
                json!({"harness":access.client,"project":access.name()});
        }
        let reply = self.call(json!({
            "command":"attach","profiles":profiles.targets(),"agents":agents
        }))?;
        if reply["owner"] != json!(self.owner) {
            return Err(());
        }
        self.lease = Some(serde_json::from_value(reply["ownerLease"].clone()).map_err(|_| ())?);
        self.renew(&reply)
    }

    pub(super) fn renew(&mut self, reply: &Value) -> Result<(), ()> {
        self.deadline = reply["deadline"].as_u64().ok_or(())?;
        if self.deadline <= crate::executor::now() {
            return Err(());
        }
        self.renewed = Instant::now();
        Ok(())
    }

    /// Whether the host must renew its lease before it does anything else.
    pub(super) fn due(&mut self) -> Result<bool, ()> {
        if self.child.wait(libc::WNOHANG)?.is_some() {
            return Err(());
        }
        // The monotonic clock can stop during sleep. The owner lease also expires on wall time.
        Ok(self.renewed.elapsed() >= Duration::from_secs(8)
            || crate::executor::now().saturating_add(1000) >= self.deadline)
    }
}

#[cfg(test)]
pub(super) fn check_interruptions(host: &mut Host) {
    let process = host.service.as_mut().unwrap();
    let pid = process.child.pid;
    process.deadline = 0;
    host.grants().unwrap();
    let process = host.service.as_mut().unwrap();
    assert_eq!(process.child.pid, pid);
    assert!(process.deadline > crate::executor::now());
    let (control, mut peer) = UnixStream::pair().unwrap();
    control
        .set_read_timeout(Some(Duration::from_millis(25)))
        .unwrap();
    let _live = std::mem::replace(&mut process.control, BufReader::new(control));
    peer.write_all(b"{").unwrap();
    assert!(process.call(json!({"command":"list"})).is_err());
    let _ = peer.write_all(b"}\n{}\n");
    assert!(process.call(json!({"command":"roster"})).is_err());
    peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    let mut sent = String::new();
    peer.read_to_string(&mut sent).unwrap();
    assert_eq!(sent.lines().count(), 1);
    assert!(sent.contains("\"list\""));
    let (control, mut peer) = UnixStream::pair().unwrap();
    process.control = BufReader::new(control);
    process.bell.clear();
    // A notice before a reply and one right behind it: each answer goes to its own call, and
    // the supervisor learns of what this thread took from the socket.
    peer.write_all(&[NOTICE, b"{\"first\":1}\n", NOTICE].concat())
        .unwrap();
    assert_eq!(
        process.call(json!({"command":"list"})),
        Ok(json!({"first":1}))
    );
    assert!(process.bell.clear());
    peer.write_all(b"{\"second\":2}\n").unwrap();
    assert_eq!(
        process.call(json!({"command":"list"})),
        Ok(json!({"second":2}))
    );
    assert_eq!(process.noticed(), Ok(true));
    assert_eq!(process.noticed(), Ok(false));
    // Nothing else may come unasked, and a cut line is no line.
    peer.write_all(b"{\"third\":3}\n").unwrap();
    assert!(process.noticed().is_err());
    peer.write_all(b"{\"chan").unwrap();
    drop(peer);
    assert!(process.noticed().is_err());
}
