use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const OPERATIONS: [&str; 23] = [
    "attach",
    "heartbeat",
    "model",
    "permissions",
    "autoMode",
    "attention",
    "drain",
    "setProfiles",
    "grants",
    "decide",
    "claim",
    "opening",
    "collect",
    "collected",
    "maintain",
    "review",
    "archive",
    "history",
    "register",
    "list",
    "roster",
    "renew",
    "revoke",
];

pub(super) struct Process {
    child: Child,
    pub laya: Arc<crate::laya::Installation>,
    control: BufReader<UnixStream>,
    owner: Owner,
    lease: Option<Uuid>,
    pub key: [u8; 32],
    heartbeat: Instant,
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
        self.child.kill().map_err(|_| ())?;
        self.child.wait().map_err(|_| ())?;
        Ok(())
    }

    fn stop(&mut self) -> Option<i32> {
        let _ = self.control.get_ref().shutdown(std::net::Shutdown::Both);
        let until = Instant::now() + Duration::from_secs(2);
        while self.child.try_wait().ok() == Some(None) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        if self.child.try_wait().ok() == Some(None) {
            let _ = self.child.kill();
        }
        self.child.wait().ok()?.code()
    }
}

impl Process {
    pub(super) fn authority(&self) -> Option<(Uuid, u64)> {
        Some((self.lease?, self.deadline))
    }

    pub fn spawn(
        entry: &Path,
        root: &Path,
        sockets: &Path,
        owner: Owner,
        profiles: &Profiles,
        busy: &mut bool,
    ) -> Result<Self, ()> {
        let (control, side) = UnixStream::pair().map_err(|_| ())?;
        // A separate inherited socket lets Core ML run without blocking lease renewal.
        let (native, local) = UnixStream::pair().map_err(|_| ())?;
        control
            .set_read_timeout(Some(Duration::from_secs(5)))
            .map_err(|_| ())?;
        control
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(|_| ())?;
        let mut cmd = Command::new(env!("APP_NODE"));
        cmd.arg(entry)
            .current_dir(root)
            .env_clear()
            .env("HOME", root)
            .stdin(Stdio::from(std::os::fd::OwnedFd::from(local)))
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let fd = side.as_raw_fd();
        // The inherited end is CLOEXEC even if already fd 3.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(fd, 3) < 0 || libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|_| ())?;
        drop(side);
        let directory = root.to_owned();
        let laya = Arc::new(crate::laya::Installation::default());
        let worker = laya.clone();
        std::thread::spawn(move || {
            let _ = worker.serve(&directory, BufReader::new(&native), &native);
        });
        let mut service = Self {
            child,
            laya,
            control: BufReader::new(control),
            owner,
            lease: None,
            key: [0; 32],
            heartbeat: Instant::now(),
            deadline: 0,
        };
        let Ok(ready) = service
            .exchange(json!({"launch":owner,"stateDir":root,"socketDir":sockets,
            "seed":profiles.registry().seed,"version":env!("CARGO_PKG_VERSION")}))
        else {
            *busy = service.stop() == Some(75);
            return Err(());
        };
        if ready["protocol"] != 1
            || ready["pid"] != service.child.id()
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
        service.attach(profiles)?;
        #[cfg(feature = "proof")]
        println!(
            "service pid={} protocol=1 sockets={}",
            service.child.id(),
            sockets.display()
        );
        Ok(service)
    }

    fn exchange(&mut self, value: Value) -> Result<Value, ()> {
        let archive = value["input"]["command"] == "archive";
        let structure = value["input"]["command"] == "collected";
        let decision = value["input"]["action"]["kind"] == "resolve"
            || value["input"]["action"]["observation"].is_object();
        if self.child.try_wait().map_err(|_| ())?.is_some() {
            return Err(());
        }
        let mut data = serde_json::to_vec(&value).map_err(|_| ())?;
        if data.len()
            > if decision {
                21 * 1024 * 1024
            } else if structure {
                9 * 1024 * 1024
            } else {
                1024 * 1024
            }
        {
            return Err(());
        }
        data.push(b'\n');
        self.control.get_mut().write_all(&data).map_err(|_| ())?;
        data.clear();
        (&mut self.control)
            .take(if archive {
                12 * 1024 * 1024 + 3
            } else {
                1024 * 1024 + 1
            })
            .read_until(b'\n', &mut data)
            .map_err(|_| ())?;
        if data.last() != Some(&b'\n') {
            return Err(());
        }
        serde_json::from_slice(&data).map_err(|_| ())
    }

    pub fn call(&mut self, input: Value) -> Result<Value, ()> {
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

    fn attach(&mut self, profiles: &Profiles) -> Result<(), ()> {
        let mut agents = json!({});
        for access in profiles.registry().registrations.values() {
            agents[access.id.to_string()] =
                json!({"harness":access.client,"project":access.name()});
        }
        let reply = self.call(json!({
            "command":"attach","profiles":profiles.targets(),"operations":OPERATIONS,"agents":agents
        }))?;
        if reply["owner"] != json!(self.owner) || reply["operations"] != json!(OPERATIONS) {
            return Err(());
        }
        self.lease = Some(serde_json::from_value(reply["ownerLease"].clone()).map_err(|_| ())?);
        self.renew(reply)
    }

    fn renew(&mut self, reply: Value) -> Result<(), ()> {
        self.deadline = reply["deadline"].as_u64().ok_or(())?;
        if self.deadline <= crate::executor::now() {
            return Err(());
        }
        self.heartbeat = Instant::now();
        Ok(())
    }

    pub fn tick(&mut self, profiles: &Profiles) -> Result<(), ()> {
        if self.child.try_wait().map_err(|_| ())?.is_some() {
            return Err(());
        }
        // The monotonic clock can stop during sleep. The owner lease also expires on wall time.
        if self.heartbeat.elapsed() < Duration::from_secs(8)
            && crate::executor::now().saturating_add(1000) < self.deadline
        {
            return Ok(());
        }
        let reply = self.call(json!({"command":"heartbeat"}))?;
        if reply.is_null() {
            self.attach(profiles)
        } else {
            self.renew(reply)
        }
    }
}

#[cfg(test)]
pub(super) fn check_interruptions(host: &mut Host) {
    let process = host.service.as_mut().unwrap();
    let pid = process.child.id();
    process.deadline = 0;
    host.grants().unwrap();
    let process = host.service.as_mut().unwrap();
    assert_eq!(process.child.id(), pid);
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
}
