use super::*;
use crate::executor::{Executor, Handoff, now};
use std::io;
use std::sync::{
    Weak,
    mpsc::{self, Receiver},
};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_BASE64: usize = 12 * 1024 * 1024;

fn archive(seal: bool, key: &[u8; 32], request: &str, data: &[u8]) -> Option<Vec<u8>> {
    unsafe extern "C" {
        fn gatekeeper_archive(
            seal: bool,
            key: *const u8,
            id: *const libc::c_char,
            input: *const u8,
            count: usize,
            output: *mut u8,
            capacity: usize,
        ) -> usize;
    }
    if data.is_empty() || data.len() > if seal { MAX_BYTES } else { MAX_BASE64 } {
        return None;
    }
    let id = std::ffi::CString::new(request).ok()?;
    let mut output = vec![0; if seal { MAX_BASE64 } else { MAX_BYTES }];
    let count = unsafe {
        gatekeeper_archive(
            seal,
            key.as_ptr(),
            id.as_ptr(),
            data.as_ptr(),
            data.len(),
            output.as_mut_ptr(),
            output.len(),
        )
    };
    if count == 0 || count > output.len() {
        return None;
    }
    output.truncate(count);
    Some(output)
}

#[test]
fn archive_binds_each_request_and_rejects_tampering() {
    let key = [42; 32];
    let data = br#"{"fields":["same","same"],"rows":[[1,2]]}"#;
    let mut sealed = archive(true, &key, "request", data).unwrap();
    assert_eq!(archive(false, &key, "request", &sealed).unwrap(), data);
    assert_ne!(sealed, archive(true, &key, "request", data).unwrap());
    assert!(archive(false, &[11; 32], "request", &sealed).is_none());
    assert!(archive(false, &key, "other", &sealed).is_none());
    sealed[16] = if sealed[16] == b'A' { b'B' } else { b'A' };
    assert!(archive(false, &key, "request", &sealed).is_none());
    let cap = vec![b'x'; MAX_BYTES];
    let full = archive(true, &key, "request", &cap).unwrap();
    assert_eq!(archive(false, &key, "request", &full).unwrap(), cap);
    assert!(archive(true, &key, "request", &vec![0; MAX_BYTES + 1]).is_none());
}

#[derive(Default)]
pub(super) struct Reviews {
    pub host: Weak<Mutex<Host>>,
    executor: Executor,
    cards: BTreeMap<Uuid, Card>,
    checks: Vec<(Uuid, std::thread::JoinHandle<Result<Value, ()>>)>,
    next: Option<Instant>,
}

struct Card {
    #[cfg(feature = "proof")]
    sent: bool,
    profile: Uuid,
    revision: Uuid,
    route: Option<Uuid>,
    owner: Uuid,
    model: Option<Uuid>,
    activation: Option<Uuid>,
    deadline: u64,
    bound: Value,
    view: Value,
    relations: Option<Value>,
    result: Option<Receiver<Value>>,
    stop: Option<Receiver<Value>>,
}

impl Card {
    fn clear_model(&mut self) {
        self.activation = None;
        self.model = None;
        self.view["decision"] = Value::Null;
    }

    // The service withdrew this reservation before dispatch. A human
    // approval must acquire a new attempt on the same proposal and lease.
    fn return_to_review(&mut self) -> Result<(), ()> {
        self.bound["source"] = json!("human");
        let binding = self.bound.as_object_mut().ok_or(())?;
        binding.remove("attemptId");
        binding.remove("access");
        let view = self.view.as_object_mut().ok_or(())?;
        view.remove("startedAt");
        view.remove("automatic");
        view.remove("stop");
        self.result = None;
        self.stop = None;
        self.clear_model();
        Ok(())
    }
}

impl Reviews {
    #[cfg(test)]
    pub(super) fn with_read(profile: Uuid) -> Self {
        let mut reviews = Self::default();
        reviews.cards.insert(
            Uuid::new_v4(),
            Card {
                #[cfg(feature = "proof")]
                sent: true,
                profile,
                revision: Uuid::new_v4(),
                route: None,
                owner: Uuid::new_v4(),
                model: None,
                activation: None,
                deadline: u64::MAX,
                bound: Value::Null,
                view: Value::Null,
                relations: None,
                result: Some(mpsc::channel().1),
                stop: None,
            },
        );
        reviews
    }

    pub(super) fn running(&self) -> Option<Uuid> {
        self.cards
            .values()
            .find(|c| c.result.is_some())
            .map(|c| c.profile)
    }

    pub(super) fn running_on(&self, id: Uuid) -> bool {
        self.cards
            .values()
            .any(|c| c.profile == id && c.result.is_some())
    }

    pub(super) fn retire(&mut self, id: Uuid) {
        self.cards
            .retain(|_, card| card.profile != id || card.result.is_some());
    }

    pub fn reset(&mut self) {
        self.cards.clear();
        self.executor = Executor::default();
    }

    pub fn snapshot(&self) -> Vec<&Value> {
        self.cards.values().map(|card| &card.view).collect()
    }

    pub(super) fn clear_stale(&mut self, profiles: &Profiles) -> Vec<Value> {
        self.cards
            .values_mut()
            .filter(|card| {
                card.model.is_some()
                    && (profiles.current(card.profile, card.revision).is_none()
                        || card.activation.is_none() && !profiles.suggestions(card.profile))
            })
            .map(|card| {
                card.clear_model();
                card.bound["leaseId"].clone()
            })
            .collect()
    }

    pub(super) fn clear_model(&mut self, automatic_for: Option<Uuid>) {
        for card in self
            .cards
            .values_mut()
            .filter(|c| automatic_for.is_none_or(|id| c.profile == id && c.activation.is_some()))
        {
            card.clear_model();
        }
    }
}

fn capped(mut result: Value) -> Result<Value, ()> {
    if result["ok"] != true {
        let uncertain = result["dispatched"] == true
            && (result["kind"] == "connection" || result["code"].is_null());
        let error = if uncertain {
            "execution_unknown"
        } else if result["dispatched"] == false && result["kind"] != "cancelled" {
            "The connection check failed or approval authority changed before execution."
        } else {
            match result["kind"].as_str() {
                Some("cancelled") => "Stop requested",
                Some("connection") => "Connection failed",
                _ => "The query failed at execution.",
            }
        };
        let mut outcome = json!({"status":"failed","error":error});
        if !uncertain && result["dispatched"] == true && result["code"].is_string() {
            outcome["sqlstate"] = result["code"].clone();
        }
        return Ok(outcome);
    }
    let rows = std::mem::take(&mut result["rows"]);
    let rows = rows.as_array().ok_or(())?;
    let total = (result["truncated"] != true).then_some(rows.len());
    let mut outcome = json!({
        "status": "approved", "fields": result["fields"], "rows": [],
        "truncated": result["truncated"], "rowCount": total,
    });
    let mut size = serde_json::to_vec(&outcome).map_err(|_| ())?.len();
    if size > MAX_BYTES {
        return Err(());
    }
    let mut keep = 0;
    for row in rows.iter().take(10000) {
        size += serde_json::to_vec(row).map_err(|_| ())?.len() + usize::from(keep > 0);
        if size > MAX_BYTES {
            break;
        }
        keep += 1;
    }
    if keep < rows.len() {
        outcome["truncated"] = json!(true);
    }
    outcome["rows"] = Value::Array(rows[..keep].to_vec());
    Ok(outcome)
}

impl Host {
    #[cfg(feature = "proof")]
    pub fn interrupt_sent(&mut self, id: &str) -> Result<bool, ()> {
        if !self
            .reviews
            .cards
            .values()
            .any(|c| c.sent && c.bound["requestId"] == id)
        {
            return Ok(false);
        }
        self.service.as_mut().ok_or(())?.lose_child()?;
        Ok(true)
    }

    fn review_call(&mut self, mut action: Value, kind: &str) -> Result<Value, ()> {
        action["kind"] = json!(kind);
        self.service()?
            .call(json!({"command":"review","action":action}))
    }

    fn check(&self, card: &Card) -> Result<u64, ()> {
        let (lease, until) = self
            .service
            .as_ref()
            .and_then(Process::authority)
            .ok_or(())?;
        let registry = self.profiles.registry();
        let valid = lease == card.owner
            && (card.bound["source"] != "automatic" || self.delegated(card))
            && self.profiles.current(card.profile, card.revision).is_some()
            && (self.profiles.setup(card.profile).is_none()
                || card.route.is_some()
                    && card.route == self.access.route_id(card.profile, card.revision))
            && registry.revoking.is_empty()
            && registry.withdrawing.is_empty()
            && registry
                .registrations
                .values()
                .any(|r| card.bound["registrationId"] == json!(r.id));
        let end = until
            .min(card.deadline)
            .min(card.view["expiresAt"].as_u64().ok_or(())?);
        (valid && now() < end).then_some(end).ok_or(())
    }

    fn delegated(&self, card: &Card) -> bool {
        self.armed.get(&card.profile).is_some_and(|mode| {
            Some(mode.token) == card.activation
                && mode.destination == card.revision
                && Some(mode.model) == card.model
                && self
                    .model_for(card.profile)
                    .is_some_and(|m| m.revision == mode.model)
                && self.access.ready().any(|id| id == card.profile)
        })
    }

    fn dispatch(&mut self, reference: Uuid, bound: &Value) -> Result<(), ()> {
        let card = self.reviews.cards.get(&reference).ok_or(())?;
        if card.bound != *bound || card.stop.is_some() {
            return Err(());
        }
        self.check(card)?;
        let result = self.review_call(bound.clone(), "dispatch")?;
        self.check(self.reviews.cards.get(&reference).ok_or(())?)?;
        if result["attemptId"] != bound["attemptId"]
            || result["deadline"].as_u64().ok_or(())? <= now()
        {
            return Err(());
        }
        Ok(())
    }

    pub(super) fn review_command(&mut self, body: &Value) -> Result<Value, ()> {
        if let Some(action @ ("history" | "rows")) = body["action"].as_str() {
            let id: Uuid = serde_json::from_value(body["id"].clone()).map_err(|_| ())?;
            let revision = self.profiles.revision(id).ok_or(())?;
            if action == "rows" {
                let request = body["requestId"]
                    .as_str()
                    .filter(|s| s.len() <= 200)
                    .ok_or(())?;
                let key = self.profiles.archive_key(false).ok_or(())?;
                let encoded = self.service()?.call(json!({
                    "command":"archive", "profileId":id, "destinationRevision":revision, "requestId":request
                }))?;
                let bytes = archive(false, &key, request, encoded.as_str().ok_or(())?.as_bytes())
                    .ok_or(())?;
                return serde_json::from_slice(&bytes).map_err(|_| ());
            }
            let mut query =
                json!({"command":"history","profileId":id,"destinationRevision":revision});
            if let Some(cursor) = body.get("before") {
                query["before"] = cursor.clone();
            }
            return self.service()?.call(query);
        }
        let reference: Uuid = serde_json::from_value(body["reference"].clone()).map_err(|_| ())?;
        let decision = body["decision"].as_str().ok_or(())?;
        let mut expected = json!({"action":"review","reference":reference,"decision":decision});
        if decision == "approve"
            && let Some(flags) = body.get("flags")
        {
            let mut observed = json!({"heavy":flags["heavy"].as_bool().ok_or(())?});
            if let Some(s) = flags.get("sensitivity") {
                observed["sensitivity"] = json!({"pii":s["pii"].as_bool().ok_or(())?,
                    "client":s["client"].as_bool().ok_or(())?, "value":false});
            }
            expected["flags"] = observed;
        }
        if decision == "reject"
            && let Some(reason) = body["reason"].as_str()
        {
            if reason.trim().is_empty()
                || reason.contains('\0')
                || reason.encode_utf16().count() > 140
            {
                return Err(());
            }
            expected["reason"] = json!(reason);
        }
        if *body != expected {
            return Err(());
        }
        let card = self.reviews.cards.get_mut(&reference).ok_or(())?;
        if decision == "stop" {
            if card.stop.is_none() && card.result.is_some() {
                card.stop = Some(
                    self.reviews
                        .executor
                        .cancel(card.bound["attemptId"].as_str().ok_or(())?),
                );
                card.view["stop"] = json!("pending");
            }
            return Ok(Value::Null);
        }
        if !matches!(decision, "reject" | "approve") || card.result.is_some() {
            return Err(());
        }
        if decision == "reject" {
            let mut card = self.reviews.cards.remove(&reference).unwrap();
            self.check(&card)?;
            if let Some(reason) = body.get("reason") {
                card.bound["reason"] = reason.clone();
            }
            return (self.review_call(card.bound, "reject")? == json!({}))
                .then_some(Value::Null)
                .ok_or(());
        }
        self.approve_card(reference, body.get("flags"), false)
    }

    fn approve_card(
        &mut self,
        reference: Uuid,
        flags: Option<&Value>,
        automatic: bool,
    ) -> Result<Value, ()> {
        let card = self.reviews.cards.get(&reference).ok_or(())?;
        if card.result.is_some() || (automatic && !self.delegated(card)) {
            return Err(());
        }
        self.check(card)?;
        let conn = self
            .access
            .connection(&self.profiles, card.profile, card.revision)
            .ok_or(())?;
        #[cfg(feature = "proof")]
        if !crate::executor::isolated_database(&conn) {
            return Err(());
        }
        let mut approval = card.bound.clone();
        if automatic {
            approval["source"] = json!("automatic");
            approval["facts"] = card.view["facts"].clone();
        } else if let Some(flags) = flags {
            approval["flags"] = flags.clone();
        }
        let reply = self.review_call(approval, if automatic { "auto" } else { "approve" })?;
        let attempt = reply["bound"]["attemptId"].as_str().ok_or(())?.to_owned();
        let mut card = self.reviews.cards.remove(&reference).ok_or(())?;
        if automatic {
            card.bound["source"] = json!("automatic");
            card.view["automatic"] = json!(true);
        }
        card.bound["attemptId"] = json!(attempt);
        card.bound["access"] = json!("read");
        if reply["bound"] != card.bound {
            return Err(());
        }
        let deadline = self
            .check(&card)
            .unwrap_or_default()
            .min(reply["deadline"].as_u64().ok_or(())?);
        let job = json!({"attemptId":attempt,"access":"read","sql":card.bound["sql"],"timeoutMs":30000,"maxRows":10000,"maxBytes":MAX_BYTES,"deadline":deadline});
        let weak = self.reviews.host.clone();
        let bound = card.bound.clone();
        let handoff: Handoff = Box::new(move |send| {
            let refused = io::ErrorKind::PermissionDenied;
            let host = weak.upgrade().ok_or(refused)?;
            // Shutdown joins the executor under this mutex. Bound lock acquisition
            // so that a worker in setup cannot hold shutdown indefinitely.
            let until = Instant::now() + Duration::from_secs(1);
            loop {
                if let Ok(mut state) = host.try_lock() {
                    state.dispatch(reference, &bound).map_err(|_| refused)?;
                    let result = send();
                    #[cfg(feature = "proof")]
                    if let Some(card) = state.reviews.cards.get_mut(&reference) {
                        card.sent = result.is_ok();
                    }
                    return result;
                }
                if Instant::now() >= until {
                    return Err(refused.into());
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let (tx, rx) = mpsc::channel();
        card.result = Some(rx);
        card.view["startedAt"] = json!(now());
        self.reviews.cards.insert(reference, card);
        self.reviews
            .executor
            .run(conn, &job, deadline, Some(handoff), move |value| {
                let _ = tx.send(value);
            });
        Ok(Value::Null)
    }

    fn evaluate_card(&mut self, reference: Uuid) {
        let Some(card) = self.reviews.cards.get(&reference) else {
            return;
        };
        if card.model.is_none() || card.result.is_some() {
            return;
        }
        let mut action = card.bound.clone();
        action["facts"] = card.view["facts"].clone();
        action["suggestions"] = json!(self.profiles.suggestions(card.profile));
        let reply = self
            .check(card)
            .and_then(|_| self.review_call(action, "evaluate"))
            .unwrap_or(Value::Null);
        if let Some(card) = self.reviews.cards.get_mut(&reference) {
            if reply["automatic"] != true {
                card.activation = None;
            }
            if reply["started"] != true {
                card.model = None;
                if reply.is_null() {
                    let lease = card.bound["leaseId"].clone();
                    self.clear_evaluations(Some(vec![lease]));
                }
            }
        }
    }

    pub(super) fn update_reviews(&mut self) -> Result<(), ()> {
        while let Some(i) = self
            .reviews
            .checks
            .iter()
            .position(|(_, job)| job.is_finished())
        {
            let (reference, job) = self.reviews.checks.swap_remove(i);
            let data = job.join().ok().and_then(Result::ok);
            if let Some(card) = self.reviews.cards.get_mut(&reference)
                && card.result.is_none()
            {
                card.view["facts"] = data.unwrap_or(Value::Null);
                self.evaluate_card(reference);
            }
        }
        let mut finished = vec![];
        for (reference, card) in &mut self.reviews.cards {
            if let Some(Ok(stop)) = card.stop.as_ref().map(Receiver::try_recv) {
                card.view["stop"] = stop["kind"].clone();
                if stop["kind"] == "error" {
                    card.stop = None;
                }
            }
            if let Some(Ok(value)) = card.result.as_ref().map(Receiver::try_recv) {
                finished.push((*reference, value));
            }
        }
        for (reference, value) in finished {
            let mut card = self.reviews.cards.remove(&reference).unwrap();
            if card.bound["source"] == "automatic"
                && value["dispatched"] == false
                && value["kind"] != "cancelled"
                && self.review_call(card.bound.clone(), "withdraw")? == json!({})
            {
                card.return_to_review()?;
                self.reviews.cards.insert(reference, card);
                continue;
            }
            let outcome = capped(value)?;
            let mut action = card.bound;
            if outcome["status"] == "approved"
                && let Some(key) = self.profiles.archive_key(true)
                && let Some(payload) = archive(
                    true,
                    &key,
                    action["requestId"].as_str().ok_or(())?,
                    &serde_json::to_vec(&outcome).map_err(|_| ())?,
                )
            {
                action["archive"] = Value::String(String::from_utf8(payload).map_err(|_| ())?);
            }
            action["outcome"] = outcome;
            self.review_call(action, "resolve")?;
        }
        let at = Instant::now();
        if self.reviews.next.is_some_and(|next| next > at) {
            return Ok(());
        }
        self.reviews.next = Some(at + Duration::from_millis(450));
        let leases: Vec<_> = self
            .reviews
            .cards
            .values()
            .map(|c| {
                json!({
                    "requestId": c.bound["requestId"],
                    "leaseId": c.bound["leaseId"],
                    "attemptId": c.bound["attemptId"],
                })
            })
            .collect();
        if !leases.is_empty() {
            let renewal = self
                .service()?
                .call(json!({"command":"maintain","leases":leases,"reviews":true}))?;
            let updates = renewal["reviews"].as_array().ok_or(())?;
            let deadlines = renewal["deadlines"]
                .as_array()
                .filter(|r| r.len() == self.reviews.cards.len())
                .ok_or(())?;
            let mut deadlines = deadlines.iter();
            self.reviews.cards.retain(|_, card| {
                card.deadline = deadlines.next().and_then(Value::as_u64).unwrap_or_default();
                if card.model.is_some()
                    && card.result.is_none()
                    && let Some(update) = updates
                        .iter()
                        .find(|r| r["leaseId"] == card.bound["leaseId"])
                {
                    card.view["decision"] = json!({"model":update["model"],"name":update["name"],
                        "concerns":update["concerns"],"reason":update["reason"]});
                }
                card.deadline > now()
            });
        }
        let ready: Vec<_> = self.access.ready().collect();
        let candidates = self
            .reviews
            .cards
            .iter()
            .filter_map(|(&reference, c)| {
                (c.activation.is_some()
                    && c.result.is_none()
                    && c.view.get("facts").is_some()
                    && c.view["decision"]["concerns"]
                        .as_array()
                        .is_some_and(Vec::is_empty))
                .then_some(reference)
            })
            .collect::<Vec<_>>();
        let mut manual = vec![];
        for reference in candidates {
            if self.approve_card(reference, None, true).is_err()
                && let Some(card) = self.reviews.cards.get_mut(&reference)
            {
                card.activation = None;
                card.model = None;
                manual.push(card.bound["leaseId"].clone());
            }
        }
        // A failed local approval can leave a passing review in the service.
        // Release its hold on attention while keeping the result on the card.
        self.clear_evaluations(Some(manual));
        for profile in ready {
            if self.reviews.cards.len() >= 256 {
                break;
            }
            let revision = self.profiles.revision(profile).ok_or(())?;
            let opened = self.profiles.setup(profile).is_some();
            if opened && self.access.route_id(profile, revision).is_none() {
                continue;
            }
            let mut claim = json!({"command":"claim","profileId":profile,"destinationRevision":revision,"opened":opened});
            let model = self.model_for(profile).map(|m| {
                claim["model"] = m.input();
                claim["suggestions"] = json!(self.profiles.suggestions(profile));
                m.revision
            });
            let reply = self.service()?.call(claim)?;
            if reply.is_null() {
                continue;
            }
            if reply["profileId"] != json!(profile)
                || reply["destinationRevision"] != json!(revision)
            {
                return Err(());
            }
            let owner = self
                .service
                .as_ref()
                .and_then(Process::authority)
                .ok_or(())?
                .0;
            let reference = Uuid::new_v4();
            let deadline = reply["leaseExpiresAt"].as_u64().ok_or(())?;
            let bound = json!({
                "source": "human", "requestId": reply["requestId"], "sql": reply["sql"],
                "leaseId": reply["leaseId"], "registrationId": reply["registrationId"],
                "generation": reply["generation"], "profileId": profile, "destinationRevision": revision,
            });
            let agent = self
                .profiles
                .registry()
                .registrations
                .values()
                .find(|r| json!(r.id) == reply["registrationId"])
                .ok_or(())?;
            let mut view = json!({
                "id":reply["requestId"], "reference":reference, "sql":reply["sql"],
                "profileId":profile, "destinationRevision":revision, "intent":reply["intent"],
                "createdAt":reply["createdAt"], "expiresAt":reply["expiresAt"],
                "sessionId":reply["sessionId"], "session":{
                    "sessionId":reply["sessionId"], "sessionLabel":reply["sessionLabel"],
                    "project":agent.name(), "harness":agent.client, "harnessVersion":null,
                }
            });
            let relations = reply["relations"]
                .as_array()
                .filter(|r| !r.is_empty())
                .map(|r| json!(r));
            let no_probe = relations.is_none();
            if no_probe {
                view["facts"] = Value::Null;
            }
            let model = model.filter(|_| reply["planned"] == true);
            self.reviews.cards.insert(
                reference,
                Card {
                    #[cfg(feature = "proof")]
                    sent: false,
                    profile,
                    revision,
                    route: self.access.route_id(profile, revision),
                    owner,
                    model,
                    activation: model.and_then(|_| {
                        serde_json::from_value(reply["automatic"]["activation"].clone()).ok()
                    }),
                    deadline,
                    bound,
                    view,
                    relations,
                    result: None,
                    stop: None,
                },
            );
            if no_probe {
                self.evaluate_card(reference);
            }
        }
        // Keep waiting work on its card. Removal or approval cancels a queued
        // inspection without dropping the next card's column information.
        let checks = &mut self.reviews.checks;
        for (&reference, card) in &mut self.reviews.cards {
            if checks.len() >= 4 {
                break;
            }
            if card.result.is_some() || !self.access.ready().any(|id| id == card.profile) {
                continue;
            }
            if let Some(relations) = card.relations.take() {
                let Some(conn) =
                    self.access
                        .connection(&self.profiles, card.profile, card.revision)
                else {
                    continue;
                };
                let probes = self.probes.clone();
                checks.push((
                    reference,
                    std::thread::spawn(move || probes.probe(conn, relations)),
                ));
            }
        }
        Ok(())
    }
}

#[test]
fn turning_off_suggestions_keeps_an_automatic_check_on_the_same_profile() {
    let (root, conn) = crate::opening::tests::fixture();
    let mut profiles = Profiles::open(&root, Uuid::new_v4()).unwrap();
    let saved = profiles
        .prepare(&json!({"action":"save","fields":conn.fields,
        "password":conn.password,"readOnly":true,"confirmed":false}))
        .unwrap()
        .finish(|_| panic!());
    let profile = serde_json::from_value(saved["profiles"][0]["profileId"].clone()).unwrap();
    assert!(!profiles.suggestions(profile));
    let mut reviews = Reviews::default();
    let activation = Uuid::new_v4();
    let model = Uuid::new_v4();
    for (lease, token) in [("manual", None), ("auto", Some(activation))] {
        let mut card = Reviews::with_read(profile).cards.pop_first().unwrap().1;
        card.revision = profiles.revision(profile).unwrap();
        card.model = Some(model);
        card.activation = token;
        card.result = None;
        card.bound = json!({"leaseId":lease});
        card.view = json!({"decision":{"concerns":[]}});
        reviews.cards.insert(Uuid::new_v4(), card);
    }
    assert_eq!(reviews.clear_stale(&profiles), vec![json!("manual")]);
    for card in reviews.cards.values_mut() {
        let auto = card.bound["leaseId"] == "auto";
        assert_eq!(card.activation, auto.then_some(activation));
        assert_eq!(card.model, auto.then_some(model));
        assert_eq!(card.view["decision"].is_null(), !auto);
        if !auto {
            card.model = Some(model);
            card.view["decision"] = json!({"concerns":["personal_disclosure"]});
        }
    }
    reviews.clear_model(Some(profile));
    for card in reviews.cards.values() {
        assert!(card.activation.is_none());
        if card.bound["leaseId"] == "manual" {
            assert_eq!(card.model, Some(model));
            assert_eq!(
                card.view["decision"]["concerns"],
                json!(["personal_disclosure"])
            );
        }
    }
}

#[test]
fn withdrawn_auto_attempt_keeps_only_the_human_binding() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let card = reviews.cards.values_mut().next().unwrap();
    card.activation = Some(Uuid::new_v4());
    card.model = Some(Uuid::new_v4());
    card.stop = Some(mpsc::channel().1);
    card.bound = json!({"requestId":"one","leaseId":"same","sql":"SELECT 1",
        "source":"automatic","access":"read","attemptId":"old"});
    card.view = json!({"id":"one","decision":{"concerns":[]},"automatic":true,
        "startedAt":1,"stop":"pending"});
    card.return_to_review().unwrap();
    assert_eq!(
        card.bound,
        json!({"requestId":"one","leaseId":"same","sql":"SELECT 1","source":"human"})
    );
    assert_eq!(card.view, json!({"id":"one","decision":null}));
    assert!(card.activation.is_none() && card.model.is_none());
    assert!(card.stop.is_none() && card.result.is_none());
}

#[test]
fn distinguishes_unsent_failures_from_lost_results() {
    let failed =
        |kind, dispatched, code| capped(crate::executor::failure(kind, dispatched, code)).unwrap();
    assert_eq!(
        failed("refused", false, None)["error"],
        "The connection check failed or approval authority changed before execution."
    );
    assert_eq!(
        failed("connection", true, None)["error"],
        "execution_unknown"
    );
    assert_eq!(
        failed("database", true, Some("42703".into()))["sqlstate"],
        "42703"
    );
}

#[test]
fn distinguishes_driver_and_wire_cuts() {
    let result = |cut: bool| json!({"ok":true,"fields":[{"name":"a","typeOid":25}],"rows":[["\n".repeat(MAX_BYTES/2)]],"truncated":cut});
    for cut in [false, true] {
        let outcome = capped(result(cut)).unwrap();
        assert_eq!(outcome["rows"], json!([]));
        assert_eq!(outcome["truncated"], true);
        assert_eq!(
            outcome["rowCount"],
            if cut { Value::Null } else { json!(1) }
        );
    }
}
