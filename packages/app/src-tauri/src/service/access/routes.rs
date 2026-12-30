use super::*;
use crate::{
    connection::Connection,
    opening::{Attempt, Failure, Stage},
};

#[derive(PartialEq)]
enum Admission {
    Waiting,
    Manual,
    Open,
    Cancelling,
    Closing,
    Failed,
}

pub(super) struct Route {
    pub(super) attempt: Attempt,
    admission: Admission,
    waiting: Vec<Value>,
    metadata: BTreeMap<Uuid, u64>,
    catalog_rejection: Option<Uuid>,
}

impl Route {
    pub(super) fn switched(&mut self) {
        self.waiting.clear();
        self.metadata.clear();
        self.catalog_rejection = None;
    }

    // Metadata calls end after one wait. Only the same live grant can
    // keep the opening alive after that timeout, never a departed SQL ticket.
    fn keep_after_timeout(&self, grants: &[Grant]) -> bool {
        self.waiting.is_empty()
            && grants.iter().any(|g| {
                g.allowed == 1
                    && self
                        .metadata
                        .get(&g.generation)
                        .is_some_and(|deadline| g.metadata_expired >= Some(*deadline))
            })
    }

    pub(super) fn close(&mut self) {
        self.waiting.clear();
        self.admission = Admission::Closing;
        self.attempt.clear_output();
    }

    fn settled(&mut self, reply: Value, end: &str) -> bool {
        if reply != json!({}) {
            return false;
        }
        self.waiting.clear();
        self.admission = if end == "failed" {
            Admission::Failed
        } else {
            Admission::Closing
        };
        true
    }

    fn closing(&self) -> bool {
        matches!(self.admission, Admission::Closing | Admission::Cancelling)
    }

    pub(super) fn opening(&self) -> bool {
        matches!(self.admission, Admission::Waiting | Admission::Manual)
            && !matches!(
                self.attempt.state.lock().unwrap().stage,
                Stage::Failed(_) | Stage::Cancelled
            )
    }

    // An open or failed route stays as it is until someone acts, except that a listener can end
    // under an open one.
    pub(super) fn moving(&self) -> bool {
        match self.admission {
            Admission::Failed => false,
            Admission::Open => !self.ready(),
            _ => true,
        }
    }

    pub(super) fn ready(&self) -> bool {
        self.admission == Admission::Open && self.attempt.state.lock().unwrap().ready()
    }
}

#[test]
fn routes_require_admission_and_close_before_reaping() {
    use crate::opening::tests::{fixture, setup, wait};
    let (root, conn) = fixture();
    let mut profiles = Profiles::open(&root, Uuid::new_v4()).unwrap();
    let saved = profiles
        .prepare(
            &json!({"action":"save","fields":conn.fields,
        "password":conn.password,"readOnly":true,"confirmed":false}),
            |_| false,
        )
        .unwrap()
        .finish(|_| panic!());
    let profile = serde_json::from_value(saved["profiles"][0]["profileId"].clone()).unwrap();
    let plain = profiles.revision(profile).unwrap();
    let commands = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root, commands, conn, |_| Ok(()));
    let key = (profile, Uuid::new_v4());
    let id = attempt.id;
    let mut access = Access::default();
    access.routes.insert(
        key,
        Route {
            attempt,
            admission: Admission::Waiting,
            waiting: vec![json!({"id":"ticket"})],
            metadata: BTreeMap::new(),
            catalog_rejection: None,
        },
    );
    let edit = (profile, profiles.edit_id(profile).unwrap());
    let status = |access: &Access| {
        let mut mode = json!({});
        access.connection_status(edit, key.1, Instant::now(), &mut mode);
        mode
    };
    assert_eq!(status(&access), json!({"checking":true,"opening":id}));
    wait(|| access.routes[&key].attempt.state.lock().unwrap().ready());
    assert_eq!(access.ready().count(), 0);
    let mut waiting = vec![];
    assert_eq!(
        access.snapshot(&mut waiting)[0]["phase"]["state"],
        "connecting"
    );
    assert_eq!(waiting.len(), 1);
    let mut grant = Grant {
        registration_id: Uuid::new_v4(),
        profile_id: profile,
        destination_revision: key.1,
        generation: Uuid::new_v4(),
        allowed: 1,
        pending: 0,
        metadata_until: None,
        metadata_expired: Some(25000),
    };
    let route = access.routes.get_mut(&key).unwrap();
    route.metadata.insert(grant.generation, 25000);
    let keep = |route: &Route, grant: &Grant| route.keep_after_timeout(std::slice::from_ref(grant));
    assert!(!keep(route, &grant));
    route.waiting.clear();
    grant.metadata_expired = None;
    assert!(!keep(route, &grant));
    grant.metadata_expired = Some(24000);
    assert!(!keep(route, &grant));
    grant.metadata_expired = Some(25000);
    assert!(keep(route, &grant));
    grant.allowed = 0;
    assert!(!keep(route, &grant));
    grant.allowed = 1;
    grant.generation = Uuid::new_v4();
    assert!(!keep(route, &grant));
    route.admission = Admission::Open;
    assert_eq!(access.route_id(key.0, key.1), Some(id));
    assert_eq!(status(&access), json!({}));
    access.reject_catalog(edit, key.1);
    assert!(access.catalog_rejected(edit, key.1));
    assert_eq!(status(&access), json!({"rejected":true,"cause":"login"}));
    assert!(!access.catalog_rejected((profile, Uuid::new_v4()), key.1));
    assert_eq!(access.probe_delay(edit, Instant::now()), Some(0));
    assert_eq!(access.route_id(key.0, Uuid::new_v4()), None);
    let route = access.routes.get_mut(&key).unwrap();
    route.close();
    route.admission = Admission::Cancelling;
    assert!(!route.settled(Value::Null, "cancelled"));
    access.reap(&review::Reviews::default());
    assert!(access.routes[&key].admission == Admission::Cancelling);
    assert!(
        access
            .routes
            .get_mut(&key)
            .unwrap()
            .settled(json!({}), "cancelled")
    );
    access.reap(&review::Reviews::with_read(profile));
    assert!(access.routes[&key].attempt.state.lock().unwrap().ready());
    assert_eq!(access.closing().collect::<Vec<_>>(), vec![profile]);
    assert!(access.connection(&profiles, profile, plain).is_none());
    assert_eq!(access.ready().count(), 0);
    assert!(access.snapshot(&mut vec![]).is_empty());
    assert!(!access.routes[&key].attempt.finished());
    wait(|| {
        access.reap(&review::Reviews::default());
        access.routes.is_empty()
    });
    assert!(access.connection(&profiles, profile, plain).is_some());
    assert!(!access.catalog_rejected(edit, key.1));
}

#[test]
fn a_new_test_must_wait_for_the_previous_listener_to_stop() {
    use crate::opening::tests::{fixture, setup, wait};
    let (root, conn) = fixture();
    let commands = setup(&[(
        r#"FIXTURE_KIND=slow exec "$HOME/helper" --ignored --exact opening::tests::helper --nocapture"#,
        true,
    )]);
    let mut access = Access {
        draft: Some(Attempt::start(root.clone(), commands, conn, |_| panic!())),
        ..Access::default()
    };
    let file = root.join("fixture home/slow");
    wait(|| file.exists());
    let addr = std::fs::read_to_string(file).unwrap();
    assert!(std::net::TcpStream::connect(&addr).is_ok());
    access.stop_test();
    assert!(access.test_stopping());
    wait(|| !access.test_stopping());
    assert!(std::net::TcpStream::connect(&addr).is_err());
}

impl Attempt {
    pub(in crate::service) fn view(&self, accepted: bool, settled: bool) -> Value {
        let state = self.state.lock().unwrap();
        let phase = match state.stage {
            Stage::Running(number) => json!({"state":"running","number":number,"total":self.total}),
            Stage::Waiting => json!({"state":"waiting"}),
            Stage::Checking => json!({"state":"checking"}),
            Stage::Ready => json!({"state":if accepted {"ready"}else{"connecting"}}),
            Stage::Failed(_) if !settled => return Value::Null,
            Stage::Failed(failure) => match failure {
                Failure::Unsupported => json!({"state":"unsupported"}),
                Failure::Command(number) => json!({"state":"command","number":number}),
                Failure::Taken => json!({"state":"taken"}),
                Failure::Timeout => json!({"state":"timeout","cause":Cause::Unreachable}),
                Failure::Probe(cause, local) => {
                    json!({"state":"connection","cause":cause,"local":local})
                }
                Failure::Connection => json!({"state":"connection"}),
            },
            Stage::Cancelled => Value::Null,
        };
        json!({"attempt":self.id,"hasOutput":state.has_output(),"phase":phase})
    }
}

impl Access {
    // A setup route owns its login. A refusal on this attempt must not
    // block metadata or follow the profile into the next connection.
    pub(in crate::service) fn catalog_rejected(&self, key: (Uuid, Uuid), revision: Uuid) -> bool {
        match self.routes.get(&(key.0, revision)) {
            Some(route) => route.catalog_rejection == Some(key.1),
            None => self.rejected(key),
        }
    }

    pub(in crate::service) fn reject_catalog(&mut self, key: (Uuid, Uuid), revision: Uuid) {
        self.manual.remove(&(key.0, revision));
        self.pause_window(key.0);
        match self.routes.get_mut(&(key.0, revision)) {
            Some(route) => route.catalog_rejection = Some(key.1),
            None => self.reject(key),
        }
    }

    pub(in crate::service) fn test_stopping(&self) -> bool {
        self.stopping.iter().any(|test| !test.finished())
    }

    pub(in crate::service) fn stop_test(&mut self) {
        self.trial = None;
        if let Some(test) = self.draft.take() {
            test.cancel();
            self.stopping.push(test);
        }
    }

    pub(in crate::service) fn reap(&mut self, reviews: &review::Reviews) {
        self.stopping.retain(|test| !test.finished());
        self.routes.retain(|&(id, _), route| {
            if route.admission != Admission::Closing || reviews.running_on(id) {
                return true;
            }
            route.attempt.cancel();
            !route.attempt.finished()
        });
    }

    pub(in crate::service) fn closing(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.routes
            .iter()
            .filter_map(|(&(id, _), route)| route.closing().then_some(id))
            .chain(self.returning.iter().map(|(id, _)| *id))
    }

    pub(in crate::service) fn connection(
        &self,
        profiles: &Profiles,
        id: Uuid,
        revision: Uuid,
    ) -> Option<Connection> {
        if self.closing().any(|blocked| blocked == id) {
            return None;
        }
        let conn = profiles.current(id, revision)?;
        if profiles.setup(id).is_none() {
            return Some(conn);
        }
        let route = self.routes.get(&(id, revision))?;
        if route.admission != Admission::Open {
            return None;
        }
        route.attempt.state.lock().unwrap().route(conn)
    }

    pub(in crate::service) fn route_id(&self, id: Uuid, revision: Uuid) -> Option<Uuid> {
        Some(
            self.routes
                .get(&(id, revision))
                .filter(|r| r.ready())?
                .attempt
                .id,
        )
    }

    pub(in crate::service) fn dismiss_failure(&mut self, profile: Uuid) {
        for (&(id, _), route) in &mut self.routes {
            if id == profile && route.admission == Admission::Failed {
                route.close();
            }
        }
    }

    pub(in crate::service) fn clear_output(&self) {
        for attempt in self
            .routes
            .values()
            .map(|r| &r.attempt)
            .chain(self.draft.iter())
        {
            attempt.clear_output();
        }
    }

    pub(super) fn snapshot<'a>(&'a self, reviews: &mut Vec<&'a Value>) -> Vec<Value> {
        self.routes
            .iter()
            .filter_map(|(&(id, revision), route)| {
                if route.closing() {
                    return None;
                }
                for item in &route.waiting {
                    if !reviews.iter().any(|r| r["id"] == item["id"]) {
                        reviews.push(item);
                    }
                }
                // The worker can fail between grant refreshes. Do not offer
                // Retry until the service has settled unsent requests.
                let mut view = route.attempt.view(
                    route.admission == Admission::Open,
                    route.admission == Admission::Failed,
                );
                if view.is_null() {
                    return None;
                }
                view["id"] = json!(id);
                view["revision"] = json!(revision);
                Some(view)
            })
            .collect()
    }
}

impl Host {
    fn end_waiters(&mut self, key @ (id, revision): (Uuid, Uuid), end: &str) -> Result<(), ()> {
        let reply = self.service()?.call(
            json!({"command":"opening","profileId":id,"destinationRevision":revision,"end":end}),
        )?;
        // A lease can expire between heartbeat and settlement. Keep admission
        // closed and repeat only the settlement after reattachment.
        if self
            .access
            .routes
            .get_mut(&key)
            .ok_or(())?
            .settled(reply, end)
        {
            self.access.watches.remove(&id);
            self.reviews.retire(id);
        }
        Ok(())
    }

    fn waiters(&mut self, (id, revision): (Uuid, Uuid)) -> Result<(Vec<Value>, bool), ()> {
        let mut input = json!({"command":"opening","profileId":id,"destinationRevision":revision});
        let mut waiting = vec![];
        loop {
            let page = self.service()?.call(input.clone())?;
            for item in page["pending"].as_array().ok_or(())? {
                let Some(agent) = self
                    .profiles
                    .registry()
                    .registrations
                    .values()
                    .find(|r| json!(r.id) == item["registrationId"])
                else {
                    continue;
                };
                if item["state"] == "leased" {
                    continue;
                }
                waiting.push(json!({"id":item["id"],"waiting":true,"reference":item["id"],
                    "profileId":id,"destinationRevision":revision,"intent":item["intent"],
                    "sql":"","createdAt":item["createdAt"],"expiresAt":item["expiresAt"],
                    "sessionId":item["sessionId"],"session":{"sessionId":item["sessionId"],
                    "sessionLabel":item["sessionLabel"],"project":agent.name(),"harness":agent.client,"harnessVersion":null}}));
            }
            let Some(after) = page["next"].as_str() else {
                return Ok((waiting, page["metadata"] == true));
            };
            input["after"] = json!(after);
        }
    }

    pub(in crate::service) fn window_access(&self, id: Uuid) -> Result<Value, ()> {
        let revision = self.profiles.revision(id).ok_or(())?;
        let edit = self.profiles.edit_id(id).ok_or(())?;
        let access = &self.access;
        let key = (id, revision);
        let route = access.routes.get(&key);
        let attempt = access.route_id(id, revision);
        let intent = access.window.get(&id);
        let needs = if access.catalog_rejected((id, edit), revision)
            || route.is_some_and(|r| {
                matches!(
                    r.attempt.state.lock().unwrap().stage,
                    Stage::Failed(Failure::Probe(Cause::Login, _))
                )
            }) {
            Some("edit")
        } else if access.closing().any(|blocked| blocked == id) {
            Some("closing")
        } else if access.watches.get(&id).is_some_and(health::Watch::lost)
            || (access.pending.contains(&(id, edit))
                && matches!(access.openings.get(&(id, edit)), Some(Opening::Lost(..))))
        {
            Some("retry")
        } else if route.is_some_and(Route::moving)
            || matches!(
                access.openings.get(&(id, edit)),
                Some(Opening::Checking(..))
            )
            || (access.manual.contains(&key) && !access.connected().any(|p| p == id))
        {
            Some("opening")
        } else if intent.is_some_and(|(_, paused)| *paused)
            || (attempt.is_none() && self.profiles.setup(id).is_some())
        {
            Some("connect")
        } else {
            None
        };
        let mut window = json!({"editId":edit,"activation":self.profiles.activation(id),
            "attempt":attempt,"intent":intent.map(|(token, _)|token),"needs":needs});
        if needs == Some("retry") {
            window["cause"] = match access.openings.get(&(id, edit)) {
                Some(Opening::Lost(_, cause)) => json!(cause),
                _ => json!(access.watches.get(&id).and_then(|watch| watch.cause)),
            };
        }
        Ok(window)
    }

    pub(super) fn connect_route(&mut self, key: (Uuid, Uuid)) -> Result<(), ()> {
        if self.access.closing().any(|id| id == key.0) {
            return Err(());
        }
        if let Some(route) = self.access.routes.get_mut(&key) {
            if route.admission == Admission::Waiting {
                route.admission = Admission::Manual;
                return Ok(());
            }
            let attempt = route.attempt.id;
            return self.route_action("retry", attempt).map(|_| ());
        }
        self.launch_route(key, Admission::Manual, vec![], BTreeMap::new())
    }

    fn launch_route(
        &mut self,
        key: (Uuid, Uuid),
        admission: Admission,
        waiting: Vec<Value>,
        metadata: BTreeMap<Uuid, u64>,
    ) -> Result<(), ()> {
        let (id, revision) = key;
        let conn = self.profiles.current(id, revision).ok_or(())?;
        let commands = self.profiles.setup(id).ok_or(())?.clone();
        self.access.routes.remove(&key);
        let attempt = Attempt::launch(self.root.clone(), commands, conn, None);
        self.access.routes.insert(
            key,
            Route {
                attempt,
                admission,
                waiting,
                metadata,
                catalog_rejection: None,
            },
        );
        Ok(())
    }

    pub(super) fn refresh_routes(&mut self, grants: &[Grant]) -> Result<(), ()> {
        let configured: Vec<_> = self.profiles.configured().collect();
        for key @ (id, revision) in configured {
            if self
                .access
                .routes
                .get(&key)
                .is_some_and(|route| route.admission == Admission::Cancelling)
            {
                self.end_waiters(key, "cancelled")?;
                continue;
            }
            if self.access.closing().any(|blocked| blocked == id) {
                continue;
            }
            if let Some(route) = self.access.routes.get(&key) {
                let stage = route.attempt.state.lock().unwrap().stage;
                if route.admission != Admission::Failed && matches!(stage, Stage::Failed(_)) {
                    if !route.attempt.finished() {
                        continue;
                    }
                    self.end_waiters(key, "failed")?;
                    continue;
                }
                if route.admission == Admission::Open && route.waiting.is_empty() {
                    continue;
                }
            }
            let eligible = || {
                grants.iter().filter(|g| {
                    g.profile_id == id && g.destination_revision == revision && g.allowed == 1
                })
            };
            let authorized = eligible().any(|g| g.pending == 1 || g.metadata_until.is_some());
            let (waiting, metadata) = if authorized {
                self.waiters(key)?
            } else {
                (vec![], false)
            };
            let needed = metadata || !waiting.is_empty();
            let deadlines = || {
                eligible()
                    .filter_map(|g| Some((g.generation, g.metadata_until?)))
                    .collect()
            };
            match self.access.routes.get_mut(&key) {
                Some(route)
                    if route.admission == Admission::Waiting
                        && !needed
                        && !route.keep_after_timeout(grants) =>
                {
                    // A call ended between snapshots. Confirm the outcome before admitting work.
                    if eligible().any(|g| g.metadata_until.is_some()) {
                        continue;
                    }
                    route.close();
                    route.attempt.cancel();
                }
                Some(route) if route.admission != Admission::Failed => {
                    #[cfg(feature = "proof")]
                    if std::fs::read_to_string(self.root.join("fixture home/mode"))
                        .as_deref()
                        .ok()
                        == Some("pass")
                    {
                        continue;
                    }
                    if route.attempt.state.lock().unwrap().ready() {
                        route.admission = Admission::Open;
                    }
                    // Claim hands one ticket per tick to review. Keep the others
                    // visible and disabled until each has its own live card.
                    if needed {
                        route.metadata = deadlines();
                    }
                    route.waiting = waiting;
                }
                _ if needed => self.launch_route(key, Admission::Waiting, waiting, deadlines())?,
                _ => (),
            }
        }
        Ok(())
    }

    pub(in crate::service) fn route_action(
        &mut self,
        action: &str,
        attempt: Uuid,
    ) -> Result<Value, ()> {
        if let Some(test) = self.access.draft.as_ref().filter(|a| a.id == attempt) {
            match action {
                "output" => return Ok(json!(test.state.lock().unwrap().output())),
                "cancel" => {
                    self.access.stop_test();
                    return Ok(Value::Null);
                }
                _ => return Err(()),
            }
        }
        let (&key, route) = self
            .access
            .routes
            .iter()
            .find(|(_, r)| r.attempt.id == attempt)
            .ok_or(())?;
        match action {
            "output" => return Ok(json!(route.attempt.state.lock().unwrap().output())),
            "retry" if route.admission == Admission::Failed => {
                self.launch_route(key, Admission::Manual, vec![], BTreeMap::new())?;
                self.access.resume_window(key.0);
            }
            "cancel" if route.admission == Admission::Failed => {
                self.access.pause_window(key.0);
                self.access.routes.remove(&key);
            }
            "cancel" | "disconnect"
                if !route.closing()
                    && (action == "disconnect") == (route.admission == Admission::Open) =>
            {
                let route = self.access.routes.get_mut(&key).ok_or(())?;
                route.close();
                route.admission = Admission::Cancelling;
                self.reviews.retire(key.0);
                if !self.reviews.running_on(key.0) {
                    route.attempt.cancel();
                }
                self.access.pause_window(key.0);
                self.end_waiters(key, "cancelled")?;
                self.access.reap(&self.reviews);
            }
            _ => return Err(()),
        }
        Ok(Value::Null)
    }
}
