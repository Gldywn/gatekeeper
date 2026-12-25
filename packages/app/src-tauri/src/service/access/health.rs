use super::*;

const PERIOD: Duration = Duration::from_secs(15);
pub(super) const RETRY: Duration = Duration::from_secs(3);

pub(super) struct Watch {
    revision: Uuid,
    route: Option<Uuid>,
    checked: Option<Instant>,
    failures: u8,
    cause: Option<Cause>,
    protected: Option<bool>,
    // Whether the last answer is recent enough to allow a change. A pause ends that, and so does
    // a lease that lapsed while the Mac slept.
    fresh: bool,
    // In Write or Destructive.
    armed: bool,
    probe: Option<std::thread::JoinHandle<Result<Value, ()>>>,
}

impl Watch {
    fn new(revision: Uuid, route: Option<Uuid>) -> Self {
        Self {
            revision,
            route,
            checked: None,
            failures: 0,
            cause: None,
            protected: None,
            fresh: false,
            armed: false,
            probe: None,
        }
    }

    pub(super) fn lost(&self) -> bool {
        self.failures > 3
    }

    pub(super) fn answered(&self) -> bool {
        self.probe.as_ref().is_some_and(|p| p.is_finished())
    }

    // A check that only confirms what the window shows is no news.
    pub(super) fn moving(&self, watched: bool) -> bool {
        if self.lost() {
            watched
        } else {
            self.probe.is_some() && !self.fresh
        }
    }

    fn remaining(&self, now: Instant) -> Duration {
        let delay = if self.lost() || !self.fresh && self.failures == 0 {
            RETRY
        } else {
            PERIOD
        };
        self.checked.map_or(Duration::ZERO, |at| {
            (at + delay).saturating_duration_since(now)
        })
    }

    fn result(&mut self, now: Instant, protection: Option<bool>) -> bool {
        self.checked = Some(now);
        let lost = self.lost();
        if let Some(locked) = protection {
            self.failures = 0;
            self.fresh = true;
            let old = self.protected.replace(locked);
            return old.is_some_and(|was| was != locked);
        }
        self.failures = self.failures.saturating_add(1);
        !lost && self.lost()
    }
}

impl Access {
    #[cfg(test)]
    pub(in crate::service) fn healthy(&mut self, id: Uuid, revision: Uuid) {
        let mut watch = Watch::new(revision, None);
        watch.result(Instant::now(), Some(false));
        self.watches.insert(id, watch);
    }

    fn arm(&mut self, id: Uuid, mode: &Value) {
        if let Some(watch) = self.watches.get_mut(&id) {
            watch.armed = mode != "read";
        }
    }

    // The host lapsed. Every connection is back in Read, and a check must answer again: one still
    // on its way asked before that.
    pub(in crate::service) fn distrust(&mut self) {
        for watch in self.watches.values_mut() {
            watch.fresh = false;
            watch.armed = false;
            watch.probe = None;
        }
    }

    pub(super) fn connection_status(
        &self,
        (id, edit): (Uuid, Uuid),
        revision: Uuid,
        now: Instant,
        value: &mut Value,
    ) {
        if self.catalog_rejected((id, edit), revision) {
            value["rejected"] = json!(true);
            value["cause"] = json!(Cause::Login);
            return;
        }
        if let Some(route) = self
            .routes
            .get(&(id, revision))
            .filter(|route| route.opening())
        {
            value["checking"] = json!(true);
            value["opening"] = json!(route.attempt.id);
            return;
        }
        if let Some(watch) = self.watches.get(&id) {
            if let Some(cause) = watch.cause {
                value["cause"] = json!(cause);
            }
            value["checking"] = json!(watch.probe.is_some());
            value["age"] = json!(
                watch
                    .checked
                    .map(|at| now.saturating_duration_since(at).as_secs())
            );
            value["databaseReadOnly"] =
                json!(watch.protected.filter(|locked| *locked || watch.fresh));
            if !watch.fresh && !watch.lost() && watch.failures == 0 {
                value["checking"] = json!(true);
                value["age"] = Value::Null;
            }
            value["failures"] = json!(watch.failures.min(3));
            if watch.lost() {
                value["retry"] = json!(watch.remaining(now).as_secs_f64().ceil() as u64);
            }
        } else if let Some(Opening::Lost(_, cause)) = self.openings.get(&(id, edit)) {
            value["cause"] = json!(cause);
        } else if matches!(self.openings.get(&(id, edit)), Some(Opening::Checking(..))) {
            value["checking"] = json!(true);
        }
    }

    pub(in crate::service) fn keep_current(&mut self, profiles: &Profiles) {
        self.manual
            .retain(|(id, rev)| profiles.revision(*id) == Some(*rev));
        self.watches
            .retain(|id, watch| profiles.revision(*id) == Some(watch.revision));
        // A settings edit replaces the edit ID, even when it leaves the destination intact.
        for (&id, watch) in &self.watches {
            if watch.route.is_none()
                && let Some(edit) = profiles.edit_id(id)
                && self
                    .openings
                    .iter()
                    .any(|((profile, _), state)| *profile == id && matches!(state, Opening::Ready))
            {
                self.openings.retain(|(profile, _), state| {
                    *profile != id || !matches!(state, Opening::Ready)
                });
                self.openings.insert((id, edit), Opening::Ready);
            }
        }
    }
}

impl Host {
    pub(in crate::service) fn can_write(&self, id: Uuid, revision: Uuid) -> bool {
        !self.profiles.read_only(id)
            && self.profiles.revision(id) == Some(revision)
            && self.access.ready().any(|profile| profile == id)
            && self.access.watches.get(&id).is_some_and(|watch| {
                watch.revision == revision
                    && watch.route == self.access.route_id(id, revision)
                    && watch.fresh
                    && watch.protected == Some(false)
            })
    }

    fn set_mode(
        &mut self,
        id: Uuid,
        revision: Uuid,
        mode: &str,
        expected: Option<Uuid>,
    ) -> Result<Value, ()> {
        let mut input =
            json!({"command":"mode","profileId":id,"destinationRevision":revision,"mode":mode});
        if let Some(generation) = expected {
            input["expected"] = json!(generation)
        }
        let reply = self.service().and_then(|p| p.call(input));
        if matches!(&reply, Ok(Value::Null)) && expected.is_some() {
            return Err(());
        }
        if let Ok(value) = reply
            && value["mode"] == mode
            && value["generation"].is_string()
        {
            self.access.arm(id, &value["mode"]);
            self.reviews
                .refresh_mode(id, &value["mode"], &value["generation"]);
            return Ok(value);
        }
        // Never dispatch through a child whose answer to a reduction was lost.
        self.service.take();
        Err(())
    }

    #[cfg(test)]
    pub(in crate::service) fn finish_probe(&mut self, id: Uuid, result: Result<Value, ()>) {
        let watch = self.access.watches.get_mut(&id).unwrap();
        let probe = std::thread::spawn(move || result);
        crate::opening::tests::wait(|| probe.is_finished());
        assert!(watch.probe.replace(probe).is_none());
        self.check_connections(Instant::now()).unwrap();
    }

    pub(super) fn check_connections(&mut self, now: Instant) -> Result<(), ()> {
        let connected: BTreeSet<_> = self.access.connected().collect();
        let ended: Vec<_> = self
            .access
            .watches
            .keys()
            .filter(|id| !connected.contains(id))
            .copied()
            .collect();
        for id in ended {
            let watch = self.access.watches.remove(&id).unwrap();
            if self.profiles.revision(id) == Some(watch.revision) {
                self.set_mode(id, watch.revision, "read", None)?;
            }
        }
        let mut active = self
            .access
            .watches
            .values()
            .filter(|w| w.probe.is_some())
            .count();
        for id in connected {
            let revision = self.profiles.revision(id).ok_or(())?;
            let route = self.access.route_id(id, revision);
            let edit = self.profiles.edit_id(id).ok_or(())?;
            if self.access.catalog_rejected((id, edit), revision) {
                if self.access.watches.remove(&id).is_some() {
                    self.set_mode(id, revision, "read", None)?;
                }
                continue;
            }
            let Some(conn) = self.access.connection(&self.profiles, id, revision) else {
                continue;
            };
            let held =
                self.access.watched() || self.armed.contains_key(&id) || self.reviews.holds(id);
            let watch = self
                .access
                .watches
                .entry(id)
                .or_insert_with(|| Watch::new(revision, route));
            if watch.route != route || watch.revision != revision {
                *watch = Watch::new(revision, route);
                self.set_mode(id, revision, "read", None)?;
                continue;
            }
            if watch.probe.as_ref().is_some_and(|p| p.is_finished()) {
                let value = watch.probe.take().unwrap().join().unwrap_or(Err(()));
                watch.cause = value.as_ref().ok().and_then(|v| Cause::deserialize(v).ok());
                if watch.cause == Some(Cause::Login) {
                    self.access.reject_catalog((id, edit), revision);
                    self.access.watches.remove(&id);
                    self.set_mode(id, revision, "read", None)?;
                } else if watch.result(now, value.ok().and_then(|v| v["readOnly"].as_bool())) {
                    self.set_mode(id, revision, "read", None)?;
                }
            } else if watch.probe.is_none() && !(held || watch.armed || watch.lost()) {
                // Nobody looks at this connection and nothing can run on it alone.
                watch.fresh = false;
            } else if watch.probe.is_none() && watch.remaining(now).is_zero() && active < 4 {
                let probes = self.probes.clone();
                watch.probe = Some(std::thread::spawn(move || {
                    probes.probe(conn, json!("health"))
                }));
                active += 1;
            }
        }
        Ok(())
    }

    pub(super) fn connection_modes(&mut self, roster: &Value) -> Result<Value, ()> {
        let mut modes = roster["modes"].clone();
        let now = Instant::now();
        for value in modes.as_array_mut().ok_or(())? {
            let id: Uuid = serde_json::from_value(value["profileId"].clone()).map_err(|_| ())?;
            self.access.arm(id, &value["mode"]);
            self.reviews
                .refresh_mode(id, &value["mode"], &value["generation"]);
            let revision = self.profiles.revision(id).ok_or(())?;
            let edit = self.profiles.edit_id(id).ok_or(())?;
            self.access
                .connection_status((id, edit), revision, now, value);
        }
        Ok(modes)
    }

    pub(super) fn connection_command(&mut self, body: &Value) -> Result<Value, ()> {
        let id: Uuid = serde_json::from_value(body["profileId"].clone()).map_err(|_| ())?;
        let revision = self.profiles.revision(id).ok_or(())?;
        let edit = self.profiles.edit_id(id).ok_or(())?;
        let conn = self.profiles.current(id, revision).ok_or(())?;
        if body["destinationRevision"] != json!(revision) {
            return Err(());
        }
        match body["action"].as_str() {
            Some("mode") => {
                let mode = body["mode"].as_str().ok_or(())?;
                if mode == "read" {
                    return self.set_mode(id, revision, mode, None);
                }
                let expected = serde_json::from_value(body["expected"].clone()).map_err(|_| ())?;
                if !matches!(mode, "write" | "destructive")
                    || !self.can_write(id, revision)
                    || (mode == "destructive" && body["challenge"] != conn.fields.database)
                {
                    return Err(());
                }
                return self.set_mode(id, revision, mode, Some(expected));
            }
            Some("dismissSchema") => {
                let response = self.service()?.call(json!({"command":"dismissSchema","profileId":id,"destinationRevision":revision}))?;
                if response != json!({}) {
                    return Err(());
                }
            }
            Some("connect") => {
                if self.profiles.setup(id).is_some() {
                    self.connect_route((id, revision))?;
                } else {
                    if self.access.rejected((id, edit)) {
                        return Err(());
                    }
                    self.access.manual.insert((id, revision));
                }
            }
            Some("disconnect") => {
                if let Some(route) = self.access.route_id(id, revision) {
                    return self.route_action("disconnect", route);
                }
                if self.profiles.setup(id).is_some() {
                    return Err(());
                }
                self.access.manual.remove(&(id, revision));
                self.access.watches.remove(&id);
                self.access.openings.remove(&(id, edit));
                self.access.collections.retain(|job| job.key.0 != id);
                self.reviews.retire(id);
                if self.service().and_then(|p| p.call(json!({"command":"opening","profileId":id,"destinationRevision":revision,"end":"cancelled"}))).ok() != Some(json!({})) {
                    self.service.take();
                    return Err(())
                }
            }
            _ => return Err(()),
        }
        Ok(Value::Null)
    }
}

#[test]
fn three_failures_warn_before_loss_and_a_retry_starts_in_read() {
    let now = Instant::now();
    let mut watch = Watch::new(Uuid::new_v4(), None);
    assert!(!watch.result(now, Some(false)));
    for failures in 1..=3 {
        assert!(!watch.result(now, None));
        assert_eq!(watch.failures, failures);
        assert_eq!(watch.remaining(now), PERIOD);
    }
    assert!(watch.result(now, None));
    for elapsed in 0..=3 {
        assert_eq!(
            watch
                .remaining(now + Duration::from_secs(elapsed))
                .as_secs(),
            3 - elapsed
        );
    }
    assert!(!watch.result(now, Some(false)));
    assert_eq!(watch.failures, 0);
    assert!(watch.result(now, Some(true)));
}
