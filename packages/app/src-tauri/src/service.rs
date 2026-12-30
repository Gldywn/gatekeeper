mod access;
mod ask;
mod audit;
mod automatic;
mod bell;
mod editor;
mod lifecycle;
mod models;
mod permissions;
pub(crate) mod process;
mod review;
mod statistics;

use crate::installation::{IDLE, Installation};
use crate::launch::{Launch, Owner, private};
use crate::local::KEV;
use crate::{
    executor::Probes,
    profiles::{Profiles, Response},
};
pub use audit::AuditSave;
pub use lifecycle::Exit;
use process::Process;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::{
    fd::{AsFd, AsRawFd, OwnedFd},
    unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
struct Registration {
    client: String,
    number: u32,
    id: Uuid,
    #[serde(default)]
    ask: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Registry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) selection: Option<models::Selection>,
    // Older versions must never interpret a saved key as permission to share SQL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saved_model: Option<models::Selection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    saved_models: Vec<models::Selection>,
    #[serde(default)]
    disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    offline_grants: Option<BTreeSet<Uuid>>,
    #[serde(default)]
    login_requested: bool,
    // Reordering a tab must never opt someone into opening Ask.
    #[serde(default)]
    pub(crate) ask_first: bool,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    tab_order: Value,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    last_connection: Value,
    seed: [u8; 32],
    public: Option<[u8; 32]>,
    // Seals the text of the conversations of Ask. It opens no result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ask_key: Option<[u8; 32]>,
    registrations: BTreeMap<String, Registration>,
    numbers: BTreeMap<String, u32>,
    revoking: BTreeSet<Uuid>,
    withdrawing: BTreeSet<Uuid>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

impl Default for Registry {
    fn default() -> Self {
        let mut seed = [0; 32];
        unsafe { libc::arc4random_buf(seed.as_mut_ptr().cast(), seed.len()) };
        Self {
            selection: None,
            saved_model: None,
            saved_models: Vec::new(),
            disabled: false,
            offline_grants: None,
            login_requested: false,
            ask_first: false,
            tab_order: Value::Null,
            last_connection: Value::Null,
            seed,
            public: None,
            ask_key: None,
            registrations: BTreeMap::new(),
            numbers: BTreeMap::new(),
            revoking: BTreeSet::new(),
            withdrawing: BTreeSet::new(),
            extra: BTreeMap::new(),
        }
    }
}

fn tab_order(value: &Value) -> Option<&Value> {
    let order = value.as_array()?;
    (order.len() == 3
        && ["Queue", "Ask", "Schema"]
            .iter()
            .all(|name| order.iter().any(|v| v == name)))
    .then_some(value)
}

struct Pending {
    reference: String,
    client: String,
    expires: Instant,
}

pub struct Host {
    usage: statistics::Statistics,
    pub probes: Arc<Probes>,
    service: Option<Process>,
    launch: Launch,
    profiles: Profiles,
    root: PathBuf,
    sockets: PathBuf,
    listener: Option<HostListener>,
    reopen: Option<HostListener>,
    relay: PathBuf,
    entry: PathBuf,
    pending: Option<Pending>,
    retry: Instant,
    bell: Arc<bell::Bell>,
    // When it looks by itself, when it last looked, and whether the service has told it since.
    look: Instant,
    looked: Instant,
    heard: bool,
    stopped: bool,
    busy: bool,
    failed: bool,
    updating: bool,
    quit_waiting: bool,
    login: lifecycle::Login,
    access: access::Access,
    agents: ask::Agents,
    reviews: review::Reviews,
    armed: BTreeMap<Uuid, automatic::Activation>,
    kev: Arc<Installation>,
    // The latest agent activity that Auto mode covers, already answered with a load.
    covered: u64,
    download: Option<models::Download>,
    // Until the next attempt, however often the models are listed.
    download_failed: bool,
}

// An event is never the only way to learn something. The host looks by itself this often, and as
// often as PASS while an opening, a prompt or a retry is under way: nothing announces those.
const NET: Duration = Duration::from_secs(2);
const PASS: Duration = Duration::from_millis(400);
// Between two looks the service asks for. An agent that calls without a pause must not keep the
// host and the window busy, nor hold the lock a click waits for.
const GAP: Duration = Duration::from_millis(50);
// How often it checks whether a thread of its own has ended.
const STEP: Duration = Duration::from_millis(100);

// What a turn of the supervisor did. The window reads again after a change.
#[derive(Default)]
struct Turn {
    changed: bool,
    looked: bool,
    // A conversation of Ask has more to read.
    asked: bool,
    reopen: bool,
    attention: Option<Value>,
}

struct HostListener {
    socket: UnixListener,
    path: PathBuf,
    identity: (u64, u64),
}

impl HostListener {
    fn bind(path: PathBuf) -> Result<Self, ()> {
        stale(&path)?;
        let socket = UnixListener::bind(&path).map_err(|_| ())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|_| ())?;
        let identity = socket_identity(&path)?.ok_or(())?;
        let listener = Self {
            socket,
            path,
            identity,
        };
        listener.socket.set_nonblocking(true).map_err(|_| ())?;
        Ok(listener)
    }
}

impl Drop for HostListener {
    fn drop(&mut self) {
        // A concurrent spawn can hold a duplicate during shutdown. Only remove the
        // name we bound under the installation lock, even if connect still succeeds.
        let _ = remove_socket(&self.path, self.identity);
    }
}

fn socket_identity(path: &Path) -> Result<Option<(u64, u64)>, ()> {
    let metadata = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(()),
    };
    if !metadata.file_type().is_socket()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(());
    }
    Ok(Some((metadata.dev(), metadata.ino())))
}

fn remove_socket(path: &Path, identity: (u64, u64)) -> Result<(), ()> {
    if socket_identity(path)? != Some(identity) {
        return Err(());
    }
    fs::remove_file(path).map_err(|_| ())
}

fn stale(path: &Path) -> Result<(), ()> {
    // The installation directory lock excludes another owner during the check.
    let Some(identity) = socket_identity(path)? else {
        return Ok(());
    };
    if !matches!(UnixStream::connect(path), Err(e) if e.kind()==std::io::ErrorKind::ConnectionRefused)
    {
        return Err(());
    }
    remove_socket(path, identity)
}

impl Host {
    pub fn start(
        root: PathBuf,
        launch: Launch,
        profiles: Profiles,
        relay: PathBuf,
        entry: PathBuf,
    ) -> Result<Self, ()> {
        let sockets = PathBuf::from(format!(
            "/private/tmp/gk-{}",
            launch.installation_id.simple()
        ));
        match fs::DirBuilder::new().mode(0o700).create(&sockets) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            _ => return Err(()),
        }
        if sockets.canonicalize().map_err(|_| ())? != sockets {
            return Err(());
        }
        crate::launch::check_dir(&sockets).map_err(|_| ())?;
        let reopen = HostListener::bind(sockets.join("show.sock"))?;
        crate::opening::clean_commands(&root);
        // The launch lock excludes concurrent downloads in this data folder.
        let kev = Arc::new(Installation::new(&root));
        let _ = KEV.cleanup(&kev.store);
        let mut host = Self {
            usage: statistics::Statistics::open(&root),
            probes: Arc::default(),
            service: None,
            launch,
            profiles,
            root,
            sockets,
            listener: None,
            reopen: Some(reopen),
            entry,
            relay,
            pending: None,
            retry: Instant::now(),
            bell: Arc::new(bell::Bell::new().map_err(|_| ())?),
            look: Instant::now(),
            looked: Instant::now(),
            heard: false,
            stopped: false,
            busy: false,
            failed: false,
            updating: false,
            quit_waiting: false,
            login: Default::default(),
            access: access::Access::default(),
            agents: Default::default(),
            reviews: Default::default(),
            armed: Default::default(),
            kev,
            covered: 0,
            download: None,
            download_failed: false,
        };
        #[cfg(any(test, feature = "proof"))]
        if host.profiles.registry().login_requested {
            host.exercise_login(1);
        }
        if !host.profiles.registry().disabled {
            let _ = host.restart();
        }
        Ok(host)
    }

    fn restart(&mut self) -> Result<(), ()> {
        self.busy = false;
        self.failed = self.start_child().is_err();
        self.wake();
        if self.failed {
            self.failure(crate::usage::Failure::ServiceStart);
            self.service.take();
            return Err(());
        }
        Ok(())
    }

    fn start_child(&mut self) -> Result<(), ()> {
        self.reviews.reset();
        self.service.take();
        self.access.reset();
        self.check_installation()?;
        if self.listener.is_none() {
            self.listener = Some(HostListener::bind(self.sockets.join("access.sock"))?);
        }
        stale(&self.sockets.join("relay.sock"))?;
        if self.profiles.registry().ask_key.is_none() {
            // Saved before the first use: a text sealed with a lost key never opens again.
            let mut key = [0; 32];
            unsafe { libc::arc4random_buf(key.as_mut_ptr().cast(), key.len()) };
            let mut registry = self.profiles.registry().clone();
            registry.ask_key = Some(key);
            self.profiles.save_registry(registry)?;
        }
        self.agents.forget_service();
        let owner = self.launch.start_child();
        let mut process = Process::spawn(
            &self.entry,
            &self.root,
            &self.sockets,
            owner,
            &mut self.profiles,
            &mut self.busy,
            self.kev.clone(),
            self.bell.clone(),
        )?;
        let mut registry = self.profiles.registry().clone();
        if registry.public.is_none() {
            registry.public = Some(process.key);
            self.profiles.save_registry(registry.clone())?;
        }
        // A crash between registration and Keychain commit can leave a digest
        // without any credential. No such registration should retain grants.
        let list = process.call(json!({"command":"list"}))?;
        for entry in list["accesses"].as_array().ok_or(())? {
            let id: Uuid =
                serde_json::from_value(entry["registrationId"].clone()).map_err(|_| ())?;
            if !registry.registrations.values().any(|r| r.id == id)
                && process.call(json!({"command":"revoke","registrationId":id}))? != json!({})
            {
                return Err(());
            }
        }
        self.armed
            .retain(|id, mode| self.profiles.revision(*id) == Some(mode.destination));
        self.restore_modes(&mut process)?;
        self.service = Some(process);
        self.reconcile()?;
        // A registration error does not invalidate a healthy service. Leave
        // a removed login item alone until the person explicitly tries again.
        if !self.profiles.registry().login_requested {
            let _ = self.enable_login();
        }
        Ok(())
    }

    fn service(&mut self) -> Result<&mut Process, ()> {
        // A lease renewal on the same stream preserves sessions and live
        // routes. Review authority is fenced by check() and maintain.
        if self.service.as_mut().ok_or(())?.due()? {
            self.maintain()?;
        }
        self.service.as_mut().ok_or(())
    }

    // A second launch may ask for the window and nothing else.
    pub fn show_existing(root: &Path) -> bool {
        use std::os::unix::fs::OpenOptionsExt;
        let Ok(file) = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
            .open(root.join("installation"))
        else {
            return false;
        };
        let mut value = String::new();
        if private(&file, 0o600).is_err() || file.take(37).read_to_string(&mut value).is_err() {
            return false;
        }
        let Ok(id) = Uuid::parse_str(&value) else {
            return false;
        };
        let path = format!("/private/tmp/gk-{}/show.sock", id.simple());
        for _ in 0..20 {
            if UnixStream::connect(&path).is_ok() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    pub fn supervise(
        host: &Arc<Mutex<Self>>,
        mut deliver: impl FnMut(bool, u64, Option<&str>) + Send + 'static,
        changed: impl Fn(&'static str) + Send + 'static,
    ) {
        let weak = Arc::downgrade(host);
        let bell = {
            let mut state = host.lock().unwrap();
            state.reviews.host = weak.clone();
            state.bell.clone()
        };
        std::thread::spawn(move || {
            let mut last = None;
            let mut sources = Vec::new();
            let mut pause = Duration::ZERO;
            loop {
                // A click or a Stop takes the lock here, even when the next turn is due at once.
                std::thread::sleep(Duration::from_millis(1));
                bell.wait(&sources, pause);
                let Some(host) = weak.upgrade() else {
                    break;
                };
                let Ok(mut state) = host.lock() else {
                    break;
                };
                if state.stopped {
                    break;
                }
                let turn = state.turn();
                pause = state.pause();
                sources = state.sources();
                drop(state);
                if turn.changed {
                    changed("changed");
                }
                if turn.asked {
                    changed("ask");
                }
                let Some(attention) = turn.attention else {
                    continue;
                };
                let count = attention["count"].as_u64().unwrap_or_default();
                let alert = attention["alert"].as_str();
                if turn.reopen || last != Some(count) || alert.is_some() {
                    last = Some(count);
                    deliver(turn.reopen, count, alert);
                }
            }
        });
    }

    /// Makes the supervisor look at once, after a command that changes something.
    pub fn wake(&mut self) {
        self.look = Instant::now();
        self.bell.ring();
    }

    // Whether a turn may talk to the service, or start it.
    fn serving(&self) -> bool {
        !self.profiles.registry().disabled && !self.failed && self.retry <= Instant::now()
    }

    fn turn(&mut self) -> Turn {
        self.bell.clear();
        self.access.reap(&self.reviews);
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.expires <= Instant::now())
        {
            self.pending = None;
        }
        let reopen = self
            .reopen
            .as_ref()
            .is_some_and(|listener| listener.socket.accept().is_ok());
        let mut turn = Turn::default();
        if self.serving() {
            turn = self.tick().unwrap_or_else(|()| {
                self.look = Instant::now() + NET;
                self.heard = false;
                self.reviews.reset();
                self.access.reset();
                self.service.take();
                self.retry = Instant::now() + Duration::from_secs(2);
                Turn {
                    changed: true,
                    looked: true,
                    ..Turn::default()
                }
            });
        } else if self.look <= Instant::now() {
            self.look = Instant::now() + NET;
            turn.looked = true;
        }
        turn.reopen = reopen;
        if reopen || turn.changed || turn.looked {
            self.kev.expire(IDLE);
            self.collect_usage();
            let ready: Vec<_> = self
                .access
                .ready()
                .filter_map(|id| self.armed.get(&id).map(|mode| mode.token))
                .collect();
            turn.attention = Some(self.attention(ready));
        }
        turn
    }

    // How long the supervisor may sleep if nothing wakes it.
    fn pause(&self) -> Duration {
        let now = Instant::now();
        let mut until = self.look;
        // No turn collects a thread or answers the service while it is off.
        if self.serving() {
            if self.access.unsettled() || self.reviews.unsettled() || self.agents.looking() {
                until = until.min(now + STEP);
            }
            if self.heard {
                until = until.min(self.looked + GAP);
            }
            until = self.next_claim().map_or(until, |at| until.min(at));
        }
        if self.retry > now {
            until = until.min(self.retry);
        }
        until.saturating_duration_since(now)
    }

    // What can wake it, besides its bell. A source that no turn will read would never let it
    // sleep. A copy that fails to open costs the time until the next look.
    fn sources(&self) -> Vec<OwnedFd> {
        let serving = self.serving();
        let listener = self.listener.as_ref().filter(|_| serving);
        let listeners = listener
            .into_iter()
            .chain(&self.reopen)
            .map(|listener| listener.socket.as_fd().try_clone_to_owned());
        let service = self.service.as_ref().filter(|_| serving);
        let service = service.into_iter().map(Process::source);
        listeners.chain(service).flatten().collect()
    }

    fn attention(&mut self, ready: Vec<Uuid>) -> Value {
        let reply = self
            .service()
            .and_then(|p| p.call(json!({"command":"attention","ready":ready})))
            .unwrap_or_default();
        // An agent that starts to work will soon read. Loading takes longer than that.
        let active = reply["active"].as_u64().unwrap_or_default();
        if active > self.covered {
            self.covered = active;
            if self.profiles.registry().uses(KEV.id) {
                self.kev.warm();
            }
        }
        reply
    }

    fn tick(&mut self) -> Result<Turn, ()> {
        let mut look = self.look <= Instant::now();
        if self.service.is_some() {
            self.check_installation()?;
        } else {
            self.restart()?;
            look = true;
        }
        // Read before the state, so that a change during this turn rings again.
        let service = self.service.as_mut().ok_or(())?;
        self.heard |= service.noticed()?;
        let asked = std::mem::take(&mut service.asked);
        self.service()?;
        self.tell_agents()?;
        if !self.profiles.registry().revoking.is_empty()
            || !self.profiles.registry().withdrawing.is_empty()
        {
            self.reconcile()?;
        }
        // One at a time, since a silent peer can hold the lock for a second. The next one wakes it.
        if let Ok((stream, _)) = self.listener.as_ref().ok_or(())?.socket.accept() {
            let _ = self.provision(stream);
        }
        look |= self.access.settled() || self.heard && self.looked.elapsed() >= GAP;
        // Asked before too: the last step of an opening leaves nothing moving.
        let moving = self.access.moving();
        if look {
            self.refresh()?;
        }
        let mut turn = self.update_reviews(look)?;
        turn.looked = look;
        turn.asked = asked;
        if look {
            turn.changed |= std::mem::take(&mut self.heard) || moving || self.access.moving();
            let pause = if self.access.unsettled() { PASS } else { NET };
            self.looked = Instant::now();
            self.look = self.looked + pause;
        }
        Ok(turn)
    }

    pub fn shutdown(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        if let Some(download) = self.download.take() {
            download.cancel();
        }
        self.armed.clear();
        self.reviews.reset();
        self.listener.take();
        self.reopen.take();
        self.probes.close();
        self.kev.stop_now();
        self.service.take();
        self.access.shutdown();
        self.agents.shutdown();
        // The worker can report lost files after the last supervision tick.
        // Persist the invalidation while this host still owns the vault.
        let _ = self.check_installation();
        let _ = stale(&self.sockets.join("relay.sock"));
        let _ = fs::remove_dir(&self.sockets);
        self.launch.release();
        self.bell.ring();
    }

    fn reconcile(&mut self) -> Result<(), ()> {
        let mut registry = self.profiles.registry().clone();
        if registry.revoking.is_empty() && registry.withdrawing.is_empty() {
            return Ok(());
        }
        for id in &registry.revoking {
            if self
                .service()?
                .call(json!({"command":"revoke","registrationId":id}))?
                != json!({})
            {
                return Err(());
            }
            registry.registrations.retain(|_, r| r.id != *id);
        }
        for generation in &registry.withdrawing {
            if self.service()?.call(
                json!({"command":"decide","decision":"ensureWithdrawn","generation":generation}),
            )? != json!({})
            {
                return Err(());
            }
        }
        registry.revoking.clear();
        registry.withdrawing.clear();
        self.profiles.save_registry(registry)
    }

    fn grants(&mut self) -> Result<Vec<Value>, ()> {
        self.read_grants(json!({"command":"grants"}))
    }

    // Only the owner's access list, withdrawal and edit warnings include inactive databases.
    fn retained_grants(&mut self) -> Result<Vec<Value>, ()> {
        self.read_grants(json!({"command":"grants","retained":true}))
    }

    fn read_grants(&mut self, mut input: Value) -> Result<Vec<Value>, ()> {
        let mut grants = Vec::new();
        loop {
            let page = self.service()?.call(input.clone())?;
            grants.extend_from_slice(page["grants"].as_array().ok_or(())?);
            let Some(next) = page["next"].as_str() else {
                return Ok(grants);
            };
            input["after"] = json!(next);
        }
    }

    fn setup(&mut self, client: &str) -> Result<Value, ()> {
        if !matches!(client, "codex-cli" | "claude-code" | "opencode" | "other") {
            return Err(());
        }
        let reference = format!(
            "{client}-{}-{}",
            self.launch.installation_id.simple(),
            Uuid::new_v4().simple()
        );
        self.pending = Some(Pending {
            reference: reference.clone(),
            client: client.to_owned(),
            expires: Instant::now() + Duration::from_secs(900),
        });
        Ok(json!({"relay":self.relay.to_str().ok_or(())?,"reference":reference}))
    }

    fn register(&mut self, reference: &str) -> Result<(), ()> {
        let pending = self
            .pending
            .as_ref()
            .filter(|p| p.reference == reference && p.expires > Instant::now())
            .ok_or(())?;
        let client = pending.client.clone();
        let mut registry = self.profiles.registry().clone();
        let number = registry.numbers.entry(client.clone()).or_default();
        *number = number.checked_add(1).ok_or(())?;
        let reply = self.service()?.call(json!({
            "command":"register",
            "agent":{"harness":client,"project":access::agent_name(&client, *number)}
        }))?;
        let id = serde_json::from_value(reply["registrationId"].clone()).map_err(|_| ())?;
        let secret = reply["secret"]
            .as_str()
            .filter(|s| s.len() == 43)
            .ok_or(())?
            .to_owned();
        registry.registrations.insert(
            reference.to_owned(),
            Registration {
                client,
                number: *number,
                id,
                ask: false,
                secret: Some(secret),
            },
        );
        self.save_registration(registry, id)?;
        self.pending = None;
        Ok(())
    }

    fn save_registration(&mut self, registry: Registry, id: Uuid) -> Result<(), ()> {
        if self.profiles.save_registry(registry).is_err() {
            let _ = self
                .service()?
                .call(json!({"command":"revoke","registrationId":id}));
            self.service.take();
            return Err(());
        }
        Ok(())
    }

    /// Only after native code has consumed Send for this agent and destination.
    fn grant_ask(
        &mut self,
        client: &str,
        profile: Uuid,
        revision: Uuid,
        conversation: Uuid,
        share: Option<bool>,
    ) -> Result<(Uuid, Uuid), ()> {
        let name = access::ask_name(client).ok_or(())?;
        self.profiles.current(profile, revision).ok_or(())?;
        self.reconcile()?;
        let key = format!("ask:{client}");
        let id = match self.profiles.registry().registrations.get(&key) {
            Some(r) if r.ask && r.client == client && r.secret.is_none() => r.id,
            Some(_) => return Err(()),
            None => {
                let reply = self.service()?.call(json!({
                    "command":"registerAsk","agent":{"harness":client,"project":name}
                }))?;
                let id = serde_json::from_value(reply["registrationId"].clone()).map_err(|_| ())?;
                let mut registry = self.profiles.registry().clone();
                registry.registrations.insert(
                    key,
                    Registration {
                        client: client.into(),
                        number: 1,
                        id,
                        ask: true,
                        secret: None,
                    },
                );
                self.save_registration(registry, id)?;
                id
            }
        };
        let mut grant = json!({
            "command":"grantAsk","registrationId":id,"profileId":profile,
            "destinationRevision":revision,"conversationId":conversation
        });
        if let Some(share) = share {
            grant["share"] = json!(share);
        }
        let reply = self.service()?.call(grant)?;
        let generation = serde_json::from_value(reply["generation"].clone()).map_err(|_| ())?;
        Ok((id, generation))
    }

    fn provision(&mut self, mut stream: UnixStream) -> Result<(), ()> {
        unsafe extern "C" {
            fn relay_peer(fd: i32, path: *const libc::c_char) -> bool;
        }
        let path =
            std::ffi::CString::new(self.relay.as_os_str().as_encoded_bytes()).map_err(|_| ())?;
        if !unsafe { relay_peer(stream.as_raw_fd(), path.as_ptr()) } {
            return Err(());
        }
        let reference = &read_reference(&stream)?;
        if !self
            .profiles
            .registry()
            .registrations
            .contains_key(reference)
        {
            self.register(reference)?;
        }
        let registry = self.profiles.registry();
        let access = registry.registrations.get(reference).ok_or(())?;
        if access.ask || registry.revoking.contains(&access.id) {
            return Err(());
        }
        let mut bytes = registry.public.ok_or(())?.to_vec();
        bytes.extend_from_slice(access.secret.as_ref().ok_or(())?.as_bytes());
        stream.write_all(&bytes).map_err(|_| ())
    }

    // Loads the model as a claimed read does, and tells whether that is over.
    #[cfg(feature = "proof")]
    pub fn wake_kev(&self) -> bool {
        self.kev.settled()
    }

    // Whether Kev is installed, whether a transfer runs, and its process.
    #[cfg(feature = "proof")]
    pub fn kev(&self) -> (bool, bool, Option<i32>) {
        (
            KEV.installed(&self.kev.store).unwrap_or(true),
            self.download.is_some(),
            self.kev.pid(),
        )
    }

    #[cfg(feature = "proof")]
    pub fn sample(&mut self, client: &str) -> Result<std::process::Child, ()> {
        use std::process::{Command, Stdio};
        let reference = match self
            .profiles
            .registry()
            .registrations
            .iter()
            .find(|(_, r)| !r.ask && r.client == client)
        {
            Some((reference, _)) => reference.clone(),
            None => self.setup(client)?["reference"]
                .as_str()
                .ok_or(())?
                .to_owned(),
        };
        Command::new(&self.relay)
            .env_clear()
            .current_dir(&self.root)
            .args(["--access", &reference])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ())
    }

    pub fn handle(&mut self, body: &Value) -> Result<Response, ()> {
        if body == &json!({"action":"feedback","input":body["input"]}) {
            let reply = self
                .service()?
                .call(json!({"command":"feedback","input":body["input"]}))?;
            return (!reply.is_null())
                .then_some(Response::Done(reply))
                .ok_or(());
        }
        if body == &json!({"action":"offerUsage"}) {
            return Ok(Response::Done(json!(self.usage.offer())));
        }
        if body == &json!({"action":"usageShown"}) {
            self.usage.shown()?;
            return Ok(Response::Done(json!(true)));
        }
        if let Some(enabled) = body["enabled"].as_bool()
            && body == &json!({"action":"setUsage","enabled":enabled})
        {
            self.usage.choose(enabled)?;
            return Ok(Response::Done(json!(enabled)));
        }
        if let Some(ask) = body["ask"].as_bool()
            && body == &json!({"action":"setFirstTab","ask":ask})
        {
            let mut registry = self.profiles.registry().clone();
            registry.ask_first = ask;
            self.profiles.save_registry(registry)?;
            return Ok(Response::Done(json!(ask)));
        }
        if body["action"] == "setLastConnection" {
            let id = Uuid::deserialize(&body["profileId"]).map_err(|_| ())?;
            if body != &json!({"action":"setLastConnection","profileId":id}) {
                return Err(());
            }
            self.profiles.revision(id).ok_or(())?;
            let mut registry = self.profiles.registry().clone();
            registry.last_connection = json!(id);
            self.profiles.save_registry(registry)?;
            return Ok(Response::Done(Value::Null));
        }
        if body["action"] == "setTabOrder" {
            let order = tab_order(&body["order"]).ok_or(())?;
            if body != &json!({"action":"setTabOrder","order":order}) {
                return Err(());
            }
            let mut registry = self.profiles.registry().clone();
            registry.tab_order = order.clone();
            self.profiles.save_registry(registry)?;
            return Ok(Response::Done(json!(true)));
        }
        if body["action"] == "autoMode" {
            return self.change_mode(body);
        }
        if matches!(
            body["action"].as_str(),
            Some(
                "models"
                    | "saveModel"
                    | "testModel"
                    | "modelStatus"
                    | "downloadModel"
                    | "checkModel"
                    | "cancelDownload"
                    | "removeModel"
            )
        ) {
            return self.model_command(body).map(Response::Done);
        }
        if body == &json!({"action":"service"}) {
            let mut status = self.status();
            status["usage"] = json!(self.usage.enabled());
            return Ok(Response::Done(status));
        }
        if let Some(action) = body["operation"].as_str()
            && body == &json!({"action":"serviceAction","operation":action})
        {
            return self.change_service(action).map(Response::Done);
        }
        if self.service.is_none() {
            if body["action"] == "accesses" {
                return Ok(Response::Done(
                    json!({"agents":[],"ready":[],"lost":[],"reviews":[],"automatic":self.armed.keys().collect::<Vec<_>>()}),
                ));
            }
            if body["action"] == "setup" {
                return Err(());
            }
        }
        if matches!(body["action"].as_str(), Some("review" | "history" | "rows")) {
            if body["action"] != "review" {
                self.check_activation(&body["id"], &body["activation"])?;
            }
            return self.review_command(body).map(Response::Done);
        }
        if let Some(client) = body["client"].as_str()
            && body == &json!({"action":"setup","client":client})
        {
            return self.setup(client).map(Response::Done);
        }
        if let Some(result) = self.access_command(body) {
            return result.map(Response::Done);
        }
        let reply = self
            .profiles
            .prepare(body, |id| self.reviews.running_on(id))?;
        self.publish(body, reply)
    }

    fn check_activation(&self, id: &Value, activation: &Value) -> Result<(), ()> {
        let id = Uuid::deserialize(id).map_err(|_| ())?;
        (self.profiles.activation(id) == Some(Uuid::deserialize(activation).map_err(|_| ())?))
            .then_some(())
            .ok_or(())
    }

    fn publish(&mut self, body: &Value, reply: Response) -> Result<Response, ()> {
        if matches!(&reply, Response::Probe(_)) && !body["editId"].is_null() {
            let edit = serde_json::from_value(body["editId"].clone()).map_err(|_| ())?;
            let profile = self.profiles.lookup(edit)?;
            if self.access.closing().any(|id| id == profile) {
                return Err(());
            }
        }
        if matches!(&reply, Response::Done(v) if v.get("profiles").is_some()) {
            self.armed
                .retain(|id, mode| self.profiles.revision(*id) == Some(mode.destination));
            let stale = self.reviews.clear_stale(&self.profiles);
            self.clear_evaluations(Some(stale));
            if matches!(
                body["action"].as_str(),
                Some("settings" | "saveTag" | "deleteTag")
            ) {
                self.access.keep_current(&self.profiles);
            } else {
                self.access.edited(&self.profiles);
            }
            let targets = self.profiles.targets();
            if self.service.is_some()
                && self
                    .service()
                    .and_then(|process| {
                        process.call(json!({"command":"setProfiles","profiles":targets}))
                    })
                    .ok()
                    != Some(json!({}))
            {
                // Fail closed until the complete durable directory has been reattached.
                self.service.take();
            }
        }
        Ok(reply)
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn read_reference(stream: &UnixStream) -> Result<String, ()> {
    // macOS gives an accepted stream the listener's nonblocking mode, which would make the
    // read fail at once instead of waiting for a relay that has not written yet.
    stream.set_nonblocking(false).map_err(|_| ())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .map_err(|_| ())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .map_err(|_| ())?;
    let mut line = String::new();
    BufReader::new(stream.take(100))
        .read_line(&mut line)
        .map_err(|_| ())?;
    line.strip_suffix('\n').map(str::to_owned).ok_or(())
}

#[cfg(test)]
mod tests;
