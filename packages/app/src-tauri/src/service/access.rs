mod health;
mod routes;

use super::*;
use crate::connection::Cause;
use std::sync::mpsc::{self, Receiver, TryRecvError};

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Grant {
    registration_id: Uuid,
    profile_id: Uuid,
    destination_revision: Uuid,
    generation: Uuid,
    allowed: u8,
    pending: u8,
    metadata_until: Option<u64>,
    metadata_expired: Option<u64>,
}

struct Prompt {
    grant: Grant,
    name: String,
    answer: Receiver<bool>,
    stale: bool,
}

impl Prompt {
    fn current(&self, grants: &[Grant], name: Option<&str>) -> bool {
        !self.stale && name == Some(&self.name) && grants.contains(&self.grant)
    }
}

type Probe = std::thread::JoinHandle<Result<(), Cause>>;
struct Collection {
    lease: Uuid,
    route: Option<Uuid>,
    key: (Uuid, Uuid),
    input: Value,
    worker: std::thread::JoinHandle<Result<Value, ()>>,
}
#[derive(Debug, PartialEq)]
enum ProbeKind {
    First,
    Retry(Cause),
    // Keep the worker joinable without letting it override a concurrent rejection.
    Rejected,
}
enum Opening {
    Checking(Probe, ProbeKind),
    Ready,
    Lost(Instant, Cause),
    Rejected,
}

impl Opening {
    // A background retry must not replace the error with a loading screen.
    fn retry_cause(&self) -> Option<Cause> {
        match self {
            Self::Lost(_, cause) | Self::Checking(_, ProbeKind::Retry(cause)) => Some(*cause),
            _ => None,
        }
    }

    fn metadata(now: Instant, data: Result<Value, ()>) -> (Self, Value) {
        match data {
            Ok(value @ Value::Object(_)) => (Self::Ready, value),
            Ok(Value::Bool(false)) => (Self::Ready, Value::Null),
            Ok(Value::Null) => (Self::Rejected, Value::Null),
            _ => (Self::after_probe(now, Err(Cause::Unknown)), Value::Null),
        }
    }

    fn after_probe(now: Instant, result: Result<(), Cause>) -> Self {
        match result {
            Ok(()) => Self::Ready,
            Err(Cause::Login) => Self::Rejected,
            Err(cause) => Self::Lost(now + health::RETRY, cause),
        }
    }
}

#[derive(Default)]
pub(super) struct Access {
    prompt: Option<Prompt>,
    watches: BTreeMap<Uuid, health::Watch>,
    manual: BTreeSet<(Uuid, Uuid)>,
    // The person's choice survives a service reset and a return to the default database.
    window: BTreeMap<Uuid, (Uuid, bool)>,
    returning: BTreeSet<(Uuid, Uuid)>,
    // When the window last read the state while someone could see it.
    watched: Option<Instant>,
    openings: BTreeMap<(Uuid, Uuid), Opening>,
    pending: BTreeSet<(Uuid, Uuid)>,
    collections: Vec<Collection>,
    routes: BTreeMap<(Uuid, Uuid), routes::Route>,
    pub(super) draft: Option<crate::opening::Attempt>,
    stopping: Vec<crate::opening::Attempt>,
    pub(super) editor: Option<(Uuid, Option<Uuid>)>,
    // The test `draft` runs. Its answer goes back to the form that asked.
    pub(super) trial: Option<crate::trust::Trial>,
}

impl Access {
    // Direct connections have no route ID. Reconnecting to the same database
    // must not make an old read or a pending change valid again.
    fn pause_window(&mut self, id: Uuid) {
        self.window.insert(id, (Uuid::new_v4(), true));
    }

    fn resume_window(&mut self, id: Uuid) {
        if let Some((_, paused)) = self.window.get_mut(&id) {
            *paused = false;
        }
    }

    // Lets host tests claim work without a database behind the profile.
    #[cfg(test)]
    pub(super) fn mark_ready(&mut self, key: (Uuid, Uuid)) {
        self.openings.insert(key, Opening::Ready);
    }

    pub(super) fn rejected(&self, key: (Uuid, Uuid)) -> bool {
        matches!(
            self.openings.get(&key),
            Some(Opening::Rejected | Opening::Checking(_, ProbeKind::Rejected))
        )
    }

    pub(super) fn reject(&mut self, key: (Uuid, Uuid)) {
        if let Some(Opening::Checking(_, kind)) = self.openings.get_mut(&key) {
            *kind = ProbeKind::Rejected;
        } else {
            self.openings.insert(key, Opening::Rejected);
        }
    }

    pub(super) fn ready(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.connected()
            .filter(|id| !self.watches.get(id).is_some_and(health::Watch::lost))
    }
    fn connected(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.openings
            .iter()
            .filter_map(|(&(id, _), state)| matches!(state, Opening::Ready).then_some(id))
            .chain(
                self.routes
                    .iter()
                    .filter_map(|(&(id, _), route)| route.ready().then_some(id)),
            )
    }
    pub fn reset(&mut self) {
        self.watches.clear();
        self.manual.clear();
        for route in self.routes.values_mut() {
            route.close();
            route.attempt.cancel();
        }
        self.invalidate();
    }

    pub fn edited(&mut self, profiles: &Profiles) {
        for (&(id, revision), route) in &mut self.routes {
            if profiles.revision(id) != Some(revision) {
                route.close();
            }
        }
        self.keep_current(profiles);
        self.invalidate();
    }

    fn invalidate(&mut self) {
        if let Some(prompt) = &mut self.prompt {
            prompt.stale = true;
        }
        self.pending.clear();
        self.openings.retain(|(id, _), state| {
            !matches!(state, Opening::Ready) || self.watches.contains_key(id)
        });
    }

    pub fn shutdown(&mut self) {
        self.stop_test();
        self.reset();
        self.routes.clear();
        self.stopping.clear();
        for job in self.collections.drain(..) {
            let _ = job.worker.join();
        }
        for (_, state) in std::mem::take(&mut self.openings) {
            if let Opening::Checking(worker, _) = state {
                let _ = worker.join();
            }
        }
    }

    #[cfg(test)]
    pub(super) fn unwatch(&mut self) {
        self.watched = None;
    }

    fn watched(&self) -> bool {
        self.watched
            .is_some_and(|at| at.elapsed() < Duration::from_secs(5))
    }

    /// Whether a thread this asked for has ended.
    pub(super) fn settled(&self) -> bool {
        self.openings
            .values()
            .any(|state| matches!(state, Opening::Checking(worker, _) if worker.is_finished()))
            || self.collections.iter().any(|job| job.worker.is_finished())
            || self.watches.values().any(health::Watch::answered)
    }

    /// What the window shows moving, with no event for its stages or its countdown.
    pub(super) fn moving(&self) -> bool {
        self.routes.values().any(routes::Route::moving)
            || self.openings.iter().any(|(key, state)| match state {
                Opening::Checking(..) => true,
                Opening::Lost(..) => self.pending.contains(key),
                Opening::Ready | Opening::Rejected => false,
            })
            || (self.watches.values()).any(|watch| watch.moving(self.watched()))
    }

    pub(super) fn unsettled(&self) -> bool {
        self.moving() || self.prompt.is_some() || !self.collections.is_empty()
    }

    fn collect(&mut self, now: Instant) {
        self.pending.clear();
        for state in self.openings.values_mut() {
            if matches!(state, Opening::Checking(worker, _) if worker.is_finished()) {
                let Opening::Checking(worker, kind) = std::mem::replace(state, Opening::Ready)
                else {
                    unreachable!()
                };
                let result = worker.join().unwrap_or(Err(Cause::Unknown));
                *state = match kind {
                    ProbeKind::Rejected => Opening::Rejected,
                    _ => Opening::after_probe(now, result),
                };
            }
        }
    }

    fn next_probe(&self, key: (Uuid, Uuid), now: Instant) -> Option<ProbeKind> {
        if self.collections.iter().any(|job| job.key == key) {
            return None;
        }
        match self.openings.get(&key) {
            Some(Opening::Lost(at, cause)) if now >= *at => Some(ProbeKind::Retry(*cause)),
            None | Some(Opening::Ready) => Some(ProbeKind::First),
            _ => None,
        }
    }

    fn open(&mut self, key: (Uuid, Uuid), now: Instant, start: impl FnOnce() -> Probe) {
        if !self.pending.insert(key) || matches!(self.openings.get(&key), Some(Opening::Ready)) {
            return;
        }
        let Some(kind) = self.next_probe(key, now) else {
            return;
        };
        // A cancelled ticket can come back before its probe exits. Count actual workers.
        if self
            .openings
            .values()
            .filter(|v| matches!(v, Opening::Checking(..)))
            .count()
            < 4
        {
            self.openings.insert(key, Opening::Checking(start(), kind));
        }
    }
}

impl Registration {
    pub(super) fn name(&self) -> String {
        if self.ask {
            return ask_name(&self.client).unwrap_or("Other").into();
        }
        agent_name(&self.client, self.number)
    }
}

pub(super) fn ask_name(client: &str) -> Option<&'static str> {
    match client {
        "codex-cli" => Some("Codex CLI in Ask"),
        "claude" => Some("Claude Code in Ask"),
        _ => None,
    }
}

pub(super) fn agent_name(client: &str, number: u32) -> String {
    let label = match client {
        "codex-cli" => "Codex CLI",
        "claude-code" => "Claude Code",
        "opencode" => "OpenCode",
        "other" => "Other",
        other => other,
    };
    if number == 1 {
        label.into()
    } else {
        format!("{label} {number}")
    }
}

#[test]
fn access_numbers_qualify_the_client_name() {
    assert_eq!(ask_name("codex-cli"), Some("Codex CLI in Ask"));
    assert_eq!(ask_name("claude"), Some("Claude Code in Ask"));
    for (client, name) in [
        ("codex-cli", "Codex CLI"),
        ("claude-code", "Claude Code"),
        ("opencode", "OpenCode"),
        ("other", "Other"),
    ] {
        assert_eq!(agent_name(client, 1), name);
        assert_eq!(agent_name(client, 2), format!("{name} 2"));
    }
}

impl Host {
    fn ask(&mut self, grant: Grant) -> Result<(), ()> {
        let access = self
            .profiles
            .registry()
            .registrations
            .values()
            .find(|r| r.id == grant.registration_id)
            .ok_or(())?;
        let connection = self
            .profiles
            .current(grant.profile_id, grant.destination_revision)
            .ok_or(())?;
        let name = self.profiles.label(grant.profile_id).ok_or(())?;
        if name.is_empty() {
            return Err(());
        }
        // CoreSVG misreads compact arc flags. Export the same marks from preview/marks.html.
        let icon: &[u8] = match access.client.as_str() {
            "codex-cli" => include_bytes!("../../marks/codex.png"),
            "claude-code" => include_bytes!("../../marks/claude-code.png"),
            "opencode" => include_bytes!("../../marks/opencode.png"),
            _ => &[],
        };
        let color = self.profiles.color(grant.profile_id).rgb();
        let database = &connection.fields.database;
        let connection = std::ffi::CString::new(connection.fields.name.as_str()).map_err(|_| ())?;
        let tag = self.profiles.tag(grant.profile_id);
        let tag = std::ffi::CString::new(tag.map_or("", |t| t.name.as_str())).map_err(|_| ())?;
        let protected = self.profiles.read_only(grant.profile_id);
        let question =
            std::ffi::CString::new(format!("Allow {} to use {database} on", access.name()))
                .map_err(|_| ())?;
        let (tx, answer) = mpsc::channel();
        #[cfg(feature = "proof")]
        let capture = std::ffi::CString::new(
            self.root
                .join(format!(
                    "alert-{}.tiff",
                    if access.client == "claude-code" {
                        "14"
                    } else if connection.as_bytes() == b"Billing" {
                        "08"
                    } else {
                        "13"
                    }
                ))
                .as_os_str()
                .as_encoded_bytes(),
        )
        .map_err(|_| ())?;
        self.access.prompt = Some(Prompt {
            grant,
            name,
            answer,
            stale: false,
        });
        std::thread::spawn(move || {
            unsafe extern "C" {
                fn ask_access(
                    question: *const libc::c_char,
                    connection: *const libc::c_char,
                    color: u32,
                    tag: *const libc::c_char,
                    protected: bool,
                    icon: *const u8,
                    len: usize,
                    capture: *const libc::c_char,
                ) -> bool;
            }
            #[cfg(feature = "proof")]
            let path = capture.as_ptr();
            #[cfg(not(feature = "proof"))]
            let path = std::ptr::null();
            let allowed = unsafe {
                ask_access(
                    question.as_ptr(),
                    connection.as_ptr(),
                    color,
                    tag.as_ptr(),
                    protected,
                    icon.as_ptr(),
                    icon.len(),
                    path,
                )
            };
            let _ = tx.send(allowed);
        });
        Ok(())
    }

    fn collect_metadata(&mut self, now: Instant) -> Result<(), ()> {
        let lease = self.service()?.authority().ok_or(())?.0;
        while let Some(i) = self
            .access
            .collections
            .iter()
            .position(|job| job.worker.is_finished())
        {
            let Collection {
                lease: owner,
                route,
                key,
                mut input,
                worker,
            } = self.access.collections.swap_remove(i);
            let (state, data) = Opening::metadata(now, worker.join().unwrap_or(Err(())));
            let current = !self.access.rejected(key)
                && self.profiles.edit_id(key.0) == Some(key.1)
                && self
                    .profiles
                    .revision(key.0)
                    .is_some_and(|revision| self.access.route_id(key.0, revision) == route);
            // A rejected login stays rejected across a service restart. An old answer
            // cannot establish readiness for the new owner or a different edit.
            if current && route.is_none() && (owner == lease || matches!(state, Opening::Rejected))
            {
                self.access.openings.insert(key, state);
            }
            if owner != lease {
                continue;
            }
            if current {
                input["result"] = data;
            }
            self.service()?.call(input)?;
        }
        if self.access.collections.len() >= 4 {
            return Ok(());
        }
        let mut checking: Vec<_> = self
            .access
            .openings
            .iter()
            .filter_map(|(&(id, _), state)| matches!(state, Opening::Checking(..)).then_some(id))
            .collect();
        // Even a revision with no commands must wait for the previous
        // revision's listener to close before sending credentials.
        checking.extend(self.access.closing());
        checking.extend(
            self.profiles
                .configured()
                .filter_map(|(id, rev)| self.access.route_id(id, rev).is_none().then_some(id)),
        );
        let job = self
            .service()?
            .call(json!({"command":"collect","checking":checking}))?;
        if job == json!({}) {
            return Ok(());
        }
        let profile: Uuid = serde_json::from_value(job["profileId"].clone()).map_err(|_| ())?;
        let revision: Uuid =
            serde_json::from_value(job["destinationRevision"].clone()).map_err(|_| ())?;
        let batch: Uuid = serde_json::from_value(job["batch"].clone()).map_err(|_| ())?;
        let input = json!({"command":"collected","profileId":profile,"destinationRevision":revision,"batch":batch,"result":null});
        let structure = job["structure"].as_bool().ok_or(())?;
        let Some(conn) = self.access.connection(&self.profiles, profile, revision) else {
            self.service()?.call(input)?;
            return Ok(());
        };
        let key = (profile, self.profiles.edit_id(profile).ok_or(())?);
        if self.access.next_probe(key, now).is_none() {
            self.service()?.call(input)?;
            return Ok(());
        };
        if structure && !self.profiles.shares_schema(profile)
            || self.access.collections.iter().any(|c| {
                c.input["profileId"] == job["profileId"]
                    && c.input["destinationRevision"] == job["destinationRevision"]
            })
        {
            self.service()?.call(input)?;
            return Ok(());
        }
        let probes = self.probes.clone();
        self.access.collections.push(Collection {
            route: self.access.route_id(profile, revision),
            lease,
            key,
            input,
            worker: std::thread::spawn(move || probes.probe(conn, json!(structure))),
        });
        Ok(())
    }

    fn current_grants(&mut self) -> Result<Vec<Grant>, ()> {
        let grants = self.grants()?.into_iter().map(serde_json::from_value);
        grants.collect::<Result<_, _>>().map_err(|_| ())
    }

    pub(super) fn refresh(&mut self) -> Result<(), ()> {
        let now = Instant::now();
        self.access.collect(now);
        for key @ (id, revision) in self.access.returning.clone() {
            if self.profiles.revision(id) != Some(revision) {
                self.access.returning.remove(&key);
            } else if !self.reviews.running_on(id) {
                let name = self.profiles.default_database(id).ok_or(())?.to_owned();
                if self.activate(id, revision, name, None)?["ok"] == true {
                    self.access.returning.remove(&key);
                }
            }
        }
        let mut grants = self.current_grants()?;
        if let Some(prompt) = self.access.prompt.take() {
            match prompt.answer.try_recv() {
                Ok(allowed)
                    if prompt.current(
                        &grants,
                        self.profiles.label(prompt.grant.profile_id).as_deref(),
                    ) =>
                {
                    let decision = if allowed { "allow" } else { "decline" };
                    self.service()?.call(json!({"command":"decide","generation":prompt.grant.generation,"decision":decision}))?;
                    self.reviews.changed = true;
                    grants = self.current_grants()?;
                }
                Err(TryRecvError::Empty) => self.access.prompt = Some(prompt),
                _ => (),
            }
        }
        self.refresh_routes(&grants)?;
        self.collect_metadata(now)?;
        for (id, revision) in self.access.manual.clone() {
            if let (Some(edit), Some(conn)) = (
                self.profiles.edit_id(id),
                self.profiles.current(id, revision),
            ) {
                if self.access.rejected((id, edit)) {
                    self.access.manual.remove(&(id, revision));
                    self.access.pause_window(id);
                    continue;
                }
                let probes = self.probes.clone();
                self.access.open((id, edit), now, || {
                    let conn = conn.clone();
                    std::thread::spawn(move || probes.test(conn))
                });
            }
        }
        for grant in grants {
            if grant.pending != 1 {
                continue;
            }
            if grant.allowed != 1 {
                if self.access.prompt.is_none() {
                    self.ask(grant)?;
                }
                continue;
            }
            if self.profiles.setup(grant.profile_id).is_some()
                || self.access.closing().any(|id| id == grant.profile_id)
            {
                continue;
            }
            // One disposable readiness probe per destination, even when multiple
            // sessions are waiting. This cannot hand an agent statement to libpq.
            let id = grant.profile_id;
            let key = (id, self.profiles.edit_id(id).ok_or(())?);
            let conn = self
                .profiles
                .current(id, grant.destination_revision)
                .ok_or(())?;
            self.access.open(key, now, || {
                let conn = conn.clone();
                let probes = self.probes.clone();
                std::thread::spawn(move || probes.test(conn))
            });
        }
        self.access.openings.retain(|key, state| match state {
            Opening::Checking(..) => true,
            _ => self.profiles.edit_id(key.0) == Some(key.1),
        });
        self.check_connections(now)
    }

    fn snapshot(&mut self) -> Result<Value, ()> {
        let roster = self.service()?.call(json!({"command":"roster"}))?;
        let sessions = roster["sessions"].as_array().ok_or(())?;
        let mut grants = self.retained_grants()?;
        for grant in &mut grants {
            let profile = Uuid::deserialize(&grant["profileId"]).map_err(|_| ())?;
            let revision = Uuid::deserialize(&grant["destinationRevision"]).map_err(|_| ())?;
            if self.profiles.revision(profile) != Some(revision) {
                grant["database"] = json!(self.profiles.database(profile, revision).ok_or(())?);
            }
        }
        let mut agents = Vec::new();
        for access in self.profiles.registry().registrations.values() {
            let id = json!(access.id);
            let active: Vec<_> = sessions
                .iter()
                .filter(|s| s["registrationId"] == id)
                .collect();
            let (allowed, inactive): (Vec<_>, Vec<_>) = grants
                .iter()
                .filter(|g| g["allowed"] == 1 && g["registrationId"] == id)
                .partition(|g| g["database"].is_null());
            agents.push(json!({"id":id,"name":access.name(),"client":access.client,"ask":access.ask,"sessions":active,"allowed":allowed,"inactive":inactive}));
        }
        agents.sort_by_key(|a| match a["client"].as_str() {
            Some("codex-cli") => 0,
            Some("claude" | "claude-code") => 1,
            Some("opencode") => 2,
            _ => 3,
        });
        let lost: Vec<_> = self
            .access
            .openings
            .iter()
            .filter(|(key, _)| self.access.pending.contains(key))
            .filter_map(|((id, _), state)| {
                let seconds = match state {
                    Opening::Lost(at, _) => at
                        .saturating_duration_since(Instant::now())
                        .as_secs_f64()
                        .ceil() as u64,
                    Opening::Checking(_, ProbeKind::Retry(_)) => 0,
                    Opening::Rejected | Opening::Checking(_, ProbeKind::Rejected) => {
                        return Some(json!({"id":id,"seconds":null}));
                    }
                    _ => return None,
                };
                Some(json!({"id":id,"seconds":seconds}))
            })
            .collect();
        let modes = self.connection_modes(&roster)?;
        let mut reviews = self.reviews.snapshot();
        let routes = self.access.snapshot(&mut reviews);
        let mut reply = json!({"agents":agents,"modes":modes,"drafts":roster["drafts"],"lost":lost,"ready":self.access.ready().collect::<Vec<_>>(),"reviews":reviews,"routes":routes,"automatic":self.armed.keys().collect::<Vec<_>>()});
        // The cards come first in `reviews`, before the requests waiting for a connection.
        let rows = reply["reviews"].as_array_mut().ok_or(())?;
        grants.retain(|grant| grant["database"].is_null());
        for (row, judging) in rows.iter_mut().zip(self.judging(&grants)) {
            if let Some(source) = judging {
                row["judging"] = source;
            }
        }
        Ok(reply)
    }

    pub(super) fn access_command(&mut self, body: &Value) -> Option<Result<Value, ()>> {
        // A hidden window reads for itself. Nobody looks at the connections.
        if body == &json!({"action":"accesses","hidden":true}) {
            return Some(self.snapshot());
        }
        if body == &json!({"action":"accesses"}) {
            if !self.access.watched() {
                // Checks of the connections wait for someone to look.
                self.wake();
            }
            self.access.watched = Some(Instant::now());
            return Some(self.snapshot());
        }
        let action = body["action"].as_str()?;
        if matches!(action, "mode" | "connect" | "disconnect" | "dismissSchema") {
            return Some(self.connection_command(body));
        }
        if !matches!(action, "withdraw" | "revoke") {
            return None;
        }
        Some((|| {
            let id: Uuid = serde_json::from_value(body["id"].clone()).map_err(|_| ())?;
            if body != &json!({"action":action,"id":id}) {
                return Err(());
            }
            let mut registry = self.profiles.registry().clone();
            if action == "withdraw" {
                if !self
                    .retained_grants()?
                    .iter()
                    .any(|g| g["generation"] == json!(id) && g["allowed"] == 1)
                {
                    return Err(());
                }
                registry.withdrawing.insert(id);
            } else {
                if !registry.registrations.values().any(|r| r.id == id) {
                    return Err(());
                }
                registry.revoking.insert(id);
            }
            self.profiles.save_registry(registry)?;
            self.reconcile()?;
            self.snapshot()
        })())
    }
}

#[test]
fn probes_survive_ticket_churn_and_stop_on_rejected_credentials() {
    let mut access = Access::default();
    let now = Instant::now();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let (release, wait) = mpsc::channel();
    access.open(key, now, || {
        std::thread::spawn(move || {
            wait.recv().unwrap();
            Err(Cause::Login)
        })
    });
    access.reset();
    access.collect(now);
    access.open(key, now, || panic!("duplicate probe"));
    release.send(()).unwrap();
    while let Some(Opening::Checking(worker, _)) = access.openings.get(&key) {
        if worker.is_finished() {
            access.collect(now);
        } else {
            std::thread::yield_now();
        }
    }
    assert!(matches!(access.openings.get(&key), Some(Opening::Rejected)));
    assert_eq!(access.next_probe(key, now + Duration::from_secs(600)), None);
    access.reset();
    access.open(key, now + Duration::from_secs(600), || {
        panic!("credential retry")
    });
    for _ in 0..4 {
        access.open((key.0, Uuid::new_v4()), now, || {
            std::thread::spawn(|| Err(Cause::Unknown))
        });
    }
    access.open((key.0, Uuid::new_v4()), now, || panic!("fifth worker"));
    access.shutdown();
}

#[test]
fn a_catalog_rejection_survives_a_concurrent_readiness_result() {
    let mut access = Access::default();
    let now = Instant::now();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    access.open(key, now, || std::thread::spawn(|| Ok(())));
    access.reject(key);
    assert!(access.rejected(key));
    while matches!(access.openings.get(&key), Some(Opening::Checking(..))) {
        access.collect(now);
        std::thread::yield_now();
    }
    assert!(access.rejected(key));
    assert_eq!(access.next_probe(key, now), None);
    assert_eq!(access.ready().count(), 0);
}

#[test]
fn metadata_and_readiness_share_rejections_and_three_second_retries_per_edit() {
    let mut access = Access::default();
    let now = Instant::now();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let (state, data) = Opening::metadata(now, Ok(Value::Bool(false)));
    assert!(matches!(state, Opening::Ready));
    assert_eq!(data, Value::Null);
    access
        .openings
        .insert(key, Opening::metadata(now, Err(())).0);
    assert_eq!(access.next_probe(key, now), None);
    let retry = now + Duration::from_secs(3);
    assert_eq!(
        access.next_probe(key, retry),
        Some(ProbeKind::Retry(Cause::Unknown))
    );
    let before = access.openings[&key].retry_cause();
    access.open(key, retry, || std::thread::spawn(|| Ok(())));
    assert_eq!(access.openings[&key].retry_cause(), before);
    access.shutdown();
    access
        .openings
        .insert(key, Opening::metadata(now, Ok(Value::Null)).0);
    access.reset();
    access.open(key, now + Duration::from_secs(600), || {
        panic!("retried rejected login")
    });
    assert_eq!(access.next_probe(key, now), None);
    assert_eq!(
        access.next_probe((key.0, Uuid::new_v4()), now),
        Some(ProbeKind::First)
    );
}

#[test]
fn no_answer_survives_rename_withdrawal_or_replacement() {
    let mut grant = Grant {
        profile_id: Uuid::new_v4(),
        destination_revision: Uuid::new_v4(),
        registration_id: Uuid::new_v4(),
        generation: Uuid::new_v4(),
        allowed: 0,
        pending: 1,
        metadata_until: None,
        metadata_expired: None,
    };
    let mut prompt = Prompt {
        grant: grant.clone(),
        name: "Billing".into(),
        answer: mpsc::channel().1,
        stale: false,
    };
    assert!(prompt.current(&[grant.clone()], Some("Billing")));
    assert!(!prompt.current(&[], Some("Billing")));
    assert!(!prompt.current(&[grant.clone()], Some("Other")));
    assert!(!prompt.current(&[grant.clone()], None));
    grant.generation = Uuid::new_v4();
    assert!(!prompt.current(&[grant], Some("Billing")));
    prompt.stale = true;
    assert!(!prompt.current(&[prompt.grant.clone()], Some("Billing")));
}
