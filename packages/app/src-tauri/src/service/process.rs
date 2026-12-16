use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const OPERATIONS: [&str; 11] = [
    "attach",
    "heartbeat",
    "setProfiles",
    "grants",
    "decide",
    "claim",
    "register",
    "list",
    "roster",
    "renew",
    "revoke",
];

pub(super) struct Process {
    child: Child,
    control: BufReader<UnixStream>,
    owner: Owner,
    lease: Option<Uuid>,
    pub key: [u8; 32],
    heartbeat: Instant,
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.control.get_ref().shutdown(std::net::Shutdown::Both);
        let until = Instant::now() + Duration::from_secs(2);
        while self.child.try_wait().ok() == Some(None) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        if self.child.try_wait().ok() == Some(None) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

impl Process {
    pub fn spawn(
        entry: &Path,
        root: &Path,
        sockets: &Path,
        owner: Owner,
        profiles: &Profiles,
    ) -> Result<Self, ()> {
        let (control, side) = UnixStream::pair().map_err(|_| ())?;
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
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let fd = side.as_raw_fd();
        // Only this channel survives exec. The inherited end is CLOEXEC even if already fd 3.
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
        let mut service = Self {
            child,
            control: BufReader::new(control),
            owner,
            lease: None,
            key: [0; 32],
            heartbeat: Instant::now(),
        };
        let ready = service.exchange(json!({"launch":owner,"stateDir":root,"socketDir":sockets,
            "seed":profiles.registry().seed,"version":env!("CARGO_PKG_VERSION")}))?;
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
        if self.child.try_wait().map_err(|_| ())?.is_some() {
            return Err(());
        }
        let mut data = serde_json::to_vec(&value).map_err(|_| ())?;
        if data.len() > 1024 * 1024 {
            return Err(());
        }
        data.push(b'\n');
        self.control.get_mut().write_all(&data).map_err(|_| ())?;
        data.clear();
        (&mut self.control)
            .take(1024 * 1024 + 1)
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
        self.exchange(packet)
    }

    fn attach(&mut self, profiles: &Profiles) -> Result<(), ()> {
        let reply = self.call(
            json!({"command":"attach","profiles":profiles.targets(),"operations":OPERATIONS}),
        )?;
        if reply["owner"] != json!(self.owner) || reply["operations"] != json!(OPERATIONS) {
            return Err(());
        }
        self.lease = Some(serde_json::from_value(reply["ownerLease"].clone()).map_err(|_| ())?);
        self.renew(reply)
    }

    fn renew(&mut self, reply: Value) -> Result<(), ()> {
        if reply["deadline"].as_u64().unwrap_or(0) <= crate::executor::now() {
            return Err(());
        }
        self.heartbeat = Instant::now();
        Ok(())
    }

    pub fn tick(&mut self, profiles: &Profiles, force: bool) -> Result<(), ()> {
        if self.child.try_wait().map_err(|_| ())?.is_some() {
            return Err(());
        }
        if !force && self.heartbeat.elapsed() < Duration::from_secs(8) {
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
