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
    Closing,
    Failed,
}

pub(super) struct Route {
    attempt: Attempt,
    admission: Admission,
    waiting: Vec<Value>,
}

impl Route {
    pub(super) fn ready(&self) -> bool {
        self.admission == Admission::Open && self.attempt.state.lock().unwrap().ready()
    }
}

impl Attempt {
    pub(in crate::service) fn view(&self, accepted: bool) -> Value {
        let state = self.state.lock().unwrap();
        let phase = match state.stage {
            Stage::Running(number) => json!({"state":"running","number":number,"total":self.total}),
            Stage::Waiting => json!({"state":"waiting"}),
            Stage::Checking => json!({"state":"checking"}),
            Stage::Ready => json!({"state":if accepted {"ready"}else{"connecting"}}),
            Stage::Failed(failure) => match failure {
                Failure::Unsupported => json!({"state":"unsupported"}),
                Failure::Command(number) => json!({"state":"command","number":number}),
                Failure::Taken => json!({"state":"taken"}),
                Failure::Timeout => json!({"state":"timeout"}),
                Failure::Verification => json!({"state":"verification"}),
                Failure::Connection => json!({"state":"connection"}),
            },
            Stage::Cancelled => Value::Null,
        };
        json!({"attempt":self.id,"hasOutput":state.has_output(),"phase":phase})
    }
}

impl Access {
    pub(in crate::service) fn connection(
        &self,
        profiles: &Profiles,
        id: Uuid,
        revision: Uuid,
    ) -> Option<Connection> {
        let conn = profiles.current(id, revision)?.clone();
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
        self.routes
            .retain(|&(id, _), route| id != profile || route.admission != Admission::Failed);
    }

    pub(in crate::service) fn clear_output(&self) {
        for attempt in self
            .routes
            .values()
            .map(|r| &r.attempt)
            .chain(self.draft.iter())
        {
            attempt.state.lock().unwrap().clear();
        }
    }

    pub(super) fn snapshot<'a>(&'a self, reviews: &mut Vec<&'a Value>) -> Vec<Value> {
        self.routes
            .iter()
            .filter_map(|(&(id, revision), route)| {
                if route.admission == Admission::Closing {
                    return None;
                }
                for item in &route.waiting {
                    if !reviews.iter().any(|r| r["id"] == item["id"]) {
                        reviews.push(item);
                    }
                }
                let mut view = route.attempt.view(route.admission == Admission::Open);
                view["id"] = json!(id);
                view["revision"] = json!(revision);
                Some(view)
            })
            .collect()
    }
}

impl Host {
    fn end_waiters(&mut self, (id, revision): (Uuid, Uuid), end: &str) -> Result<(), ()> {
        self.service()?.call(
            json!({"command":"opening","profileId":id,"destinationRevision":revision,"end":end}),
        )?;
        self.reviews.retire(id);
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

    fn launch_route(
        &mut self,
        key: (Uuid, Uuid),
        admission: Admission,
        waiting: Vec<Value>,
    ) -> Result<(), ()> {
        let (id, revision) = key;
        let conn = self.profiles.current(id, revision).ok_or(())?.clone();
        let commands = self.profiles.setup(id).ok_or(())?.clone();
        self.access.routes.remove(&key);
        let attempt = Attempt::launch(self.root.clone(), commands, conn, false);
        self.access.routes.insert(
            key,
            Route {
                attempt,
                admission,
                waiting,
            },
        );
        Ok(())
    }

    pub(super) fn refresh_routes(&mut self, grants: &[Grant]) -> Result<(), ()> {
        let configured: Vec<_> = self.profiles.configured().collect();
        for key @ (id, revision) in configured {
            if let Some(route) = self.access.routes.get(&key) {
                if route.admission == Admission::Closing {
                    if !self.reviews.running_on(id) {
                        self.access.routes.remove(&key);
                    }
                    continue;
                }
                let stage = route.attempt.state.lock().unwrap().stage;
                if route.admission != Admission::Failed && matches!(stage, Stage::Failed(_)) {
                    self.end_waiters(key, "failed")?;
                    if let Some(route) = self.access.routes.get_mut(&key) {
                        route.waiting.clear();
                        route.admission = Admission::Failed;
                    }
                    continue;
                }
                if route.admission == Admission::Open && route.waiting.is_empty() {
                    continue;
                }
            }
            let authorized = grants.iter().any(|g| {
                g.profile_id == id
                    && g.destination_revision == revision
                    && g.allowed == 1
                    && (g.pending == 1 || g.metadata == 1)
            });
            let (waiting, metadata) = if authorized {
                self.waiters(key)?
            } else {
                (vec![], false)
            };
            let needed = metadata || !waiting.is_empty();
            match self.access.routes.get_mut(&key) {
                Some(route) if route.admission == Admission::Waiting && !needed => {
                    self.access.routes.remove(&key);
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
                    route.waiting = waiting;
                }
                _ if needed => self.launch_route(key, Admission::Waiting, waiting)?,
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
                    self.access.draft.take();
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
                self.launch_route(key, Admission::Manual, vec![])?
            }
            "cancel" if route.admission == Admission::Failed => {
                self.access.routes.remove(&key);
            }
            "cancel" | "disconnect"
                if route.admission != Admission::Closing
                    && (action == "disconnect") == (route.admission == Admission::Open) =>
            {
                self.end_waiters(key, "cancelled")?;
                if self.reviews.running_on(key.0) {
                    if let Some(route) = self.access.routes.get_mut(&key) {
                        route.admission = Admission::Closing;
                        route.attempt.state.lock().unwrap().clear();
                    }
                } else {
                    self.access.routes.remove(&key);
                }
            }
            _ => return Err(()),
        }
        Ok(Value::Null)
    }
}
