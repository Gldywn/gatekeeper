use super::*;
use crate::executor::{Executor, Handoff, now};
use std::cell::LazyCell;
use std::collections::{HashSet, VecDeque};
use std::io;
use std::sync::{
    Weak,
    mpsc::{self, Receiver},
};

// The service refuses to approve a read whose review starts later than this.
pub(super) const LOAD_WAIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 60 });
// How long a check waits for the saved choices to be matched with the columns of the read. The
// whole statement goes to the model past that, early enough to answer within its own time.
const MARK_WAIT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 15 });
// Requests taken before the host lets go of its lock.
const SLICE: usize = 4;
const SLICE_TIME: Duration = Duration::from_millis(4);
// Requests the window holds, and checks that may start together.
const CARDS: usize = if cfg!(test) { 20 } else { 256 };
const CHECKS: u32 = 16;
const CHECK_PACE: Duration = Duration::from_millis(450);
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
    pub(super) executor: Executor,
    cards: BTreeMap<Uuid, Card>,
    confirmation: Option<(Uuid, Uuid, bool)>,
    checks: Vec<(Uuid, std::thread::JoinHandle<Result<Value, ()>>)>,
    pub(super) changed: bool,
    // The connections still to ask, and the last one that gave a request.
    turns: VecDeque<Uuid>,
    served: Option<Uuid>,
    // When the checks started so far would end at one every CHECK_PACE.
    paced: Option<Instant>,
}

struct Held {
    revision: Value,
    columns: HashSet<Value>,
    hits: Vec<Value>,
}

struct Card {
    // None for relays. Ask stays closed until dispatch explicitly permits sharing.
    withheld: Option<bool>,
    reserved_revision: Option<Value>,
    prior_hits: Vec<Value>,
    held: Option<Held>,
    // The last check of the driver, with the marks behind a view or a partition.
    checked: Value,
    // Each No saved after this read arrived and before its first check.
    late: HashSet<Value>,
    // The model was asked less because of a No. Any edit to the settings ends such a check.
    narrowed: bool,
    corrected: bool,
    #[cfg(feature = "proof")]
    sent: bool,
    profile: Uuid,
    revision: Uuid,
    route: Option<Uuid>,
    owner: Uuid,
    model: Option<Uuid>,
    // The planned model's identifier and display name, as the claim gave them.
    judge: Value,
    activation: Option<Uuid>,
    // Since when the check has waited for the saved choices, or for a model that is loading.
    waiting: Option<Instant>,
    deadline: u64,
    bound: Value,
    view: Value,
    inspection: Value,
    handed_off: bool,
    result: Option<Receiver<Value>>,
    stop: Option<Receiver<Value>>,
}

// The columns with a No, as the driver names them in a check.
fn excluded(marks: &Value) -> HashSet<Value> {
    let marks = marks.as_array().into_iter().flatten();
    marks
        .filter(|m| m["excluded"] == true)
        .map(|m| json!({"schema":m["schema"],"table":m["table"],"column":m["column"],"property":m["property"]}))
        .collect()
}

impl Card {
    fn clear_verdict(&self) -> bool {
        self.view["decision"]["concerns"]
            .as_array()
            .is_some_and(Vec::is_empty)
    }

    fn begin_correction(&mut self, profile: Uuid, input: &Value) -> bool {
        let change = &input["changes"][0];
        let eligible = |c: &Value| {
            c["schema"] == change["schema"]
                && c["table"] == change["table"]
                && c["column"] == change["column"]
                && c.get("indirect").is_none_or(|marks| {
                    marks
                        .as_array()
                        .is_some_and(|a| a.contains(&change["property"]))
                })
        };
        if self.view["verdict"].as_str().is_some_and(|v| v != "read")
            || self.profile != profile
            || self.result.is_some()
            || self.view["permissionRevision"] != input["revision"]
            || self.view["permissions"]["refreshing"] == true
            || self.view["permissions"]["unresolved"] != false
            || !self.view["permissions"]["columns"]
                .as_array()
                .is_some_and(|list| list.iter().any(eligible))
        {
            return false;
        }
        // The catalog probe releases the host lock. A passing model result
        // during that wait must not dispatch the read being corrected.
        self.activation = None;
        true
    }

    fn reserve_automatic(&mut self) {
        self.bound["source"] = json!("automatic");
        self.view["automatic"] = json!(true);
        // A queued catalog refresh may predate the reservation. Only a
        // change since the driver received its marks invalidates the hold.
        self.reserved_revision = self.view.get("permissionRevision").cloned();
    }

    fn current_permissions(&self, result: &Value) -> bool {
        result["kind"] == "permissions"
            && self
                .reserved_revision
                .as_ref()
                .is_some_and(|r| r == &self.view["permissionRevision"])
    }

    fn permission_hold(&self, result: &Value) -> bool {
        self.current_permissions(result) && result["permissions"]["unresolved"] == false
    }

    fn needs_inspection(&self) -> bool {
        self.view.get("facts").is_none() || self.inspection["refresh"] == true
    }

    fn inspected(&mut self, data: Value) {
        if self.view.get("facts").is_none() || (!self.corrected && !data["facts"].is_null()) {
            self.view["facts"] = data["facts"].clone();
        }
        let check = &self.view["permissions"];
        if self.corrected || (!check.is_null() && check["refreshing"] != true) {
            return;
        }
        self.checked = data
            .get("permissions")
            .cloned()
            .unwrap_or(json!({"unresolved":true,"hits":[]}));
        self.update_permissions(self.checked.clone());
    }

    // Whether a saved data choice can spare the model this read, or one of its questions. A view
    // or a partition can lead to a Yes. A No only counts on a table the read names.
    fn has_choices(&self) -> bool {
        let named = |table: &Value| {
            let sources = self.inspection["plan"]["sources"].as_array();
            sources.is_some_and(|list| list.iter().any(|s| s["name"] == *table))
        };
        self.inspection["marks"].as_array().is_some_and(|marks| {
            marks.iter().any(|m| {
                m["property"] != "always_ask"
                    && (m["value"] == true || (m["excluded"] == true && named(&m["table"])))
            })
        })
    }

    fn resolved(&self) -> bool {
        let check = &self.view["permissions"];
        check.is_object() && check["refreshing"] != true && self.inspection["refresh"] != true
    }

    // A data mark certainly applies, so a person decides whatever a model would say.
    fn marked(&self) -> bool {
        self.checked["unresolved"] == false
            && self.checked["hits"]
                .as_array()
                .is_some_and(|hits| hits.iter().any(|h| h["property"] != "always_ask"))
    }

    // The names the model can be spared, with the settings that proved them.
    fn exempt(&self) -> Option<Value> {
        let places = self.checked["exempt"]
            .as_array()
            .filter(|_| self.resolved() && !self.corrected)?;
        Some(json!({"revision":self.view["permissionRevision"],"places":places}))
    }

    // What held this read for a person. Its warnings stay on the card whatever changes next.
    // Remember mode and the indirect marks of Adjust start from the columns, in Auto mode only.
    fn keep_hold(&mut self, check: &Value, covered: bool) {
        if check["unresolved"] == false
            && let Some(columns) = check["columns"].as_array()
        {
            self.held = Some(Held {
                revision: self.view["permissionRevision"].clone(),
                columns: columns.iter().filter(|_| covered).cloned().collect(),
                hits: check["hits"].as_array().cloned().unwrap_or_default(),
            });
        }
        self.update_permissions(check.clone());
    }

    // An edit ends a check that skipped something: its silence no longer means anything. An alert
    // it did raise stays on the card.
    fn end_narrowed(&mut self) -> Option<Value> {
        if self.result.is_some() || !std::mem::take(&mut self.narrowed) {
            return None;
        }
        self.activation = None;
        if !self.view["decision"].is_null() && !self.clear_verdict() {
            return None;
        }
        self.clear_model();
        Some(self.bound["leaseId"].clone())
    }

    fn update_permissions(&mut self, mut next: Value) {
        let check = &mut self.view["permissions"];
        // While unresolved, keep distinct targets. Reserve a full driver
        // result per category so repeated partial probes stay bounded and
        // one category cannot crowd out another.
        if next["unresolved"] == false {
            self.prior_hits.clear();
        } else if let Some(previous) = check["hits"].as_array() {
            for hit in previous {
                if !self.prior_hits.contains(hit)
                    && self
                        .prior_hits
                        .iter()
                        .filter(|h| h["property"] == hit["property"])
                        .count()
                        < crate::postgres::MAX_PERMISSION_HITS
                {
                    self.prior_hits.push(hit.clone());
                }
            }
        }
        if let Some(hits) = next["hits"].as_array_mut() {
            let original = self.held.iter().flat_map(|held| &held.hits);
            for prior in original.chain(&self.prior_hits) {
                if !hits.contains(prior) {
                    hits.push(prior.clone());
                }
            }
        }
        // A read keeps the alerts it waits with. A No can take a name off only on the first check,
        // and only if it was saved before the read arrived.
        if let Some(excluded) = next.get_mut("excluded").and_then(Value::as_array_mut) {
            let shown = check.is_object().then(|| check["excluded"].as_array());
            excluded.retain(|column| match shown {
                Some(before) => before.is_some_and(|list| list.contains(column)),
                None => !self.late.contains(column),
            });
        }
        // Only the model check reads the places. The window names columns.
        if let Some(next) = next.as_object_mut() {
            next.remove("exempt");
        }
        *check = next;
        self.restrict_indirect_marks();
    }

    fn restrict_indirect_marks(&mut self) {
        // An inspection alone is not a hold. Keep only the indirect marks
        // that are still present in the original driver's evidence.
        if let Some(columns) = self.view["permissions"]
            .get_mut("columns")
            .and_then(Value::as_array_mut)
        {
            columns.retain(|c| {
                c.get("indirect").is_none()
                    || self
                        .held
                        .as_ref()
                        .is_some_and(|held| held.columns.contains(c))
            });
        }
    }

    // Keep only categories, even when the card shows several columns for one mark.
    // Corrections change future reads, not the findings that prompted this decision.
    fn record_findings(&self, action: &mut Value, flags: &Value) {
        if flags["heavy"] == true {
            action["heavy"] = json!(true);
        }
        if let Some(hits) = self.view["permissions"]["hits"].as_array() {
            let marks: Vec<_> = ["personal_data", "client_data"]
                .into_iter()
                .filter(|property| hits.iter().any(|hit| hit["property"] == *property))
                .collect();
            if !marks.is_empty() {
                action["marks"] = json!(marks);
            }
        }
        // A verdict can reach the host just before the click reaches it, while the
        // window still says Checking. Only the host supplies the answer itself.
        let decision = &self.view["decision"];
        if flags["checked"] == true && decision.is_object() {
            action["check"] = json!({"model":decision["model"],"concerns":decision["concerns"]});
            if decision["reason"] == "size" {
                action["check"]["reason"] = json!("size");
            }
        }
    }

    fn observe(&self, action: &mut Value, approval: bool) {
        let check = &self.view["permissions"];
        if self.view["verdict"].as_str().is_some_and(|v| v != "read")
            || self.corrected
            || check["unresolved"] != false
        {
            return;
        }
        let Some(columns) = check["columns"].as_array().filter(|c| !c.is_empty()) else {
            return;
        };
        let mut observed = json!({"revision":self.view["permissionRevision"]});
        let mut eligible = Vec::new();
        if approval {
            let Some(held) = &self.held else { return };
            for c in columns.iter().filter(|c| held.columns.contains(*c)) {
                eligible
                    .push(json!({"schema":c["schema"],"table":c["table"],"column":c["column"]}));
            }
            observed["heldRevision"] = held.revision.clone();
        } else {
            eligible.extend(
                columns
                    .iter()
                    .filter(|c| c.get("indirect").is_none())
                    .cloned(),
            );
        }
        if !eligible.is_empty() {
            observed["columns"] = Value::Array(eligible);
            action["observation"] = observed;
        }
    }

    fn clear_model(&mut self) {
        self.activation = None;
        self.model = None;
        self.view["decision"] = Value::Null;
    }

    fn can_return_to_review(&self, result: &Value, route: Option<Uuid>) -> bool {
        self.route == route
            && self.bound["source"] == "automatic"
            && result["dispatched"] == false
            && result["kind"] != "cancelled"
    }

    // The service withdrew this reservation before dispatch. A human
    // approval must acquire a new attempt on the same proposal and lease.
    fn return_to_review(&mut self, result: &Value) -> Result<(), ()> {
        self.bound["source"] = json!("human");
        let binding = self.bound.as_object_mut().ok_or(())?;
        binding.remove("attemptId");
        binding.remove("access");
        binding.remove("verdict");
        binding.remove("modeGeneration");
        let view = self.view.as_object_mut().ok_or(())?;
        self.handed_off = false;
        view.remove("startedAt");
        view.remove("limitMs");
        view.remove("stopAtMs");
        view.remove("automatic");
        view.remove("stop");
        self.result = None;
        self.stop = None;
        self.activation = None;
        self.model = None;
        let kind = match result["kind"].as_str() {
            Some("views") => Some("view"),
            Some("foreign") => Some("foreign"),
            Some("relations") => Some("relation"),
            Some("routines") if result["custom"] == true => Some("custom"),
            Some("routines") => Some("function"),
            _ => None,
        };
        if let Some(kind) = kind {
            self.view["hold"] = json!({"kind":kind,"name":result["name"].as_str()});
        }
        // The run found the check out of date. A clear answer to fewer questions proves nothing now.
        if self.narrowed
            && (result["permissions"]["unresolved"] == true
                || self.reserved_revision.as_ref() != self.view.get("permissionRevision"))
        {
            self.view["decision"] = Value::Null;
        }
        if self.current_permissions(result) {
            self.inspection["refresh"] = json!(false);
            self.keep_hold(&result["permissions"], true);
        }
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
                handed_off: true,
                withheld: None,
                reserved_revision: None,
                prior_hits: Vec::new(),
                held: None,
                checked: Value::Null,
                late: HashSet::new(),
                narrowed: false,
                corrected: false,
                #[cfg(feature = "proof")]
                sent: true,
                profile,
                revision: Uuid::new_v4(),
                route: None,
                owner: Uuid::new_v4(),
                model: None,
                judge: Value::Null,
                activation: None,
                waiting: None,
                deadline: u64::MAX,
                bound: Value::Null,
                view: Value::Null,
                inspection: json!({}),
                result: Some(mpsc::channel().1),
                stop: None,
            },
        );
        reviews
    }

    /// Each card's reference, binding and whether an executor job holds it.
    #[cfg(test)]
    pub(super) fn waiting(&self) -> Vec<(Uuid, Value, bool)> {
        let cards = self.cards.iter();
        cards
            .map(|(r, c)| (*r, c.bound.clone(), c.result.is_some()))
            .collect()
    }

    #[cfg(test)]
    pub(super) fn mock_result(&mut self, reference: Uuid) -> mpsc::Sender<Value> {
        let (tx, rx) = mpsc::channel();
        self.cards.get_mut(&reference).unwrap().result = Some(rx);
        tx
    }

    // The driver's answer, ahead of the one from a database that does not exist.
    #[cfg(test)]
    pub(super) fn mock_check(&mut self, reference: Uuid, check: Value) {
        let card = self.cards.get_mut(&reference).unwrap();
        card.inspected(json!({"permissions":check}));
    }

    // Every request expires, or the Mac sleeps past every lease, before the next maintenance.
    #[cfg(test)]
    pub(super) fn lapse(&mut self, lease: bool) {
        for card in self.cards.values_mut() {
            if lease {
                card.deadline = now();
            } else {
                card.view["expiresAt"] = json!(now());
            }
        }
    }

    pub(super) fn holds(&self, profile: Uuid) -> bool {
        self.cards.values().any(|c| c.profile == profile)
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

    fn collect_checks(&mut self) -> bool {
        let before = self.checks.len();
        while let Some(i) = self.checks.iter().position(|(_, job)| job.is_finished()) {
            let (reference, job) = self.checks.swap_remove(i);
            let data = job.join().ok().and_then(Result::ok).unwrap_or(Value::Null);
            if let Some(card) = self.cards.get_mut(&reference)
                && card.inspection["refresh"] != true
            {
                card.inspected(data);
            }
        }
        self.checks.len() != before
    }

    // What ends without a word: a thread, or a model that loads.
    pub(super) fn unsettled(&self) -> bool {
        !self.checks.is_empty()
            || (self.cards.values()).any(|c| c.result.is_some() || c.waiting.is_some())
    }

    // From when the next check may start. Each one is paid for, so CHECKS may start together and
    // then one every CHECK_PACE, however soon the others end or are cancelled.
    fn next_check(&self) -> Option<Instant> {
        self.paced?.checked_sub(CHECK_PACE * (CHECKS - 1))
    }

    fn count_check(&mut self) {
        let now = Instant::now();
        self.paced = Some(self.paced.map_or(now, |at| at.max(now)) + CHECK_PACE);
    }

    pub(super) fn refresh_permissions(
        &mut self,
        id: Uuid,
        rules: &Value,
        changes: &[Value],
        corrected: Option<Uuid>,
    ) -> Vec<Value> {
        let mut ended = Vec::new();
        for (reference, card) in self.cards.iter_mut().filter(|(_, c)| c.profile == id) {
            if card.view["permissions"].is_null() {
                let before = excluded(&card.inspection["marks"]);
                card.late
                    .extend(excluded(&rules["marks"]).difference(&before).cloned());
            }
            card.inspection["marks"] = rules["marks"].clone();
            card.view["permissionRevision"] = rules["revision"].clone();
            ended.extend(card.end_narrowed());
            if Some(*reference) == corrected {
                card.activation = None;
                card.corrected = true;
                card.inspection["refresh"] = json!(false);
                if let Some(check) = card.view["permissions"].as_object_mut() {
                    check.remove("refreshing");
                }
            }
            if card.corrected {
                continue;
            }
            // A recheck can add warnings, but cannot create new evidence
            // that a mark held this request.
            if let Some(held) = &mut card.held {
                held.columns.retain(|column| {
                    !changes.iter().any(|edit| {
                        edit["schema"] == column["schema"]
                            && edit["table"] == column["table"]
                            && (edit.get("column").is_none() || edit["column"] == column["column"])
                    })
                });
                card.restrict_indirect_marks();
            }
            card.inspection["refresh"] = json!(true);
            if card.view["permissions"].is_object() {
                card.view["permissions"]["refreshing"] = json!(true);
            }
        }
        ended
    }

    pub(super) fn refresh_mode(&mut self, profile: Uuid, mode: &Value, generation: &Value) {
        let stale: Vec<_> = self
            .cards
            .iter()
            .filter_map(|(id, c)| {
                (c.profile == profile
                    && c.result.is_none()
                    && c.view["verdict"] != "read"
                    && c.view["modeGeneration"] != *generation)
                    .then_some(*id)
            })
            .collect();
        for old in stale {
            if self.confirmation.is_some_and(|(id, _, _)| id == old) {
                self.confirmation = None;
            }
            let mut card = self.cards.remove(&old).unwrap();
            let reference = Uuid::new_v4();
            card.view["reference"] = json!(reference);
            card.view["mode"] = mode.clone();
            card.view["modeGeneration"] = generation.clone();
            self.cards.insert(reference, card);
        }
    }

    pub(in crate::service) fn dispatched(&self, id: Uuid) -> bool {
        self.cards.values().any(|c| c.profile == id && c.handed_off)
    }

    pub(in crate::service) fn switched(&mut self, id: Uuid) {
        self.cards.retain(|_, card| card.profile != id);
        self.changed = true;
    }

    pub(super) fn retire(&mut self, id: Uuid) {
        self.cards
            .retain(|_, card| card.profile != id || card.handed_off);
    }

    pub fn reset(&mut self) {
        self.confirmation = None;
        self.cards.clear();
        self.turns.clear();
        self.executor = Executor::default();
    }

    pub fn snapshot(&self) -> Vec<&Value> {
        self.cards.values().map(|card| &card.view).collect()
    }

    pub(super) fn clear_stale(&mut self, profiles: &Profiles) -> Vec<Value> {
        self.cards
            .values_mut()
            .filter(|card| {
                card.model.is_some() && profiles.current(card.profile, card.revision).is_none()
            })
            .map(|card| {
                card.clear_model();
                card.bound["leaseId"].clone()
            })
            .collect()
    }

    pub(super) fn disarm(&mut self, profile: Uuid) {
        for card in self.cards.values_mut().filter(|c| c.profile == profile) {
            card.activation = None;
        }
    }

    pub(super) fn clear_model(&mut self) {
        for card in self.cards.values_mut() {
            card.clear_model();
        }
    }
}

fn stop_request(view: &Value, elapsed: u64) -> Option<String> {
    let limit = view["limitMs"].as_u64().unwrap_or_default();
    let clicked = view["stopAtMs"].as_u64();
    if limit > 0 && clicked.unwrap_or(elapsed) >= limit && view["stop"] != "committing" {
        return Some(format!(
            "auto-stop at the {} min limit set on this connection",
            limit / 60_000
        ));
    }
    let seconds = (clicked? + 500) / 1000;
    let duration = if seconds < 60 {
        format!("{seconds}s")
    } else {
        format!("{}m {}s", seconds / 60, seconds % 60)
    };
    Some(format!("the operator after {duration}"))
}

#[test]
fn first_stop_owns_the_note_even_when_the_server_answers_later() {
    let mut view = json!({"limitMs":60_000});
    assert_eq!(stop_request(&view, 59_999), None);
    assert_eq!(
        stop_request(&view, 60_000).unwrap(),
        "auto-stop at the 1 min limit set on this connection"
    );
    view["stopAtMs"] = json!(5500);
    assert_eq!(
        stop_request(&view, 61_000).unwrap(),
        "the operator after 6s"
    );
    assert_eq!(stop_request(&json!({"limitMs":0}), 3_600_000), None);
}

fn resolution(mut value: Value, stop: Option<String>) -> Result<(Value, Option<Value>), ()> {
    let dispatched = value["dispatched"] == true;
    let message = value["databaseMessage"].take();
    let detail = value["databaseDetail"].take();
    let mismatch = value["userMismatch"].take();
    let outcome = capped(value)?;
    if !dispatched {
        let note = mismatch
            .as_str()
            .filter(|_| stop.is_none())
            .map(|note| json!({"note":note}));
        return Ok((outcome, note));
    }
    let private = match (outcome["error"].as_str(), outcome["sqlstate"].as_str()) {
        (None | Some("execution_unknown"), _) => None,
        (Some(error), code) if code.is_some() || stop.is_some() => {
            let note = match code {
                Some(code) => {
                    let text = [message.as_str(), detail.as_str()]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join("\n");
                    format!("{code}  {}", if text.is_empty() { error } else { &text })
                }
                None => error.to_owned(),
            };
            let note = match stop {
                Some(who) => format!("Stop requested by {who}. The query then ended with: {note}"),
                None => note,
            };
            Some(json!({"note":note}))
        }
        _ => None,
    };
    Ok((outcome, private))
}

fn outcome_action(
    mut action: Value,
    value: Value,
    stop: Option<String>,
    withheld: Option<bool>,
    key: impl FnOnce() -> Option<[u8; 32]>,
) -> Result<Value, ()> {
    let primary = value["databaseMessage"].clone();
    let (mut outcome, mut private) = resolution(value, stop)?;
    if primary.is_string() && outcome["sqlstate"].is_string() {
        if withheld == Some(false) {
            outcome["databaseMessage"] = primary;
        } else if withheld == Some(true)
            && let Some(note) = &mut private
        {
            // A note can also contain a detail and a Stop reason. Never split it to share it.
            note["databaseMessage"] = primary;
        }
    }
    if (outcome["status"] == "approved" || private.is_some())
        && let Some(key) = key()
        && let Some(payload) = archive(
            true,
            &key,
            action["requestId"].as_str().ok_or(())?,
            &serde_json::to_vec(private.as_ref().unwrap_or(&outcome)).map_err(|_| ())?,
        )
    {
        action["archive"] = Value::String(String::from_utf8(payload).map_err(|_| ())?);
    }
    action["outcome"] = outcome;
    Ok(action)
}

fn unshared(outcome: &Value) -> Result<Value, ()> {
    if outcome["status"] == "approved" {
        let mut counts = json!({
            "status":"approved","rowCount":outcome["rowCount"],"truncated":outcome["truncated"],
            "sentCount":outcome["rows"].as_array().ok_or(())?.len()
        });
        if let Some(changed) = outcome.get("affectedRows") {
            counts["affectedRows"] = changed.clone();
        }
        Ok(counts)
    } else if outcome["error"] == "execution_unknown" {
        Ok(json!({"status":"failed","error":"execution_unknown"}))
    } else {
        Ok(json!({"status":"failed"}))
    }
}

// A rejected archive must not turn a known outcome into a lost attempt.
fn submit_outcome(
    mut action: Value,
    withheld: Option<bool>,
    mut send: impl FnMut(Value) -> Result<Value, ()>,
) -> Result<(), ()> {
    if withheld == Some(true) {
        action["outcome"] = unshared(&action["outcome"])?;
    }
    if action.get("archive").is_some() {
        if send(action.clone())? == json!({}) {
            return Ok(());
        }
        action.as_object_mut().ok_or(())?.remove("archive");
    }
    if withheld == Some(false)
        && (action["outcome"]["status"] == "approved" || action["outcome"]["sqlstate"].is_string())
    {
        action["outcome"] = unshared(&action["outcome"])?;
    }
    // A settled attempt can refuse a late outcome. Only a failed call needs a host reset.
    if send(action)? != json!({}) {
        eprintln!("The service refused a query outcome.");
    }
    Ok(())
}

#[test]
fn ask_seals_before_sharing_and_retries_with_counts_only() {
    let key = [42; 32];
    let row = "only-in-the-private-row";
    let primary = "only-in-the-private-error";
    let detail = "only-in-the-detail";
    let success = json!({"ok":true,"dispatched":true,"fields":[{"name":"v","typeOid":25}],
        "rows":[[row]],"affectedRows":2,"truncated":false});
    let failure = json!({"ok":false,"dispatched":true,"kind":"database","code":"23505",
        "databaseMessage":primary,"databaseDetail":detail});
    for (value, marker, counts) in [
        (
            success,
            row,
            json!({"status":"approved","rowCount":1,"sentCount":1,"truncated":false,"affectedRows":2}),
        ),
        (failure, primary, json!({"status":"failed"})),
    ] {
        for withheld in [Some(true), Some(false)] {
            for seal in [true, false] {
                let action = outcome_action(
                    json!({"requestId":"id"}),
                    value.clone(),
                    Some("private stop".into()),
                    withheld,
                    || seal.then_some(key),
                )
                .unwrap();
                let mut sent = vec![];
                submit_outcome(action, withheld, |frame| {
                    sent.push(frame);
                    Ok(if sent.last().unwrap().get("archive").is_some() {
                        Value::Null
                    } else {
                        json!({})
                    })
                })
                .unwrap();
                assert_eq!(sent.len(), 1 + usize::from(seal));
                assert_eq!(
                    sent.last().unwrap(),
                    &json!({"requestId":"id","outcome":counts})
                );
                let frames = json!(sent).to_string();
                assert!(!frames.contains(detail) && !frames.contains("private stop"));
                assert_eq!(frames.contains(marker), seal && withheld == Some(false));
                if seal {
                    let payload = sent[0]["archive"].as_str().unwrap();
                    let opened = archive(false, &key, "id", payload.as_bytes()).unwrap();
                    let text = String::from_utf8(opened).unwrap();
                    assert!(text.contains(marker));
                    if marker == primary {
                        assert!(text.contains(detail) && text.contains("private stop"));
                    }
                }
            }
        }
    }
}

#[test]
fn retries_only_a_refused_archive_and_checks_the_final_reply() {
    let mut sent = vec![];
    let action = json!({"requestId":"id","archive":"sealed","outcome":{"status":"failed"}});
    submit_outcome(action.clone(), None, |value| {
        sent.push(value);
        Ok(if sent.len() == 1 {
            Value::Null
        } else {
            json!({})
        })
    })
    .unwrap();
    assert_eq!(
        sent,
        [
            action.clone(),
            json!({"requestId":"id","outcome":{"status":"failed"}})
        ]
    );
    assert!(submit_outcome(action.clone(), None, |_| Ok(Value::Null)).is_ok());
    assert!(submit_outcome(action.clone(), None, |_| Err(())).is_err());
    assert!(
        submit_outcome(action, None, |value| {
            if value.get("archive").is_some() {
                Ok(Value::Null)
            } else {
                Err(())
            }
        })
        .is_err()
    );
}

#[test]
fn stop_before_dispatch_needs_no_archive() {
    let failed = crate::executor::failure("cancelled", false, None);
    let (outcome, private) = resolution(failed, Some("the operator after 1s".into())).unwrap();
    assert_eq!(outcome, json!({"status":"failed","error":"Stop requested"}));
    assert_eq!(private, None);
}

#[test]
fn only_a_private_note_can_name_the_user_before_dispatch() {
    let note = "The database user “nova” didn’t match “lino”.";
    let refused = json!({"ok":false,"kind":"connection","dispatched":false,"userMismatch":note});
    let (outcome, private) = resolution(refused.clone(), None).unwrap();
    assert_eq!(private, Some(json!({"note":note})));
    assert_eq!(
        outcome,
        capped(crate::executor::failure("connection", false, None)).unwrap()
    );
    assert_eq!(
        resolution(refused, Some("operator".into())).unwrap().1,
        None
    );
}

#[test]
fn server_text_is_only_in_the_private_receipt() {
    let (outcome, private) = resolution(
        json!({"ok":false,"dispatched":true,"kind":"database",
        "code":"23505","databaseMessage":"duplicate key","databaseDetail":"Key (id)=(42) already exists."}),
        None,
    )
    .unwrap();
    assert_eq!(
        outcome,
        json!({"status":"failed","error":"The query failed at execution.","sqlstate":"23505"})
    );
    assert_eq!(
        private.unwrap()["note"],
        "23505  duplicate key\nKey (id)=(42) already exists."
    );
}

fn capped(result: Value) -> Result<Value, ()> {
    if result["ok"] != true {
        // Only PostgreSQL's confirmed rollback makes a failure without SQLSTATE certain.
        let uncertain = result["dispatched"] == true
            && result["rolledBack"] != true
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
    crate::executor::receipt(result, MAX_BYTES).ok_or(())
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

    // The model still checking each card, in the order of `Reviews::snapshot`. It is read from
    // the state that decides whether a verdict counts and is never stored, so the verdict and
    // every invalidation end it in the same snapshot.
    pub(super) fn judging(&self, grants: &[Value]) -> Vec<Option<Value>> {
        // For a local model this reads its files, so one snapshot asks at most once.
        let current = LazyCell::new(|| self.model_revision());
        let source = |card: &Card| {
            let running = card.model.is_some()
                && card.result.is_none()
                && card.view["decision"].is_null()
                && self.check(card).is_ok()
                && grants
                    .iter()
                    .any(|g| g["allowed"] == 1 && g["generation"] == card.bound["generation"]);
            running.then(|| {
                let mut source = card.judge.clone();
                // Auto mode covers the read itself, not only its connection: it was submitted
                // under the current activation, and nothing has withdrawn it since.
                source["automatic"] = json!(self.delegated_under(card, || *current));
                source
            })
        };
        self.reviews.cards.values().map(source).collect()
    }

    fn delegated(&self, card: &Card) -> bool {
        self.delegated_under(card, || self.model_revision())
    }

    fn model_revision(&self) -> Option<Uuid> {
        self.model_for().map(|m| m.revision)
    }

    fn delegated_under(&self, card: &Card, current: impl FnOnce() -> Option<Uuid>) -> bool {
        self.armed.get(&card.profile).is_some_and(|mode| {
            Some(mode.token) == card.activation
                && mode.destination == card.revision
                && Some(mode.model) == card.model
                && current() == Some(mode.model)
                && self.access.ready().any(|id| id == card.profile)
        })
    }

    pub(super) fn correction(
        &mut self,
        profile: Uuid,
        reference: Uuid,
        mut input: Value,
    ) -> Result<Value, ()> {
        let card = self.reviews.cards.get(&reference).ok_or(())?;
        self.check(card)?;
        let card = self.reviews.cards.get_mut(&reference).ok_or(())?;
        if !card.begin_correction(profile, &input) {
            return Err(());
        }
        input.as_object_mut().ok_or(())?.remove("reference");
        input["requestId"] = card.bound["requestId"].clone();
        input["leaseId"] = card.bound["leaseId"].clone();
        Ok(input)
    }

    // Direct connections have no route ID. An opening that ends before handoff
    // must lose its approval even when the next login uses the same profile.
    pub(super) fn revisit_unsent(&mut self, id: Uuid) -> Result<(), ()> {
        let unsent: Vec<_> = self
            .reviews
            .cards
            .iter()
            .filter_map(|(reference, card)| {
                (card.profile == id && !card.handed_off).then_some(*reference)
            })
            .collect();
        for old in unsent {
            let mut card = self.reviews.cards.remove(&old).ok_or(())?;
            if self
                .reviews
                .confirmation
                .is_some_and(|(key, _, _)| key == old)
            {
                self.reviews.confirmation = None;
            }
            if card.result.is_some() {
                if self.review_call(card.bound.clone(), "withdraw")? != json!({}) {
                    continue;
                }
                card.return_to_review(&Value::Null)?;
            }
            let reference = Uuid::new_v4();
            card.view["reference"] = json!(reference);
            self.reviews.cards.insert(reference, card);
            self.reviews.changed = true;
        }
        Ok(())
    }

    pub(super) fn dispatch(&mut self, reference: Uuid, bound: &Value) -> Result<(), ()> {
        let card = self.reviews.cards.get(&reference).ok_or(())?;
        if card.bound != *bound
            || card.stop.is_some()
            || !self.access.ready().any(|id| id == card.profile)
            || (bound["access"] != "read" && !self.can_write(card.profile, card.revision))
        {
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
        let card = self.reviews.cards.get_mut(&reference).ok_or(())?;
        card.handed_off = true;
        if card.withheld.is_some() {
            card.withheld = Some(result["withheld"] != false);
        } else if result.get("withheld").is_some() {
            return Err(());
        }
        Ok(())
    }

    pub(super) fn open_archive(&mut self, query: Value) -> Result<Value, ()> {
        let request = query["requestId"].as_str().ok_or(())?.to_owned();
        let key = self.profiles.archive_key(false).ok_or(())?;
        let encoded = self.service()?.call(query)?;
        let bytes = archive(
            false,
            &key,
            &request,
            encoded.as_str().ok_or(())?.as_bytes(),
        )
        .ok_or(())?;
        serde_json::from_slice(&bytes).map_err(|_| ())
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
                return self.open_archive(json!({
                    "command":"archive", "profileId":id, "destinationRevision":revision, "requestId":request
                }));
            }
            let mut query =
                json!({"command":"history","profileId":id,"destinationRevision":revision});
            if let Some(cursor) = body.get("before") {
                query["before"] = cursor.clone();
            }
            if let Some(ids) = body.get("labelsFor") {
                query["labelsFor"] = ids.clone();
            }
            return self.service()?.call(query);
        }
        let reference: Uuid = serde_json::from_value(body["reference"].clone()).map_err(|_| ())?;
        let decision = body["decision"].as_str().ok_or(())?;
        let mut expected = json!({"action":"review","reference":reference,"decision":decision});
        let exempt = body["withoutAutoStop"] == true;
        if exempt && matches!(decision, "approve" | "confirm" | "run") {
            expected["withoutAutoStop"] = json!(true);
        }
        if decision == "run" || decision == "dismiss" {
            let token: Uuid = serde_json::from_value(body["token"].clone()).map_err(|_| ())?;
            let (prior, issued, choice) = self.reviews.confirmation.ok_or(())?;
            if (prior, issued) != (reference, token) {
                return Err(());
            }
            self.reviews.confirmation = None;
            expected["token"] = json!(token);
            if decision == "dismiss" {
                return (*body == expected).then_some(Value::Null).ok_or(());
            }
            if choice != exempt {
                return Err(());
            }
        }
        if matches!(decision, "approve" | "run" | "reject")
            && let Some(flags) = body.get("flags")
        {
            expected["flags"] = json!({"heavy":flags["heavy"].as_bool().ok_or(())?,
                "checked":flags["checked"].as_bool().ok_or(())?});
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
        if decision == "takeOver" {
            let card = self.reviews.cards.get(&reference).ok_or(())?;
            if card.result.is_some() || card.view["verdict"] != "read" {
                return Ok(json!(false));
            }
            self.check(card)?;
            // The supervisor takes the same lock. A verdict delivered during this call can
            // still inform the person, but it can no longer reserve the read.
            if self.review_call(card.bound.clone(), "takeOver")? != json!({}) {
                return Err(());
            }
            self.reviews.cards.get_mut(&reference).ok_or(())?.activation = None;
            return Ok(json!(true));
        }
        let card = self.reviews.cards.get_mut(&reference).ok_or(())?;
        if decision == "stop" {
            if card.stop.is_none() && card.result.is_some() {
                card.stop = Some(
                    self.reviews
                        .executor
                        .cancel(card.bound["attemptId"].as_str().ok_or(())?),
                );
                if card.view["stopAtMs"].is_null() {
                    card.view["stopAtMs"] =
                        json!(now().saturating_sub(card.view["startedAt"].as_u64().ok_or(())?));
                }
                card.view["stop"] = json!("pending");
            }
            return Ok(Value::Null);
        }
        if decision == "confirm" && card.result.is_none() && card.view["verdict"] == "unknown" {
            let token = Uuid::new_v4();
            if exempt && self.profiles.auto_stop_ms(card.profile).ok_or(())? == 0 {
                return Err(());
            }
            self.reviews.confirmation = Some((reference, token, exempt));
            return Ok(json!(token));
        }
        if !matches!(decision, "reject" | "approve" | "run") || card.result.is_some() {
            return Err(());
        }
        if decision == "reject" {
            let card = self.reviews.cards.remove(&reference).unwrap();
            self.check(&card)?;
            let mut action = card.bound.clone();
            card.observe(&mut action, false);
            card.record_findings(&mut action, &body["flags"]);
            if let Some(reason) = body.get("reason") {
                action["reason"] = reason.clone();
            }
            return (self.review_call(action, "reject")? == json!({}))
                .then_some(Value::Null)
                .ok_or(());
        }
        if (decision == "run") != (card.view["verdict"] == "unknown") {
            return Err(());
        }
        self.approve_card(reference, Some(body))
    }

    fn approve_card(&mut self, reference: Uuid, human: Option<&Value>) -> Result<Value, ()> {
        let automatic = human.is_none();
        let card = self.reviews.cards.get(&reference).ok_or(())?;
        if card.result.is_some() || (automatic && !self.delegated(card)) {
            return Err(());
        }
        self.check(card)?;
        // A click can predate the snapshot that restores Auto mode after a reconnect.
        if !automatic
            && (card.view["decision"].is_null() || card.clear_verdict())
            && self.delegated(card)
        {
            return Ok(json!("waiting"));
        }
        let conn = self
            .access
            .connection(&self.profiles, card.profile, card.revision)
            .ok_or(())?;
        #[cfg(feature = "proof")]
        if !crate::executor::isolated_database(&conn) {
            return Err(());
        }
        let mut limit = self.profiles.auto_stop_ms(card.profile).ok_or(())?;
        let mut approval = card.bound.clone();
        let access = match card.view["verdict"].as_str() {
            Some("read") => "read",
            Some("unknown") if !automatic => {
                approval["confirmed"] = json!(true);
                card.view["mode"].as_str().ok_or(())?
            }
            Some("write")
                if !automatic
                    && matches!(card.view["mode"].as_str(), Some("write" | "destructive")) =>
            {
                "write"
            }
            Some("destructive") if !automatic && card.view["mode"] == "destructive" => {
                "destructive"
            }
            _ => return Err(()),
        }
        .to_owned();
        if access != "read" && !self.can_write(card.profile, card.revision) {
            return Err(());
        }
        if card.view["verdict"] != "read" {
            approval["modeGeneration"] = card.view["modeGeneration"].clone();
        }
        if let Some(action) = human {
            card.observe(&mut approval, true);
            card.record_findings(&mut approval, &action["flags"]);
            if action["withoutAutoStop"] == true {
                if limit == 0 {
                    return Err(());
                }
                limit = 0;
                approval["withoutAutoStop"] = json!(true);
            }
        } else {
            approval["source"] = json!("automatic");
        }
        // Reservation spends the request. The host holds the executor until start.
        if !self.reviews.executor.has_capacity() {
            return Ok(json!("waiting"));
        }
        let reply = self.review_call(approval, if automatic { "auto" } else { "approve" })?;
        let attempt = reply["bound"]["attemptId"].as_str().ok_or(())?.to_owned();
        let mut card = self.reviews.cards.remove(&reference).ok_or(())?;
        if automatic {
            card.reserve_automatic();
        }
        card.bound["attemptId"] = json!(attempt);
        card.bound["access"] = json!(access);
        if card.view["verdict"] != "read" {
            card.bound["modeGeneration"] = card.view["modeGeneration"].clone();
        }
        // The reservation must agree with the verdict the card was claimed under.
        card.bound["verdict"] = card.view["verdict"].clone();
        if reply["bound"] != card.bound {
            return Err(());
        }
        let deadline = self
            .check(&card)
            .unwrap_or_default()
            .min(reply["deadline"].as_u64().ok_or(())?);
        let mut job = json!({"attemptId":attempt,"access":access,"sql":card.bound["sql"],"timeoutMs":limit,"maxRows":10000,"maxBytes":MAX_BYTES,"deadline":deadline});
        if automatic {
            // A missing plan must never turn an automatic job into a manual one.
            job["routineCheck"] = reply
                .get("routineCheck")
                .filter(|v| v.is_array())
                .cloned()
                .unwrap_or(json!(false));
            job["permissionCheck"] = json!({"plan":card.inspection["plan"],"marks":reply["marks"],
                "exempt":reply["exempt"]});
        }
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
                    if let Some(card) = state.reviews.cards.get_mut(&reference) {
                        card.view["startedAt"] = json!(now());
                    }
                    state.reviews.changed = true;
                    state.bell.ring();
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
        card.view["limitMs"] = json!(limit);
        self.reviews.cards.insert(reference, card);
        let bell = self.bell.clone();
        let reply = move |value| {
            let _ = tx.send(value);
            bell.ring();
        };
        let executor = &mut self.reviews.executor;
        if access == "read" {
            executor.run(conn, &job, deadline, Some(handoff), reply);
        } else {
            executor.run_change(conn, &job, deadline, Some(handoff), reply);
        }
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
        let exempt = card.exempt();
        let narrowed = exempt.is_some();
        if let Some(exempt) = exempt {
            action["exempt"] = exempt;
        }
        let reply = self
            .check(card)
            .and_then(|_| self.review_call(action, "evaluate"))
            .unwrap_or(Value::Null);
        if let Some(card) = self.reviews.cards.get_mut(&reference) {
            card.narrowed = narrowed;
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

    // A saved mark already holds this read, so no model is asked about it.
    fn hold_marked(&mut self, reference: Uuid) {
        let Some(card) = self.reviews.cards.get(&reference) else {
            return;
        };
        let covered = self.delegated(card);
        let mut action = card.bound.clone();
        action["revision"] = card.view["permissionRevision"].clone();
        let lease = card.bound["leaseId"].clone();
        let reply = self
            .check(card)
            .and_then(|_| self.review_call(action, "hold"))
            .unwrap_or(Value::Null);
        if let Some(card) = self.reviews.cards.get_mut(&reference) {
            card.waiting = None;
            card.clear_model();
            // No model speaks for this read any more, so the card must keep what settled it.
            card.keep_hold(&card.checked.clone(), covered && reply["held"] == true);
        }
        if reply.is_null() {
            self.clear_evaluations(Some(vec![lease]));
        }
    }

    // The lease runs on while the driver matches the saved choices, and while a local model
    // loads. A mark that applies settles the read at once. Otherwise start the review only when
    // the model can answer, so a cold start costs it no time.
    fn evaluate_waiting(&mut self) {
        let waiting: Vec<_> = self
            .reviews
            .cards
            .iter()
            .filter(|(_, c)| c.model.is_some() && c.result.is_none())
            .filter_map(|(&reference, c)| Some((reference, c.waiting?.elapsed())))
            .collect();
        if waiting.is_empty() {
            return;
        }
        let loaded = self.kev.settled();
        for (reference, waited) in waiting {
            let Some(card) = self.reviews.cards.get_mut(&reference) else {
                continue;
            };
            let ready = loaded || card.judge["model"] != KEV.id;
            let resolved = !card.has_choices() || card.resolved();
            if resolved && card.has_choices() && card.marked() {
                self.hold_marked(reference);
            } else if (ready || waited >= LOAD_WAIT) && (resolved || waited >= MARK_WAIT) {
                card.waiting = None;
                if !ready {
                    card.activation = None;
                }
                self.evaluate_card(reference);
            } else {
                continue;
            }
            self.reviews.changed = true;
        }
    }

    pub(super) fn update_reviews(&mut self, look: bool) -> Result<Turn, ()> {
        let ended = self.collect_results()?;
        if look || ended {
            // Verdicts and cancellations come with the renewal.
            if !self.reviews.cards.is_empty() {
                self.maintain()?;
            }
            self.approve_cleared();
            self.queue_turns();
        }
        self.claim_waiting()?;
        self.evaluate_waiting();
        self.inspect();
        Ok(Turn {
            changed: std::mem::take(&mut self.reviews.changed) || ended,
            ..Turn::default()
        })
    }

    fn collect_results(&mut self) -> Result<bool, ()> {
        let mut changed = self.reviews.collect_checks();
        let mut finished = vec![];
        for (reference, card) in &mut self.reviews.cards {
            let before = card.view["stop"].clone();
            if card.result.is_some()
                && card.bound["attemptId"]
                    .as_str()
                    .is_some_and(|id| self.reviews.executor.committing(id))
            {
                card.view["stop"] = json!("committing");
            }
            if let Some(Ok(stop)) = card.stop.as_ref().map(Receiver::try_recv) {
                card.view["stop"] = stop["kind"].clone();
                if stop["kind"] == "error" {
                    card.stop = None;
                }
            }
            changed |= card.view["stop"] != before;
            if let Some(Ok(value)) = card.result.as_ref().map(Receiver::try_recv) {
                finished.push((*reference, value));
            }
        }
        changed |= !finished.is_empty();
        for (reference, value) in finished {
            // A renewal on the way can have dropped a card whose lease ended, and its outcome with it.
            let Some(mut card) = self.reviews.cards.remove(&reference) else {
                continue;
            };
            if card.can_return_to_review(&value, self.access.route_id(card.profile, card.revision))
            {
                let mut withdrawal = card.bound.clone();
                withdrawal["permissionHold"] = json!(card.permission_hold(&value));
                if self.review_call(withdrawal, "withdraw")? == json!({}) {
                    card.return_to_review(&value)?;
                    self.reviews.cards.insert(reference, card);
                    continue;
                }
            }
            let elapsed = now().saturating_sub(card.view["startedAt"].as_u64().ok_or(())?);
            // A delayed receipt alone is no evidence that the limit fired.
            let timed = matches!(value["kind"].as_str(), Some("timeout" | "cancelled"));
            let stop = stop_request(&card.view, if timed { elapsed } else { 0 });
            // Before dispatch only the fixed refusal is public, even on a failed seal.
            let withheld = if value["dispatched"] == false && value["ok"] != true {
                None
            } else {
                card.withheld
            };
            let action = outcome_action(card.bound, value, stop, withheld, || {
                self.profiles.archive_key(true)
            })?;
            submit_outcome(action, withheld, |action| {
                self.review_call(action, "resolve")
            })?;
        }
        Ok(changed)
    }

    // Renews the host's lease and every card's in one transaction, so that no sleep can end one
    // before the other, and reads the verdicts that have come.
    pub(super) fn maintain(&mut self) -> Result<(), ()> {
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
        let service = self.service.as_mut().ok_or(())?;
        let input = json!({"command":"maintain","leases":leases});
        let mut renewal = service.call(input.clone())?;
        let mut changed = renewal.is_null();
        if changed {
            service.attach(&self.profiles)?;
            self.access.distrust();
            renewal = service.call(input)?;
        }
        service.renew(&renewal)?;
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
                let decision = json!({"model":update["model"],"name":update["name"],
                    "concerns":update["concerns"],"reason":update["reason"]});
                changed |= card.view["decision"] != decision;
                card.view["decision"] = decision;
            }
            let live = card.deadline > now();
            if !live && let Some(id) = card.bound["attemptId"].as_str() {
                self.reviews.executor.interrupt(id);
            }
            changed |= !live;
            live
        });
        self.reviews.changed |= changed;
        Ok(())
    }

    // Sends the reads that Auto mode covers and whose check raised nothing.
    fn approve_cleared(&mut self) {
        let candidates = self
            .reviews
            .cards
            .iter()
            .filter_map(|(&reference, c)| {
                (c.activation.is_some() && c.result.is_none() && c.clear_verdict())
                    .then_some(reference)
            })
            .collect::<Vec<_>>();
        let mut manual = vec![];
        for reference in candidates {
            match self.approve_card(reference, None) {
                // Every place of the executor is taken. Its next answer brings another look.
                Ok(reply) if reply == "waiting" => continue,
                Ok(_) => (),
                Err(()) => {
                    if let Some(card) = self.reviews.cards.get_mut(&reference) {
                        card.activation = None;
                        card.model = None;
                        manual.push(card.bound["leaseId"].clone());
                    }
                }
            }
            self.reviews.changed = true;
        }
        // A failed local approval can leave a passing review in the service.
        // Release its hold on attention while keeping the result on the card.
        self.clear_evaluations(Some(manual));
    }

    // Gives each connected database one turn, after the one served last, so that a full window
    // does not serve the same one again. A backlog keeps the turns it already has.
    fn queue_turns(&mut self) {
        let mut ready: Vec<_> = self.access.ready().collect();
        ready.sort();
        ready.dedup();
        let first = ready.partition_point(|id| Some(*id) <= self.reviews.served);
        ready.rotate_left(first);
        for id in ready {
            if !self.reviews.turns.contains(&id) {
                self.reviews.turns.push_back(id);
            }
        }
    }

    // Takes a few requests, one per connection in turn, and leaves the rest to the next turn:
    // a click or a Stop must not wait for a whole backlog.
    fn claim_waiting(&mut self) -> Result<(), ()> {
        let start = Instant::now();
        let mut taken = 0;
        while taken < SLICE && start.elapsed() < SLICE_TIME {
            if self.reviews.cards.len() >= CARDS {
                self.reviews.turns.clear();
            }
            if !self.claimable() {
                break;
            }
            let Some(profile) = self.reviews.turns.pop_front() else {
                break;
            };
            if !self.access.ready().any(|id| id == profile) || !self.claim(profile)? {
                continue;
            }
            taken += 1;
            self.reviews.changed = true;
            self.reviews.served = Some(profile);
            self.reviews.turns.push_back(profile);
        }
        Ok(())
    }

    // When the requests that wait can be taken: now, or when the next check may start.
    pub(super) fn next_claim(&self) -> Option<Instant> {
        if self.reviews.turns.is_empty() {
            return None;
        }
        let now = Instant::now();
        let held = (self.reviews.next_check()).filter(|&at| at > now && self.model_for().is_some());
        Some(held.unwrap_or(now))
    }

    pub(super) fn claimable(&self) -> bool {
        self.next_claim().is_some_and(|at| at <= Instant::now())
    }

    fn claim(&mut self, profile: Uuid) -> Result<bool, ()> {
        let revision = self.profiles.revision(profile).ok_or(())?;
        let opened = self.profiles.setup(profile).is_some();
        if opened && self.access.route_id(profile, revision).is_none() {
            return Ok(false);
        }
        let mut claim = json!({"command":"claim","profileId":profile,"destinationRevision":revision,"opened":opened});
        let model = self.model_for().map(|m| {
            claim["model"] = m.input();
            m.revision
        });
        let reply = self.service()?.call(claim)?;
        if reply.is_null() {
            return Ok(false);
        }
        if reply["profileId"] != json!(profile) || reply["destinationRevision"] != json!(revision) {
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
        let view = json!({
            "mode":reply["mode"],"modeGeneration":reply["modeGeneration"],
            "permissionRevision":reply["revision"], "id":reply["requestId"], "reference":reference, "sql":reply["sql"],
            "profileId":profile, "destinationRevision":revision, "intent":reply["intent"], "verdict":reply["verdict"],
            "createdAt":reply["createdAt"], "expiresAt":reply["expiresAt"],
            "sessionId":reply["sessionId"], "session":{
                "sessionId":reply["sessionId"], "sessionLabel":reply["sessionLabel"],
                "project":agent.name(), "harness":agent.client, "harnessVersion":null,
            }
        });
        let model = model.filter(|_| reply["planned"].is_object() && reply["verdict"] == "read");
        if model.is_some() {
            self.reviews.count_check();
        }
        let local = self.profiles.registry().uses(KEV.id);
        self.reviews.cards.insert(
            reference,
            Card {
                handed_off:false,
                withheld: agent.ask.then_some(true),
                reserved_revision: None,
                prior_hits: Vec::new(),
                held: None,
                checked: Value::Null,
                late: HashSet::new(),
                narrowed: false,
                corrected: false,
                #[cfg(feature = "proof")]
                sent: false,
                profile,
                revision,
                route: self.access.route_id(profile, revision),
                owner,
                model,
                judge: reply["planned"].clone(),
                waiting: None,
                activation: model.and_then(|_| {
                    serde_json::from_value(reply["automatic"]["activation"].clone()).ok()
                }),
                deadline,
                bound,
                view,
                inspection: json!({"relations":reply["relations"],"plan":reply["permissionPlan"],"marks":reply["marks"]}),
                result: None,
                stop: None,
            },
        );
        // A cloud model has nothing to wait for unless a saved choice can spare it the read.
        let card = self.reviews.cards.get_mut(&reference).ok_or(())?;
        if local || card.has_choices() {
            card.waiting = card.model.map(|_| Instant::now());
        } else {
            self.evaluate_card(reference);
        }
        Ok(true)
    }

    // Keep waiting work on its card. Removal or approval cancels a queued
    // inspection without dropping the next card's column information.
    fn inspect(&mut self) {
        let checks = &mut self.reviews.checks;
        for (&reference, card) in &mut self.reviews.cards {
            if checks.len() >= 4 {
                break;
            }
            if card.result.is_some() || !self.access.ready().any(|id| id == card.profile) {
                continue;
            }
            if card.needs_inspection() && !checks.iter().any(|(id, _)| *id == reference) {
                let Some(conn) =
                    self.access
                        .connection(&self.profiles, card.profile, card.revision)
                else {
                    continue;
                };
                let probes = self.probes.clone();
                card.inspection["refresh"] = json!(false);
                let relations = card.inspection.clone();
                checks.push((
                    reference,
                    std::thread::spawn(move || probes.probe(conn, relations)),
                ));
            }
        }
    }
}

#[test]
fn history_keeps_only_the_displayed_categories_even_after_a_correction() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let card = reviews.cards.values_mut().next().unwrap();
    let record = |card: &Card, checked| {
        let mut action = json!({});
        card.record_findings(&mut action, &json!({"checked":checked}));
        action
    };
    assert_eq!(record(card, false), json!({}));
    card.corrected = true;
    card.view = json!({"permissions":{"hits":[{"column":"x","property":"client_data"},
        {"column":"y","property":"client_data"},{"property":"always_ask"}]},
        "decision":{"model":"demo","concerns":null,"reason":"size"}});
    assert_eq!(record(card, false), json!({"marks":["client_data"]}));
    assert_eq!(
        record(card, true),
        json!({"marks":["client_data"],"check":{"model":"demo","concerns":null,"reason":"size"}})
    );
    for concerns in [json!([]), json!(["secret_disclosure"])] {
        card.view["decision"] = json!({"model":"demo","concerns":concerns});
        assert_eq!(
            record(card, true)["check"],
            json!({"model":"demo","concerns":concerns})
        );
    }
}

#[test]
fn corrections_require_the_current_waiting_card_and_one_of_its_columns() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let card = reviews.cards.values_mut().next().unwrap();
    let column = json!({"schema":"public","table":"contacts","column":"email"});
    card.view =
        json!({"permissionRevision":"now","permissions":{"unresolved":false,"columns":[column]}});
    let mut input = json!({"revision":"now","changes":[column]});
    assert!(!card.begin_correction(profile, &input));
    card.result = None;
    card.activation = Some(Uuid::new_v4());
    card.view["permissions"]["refreshing"] = json!(true);
    assert!(!card.begin_correction(profile, &input));
    assert!(card.activation.is_some());
    card.view["permissions"]["refreshing"] = json!(false);
    assert!(card.begin_correction(profile, &input));
    assert!(card.activation.is_none());
    assert!(!card.begin_correction(Uuid::new_v4(), &input));
    input["revision"] = json!("stale");
    assert!(!card.begin_correction(profile, &input));
    input["revision"] = json!("now");
    input["changes"][0]["table"] = json!("other");
    assert!(!card.begin_correction(profile, &input));
}

#[test]
fn corrections_keep_the_review_and_disarm_only_this_request() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    let profile = card.profile;
    card.activation = Some(Uuid::new_v4());
    card.result = None;
    card.view = json!({"decision":{"concerns":[]},"permissions":{"hits":[{"property":"personal_data"}],"unresolved":false,"columns":[{"schema":"public","table":"contacts","column":"email"}]}});
    let before = card.view.clone();
    reviews.refresh_permissions(
        profile,
        &json!({"revision":"edited","marks":[]}),
        &[json!({"schema":"public","table":"contacts","column":"email"})],
        Some(reference),
    );
    reviews.refresh_permissions(
        profile,
        &json!({"revision":"other","marks":[]}),
        &[json!({"schema":"public","table":"deliveries","column":"status"})],
        Some(Uuid::new_v4()),
    );
    let card = reviews.cards.get_mut(&reference).unwrap();
    assert!(card.result.is_none() && card.activation.is_none());
    assert_eq!(card.view["decision"], before["decision"]);
    assert_eq!(card.view["permissions"], before["permissions"]);
    let mut action = json!({});
    card.observe(&mut action, false);
    assert_eq!(action, json!({}));
}

#[test]
fn a_mode_change_invalidates_only_that_profiles_waiting_changes_and_confirmation() {
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let mut reviews = Reviews::with_read(a);
    reviews.cards.append(&mut Reviews::with_read(b).cards);
    for card in reviews.cards.values_mut() {
        card.result = None;
        card.view = json!({"verdict":"unknown","mode":"read","modeGeneration":"old"});
    }
    let reference = |reviews: &Reviews, profile| {
        *reviews
            .cards
            .iter()
            .find(|(_, c)| c.profile == profile)
            .unwrap()
            .0
    };
    let first = reference(&reviews, a);
    let second = reference(&reviews, b);
    reviews.confirmation = Some((first, Uuid::new_v4(), true));
    reviews.refresh_mode(b, &json!("write"), &json!("new"));
    assert_ne!(reference(&reviews, b), second);
    assert_eq!(reference(&reviews, a), first);
    assert_eq!(reviews.confirmation.unwrap().0, first);
    reviews.refresh_mode(a, &json!("read"), &json!("new"));
    assert_ne!(reference(&reviews, a), first);
    assert!(reviews.confirmation.is_none());
}

#[test]
fn indirect_marks_require_a_hold_and_never_count_on_rejection() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let card = reviews.cards.values_mut().next().unwrap();
    card.result = None;
    card.view = json!({"permissionRevision":"original"});
    card.reserve_automatic();
    let direct = json!({"schema":"public","table":"visible","column":"id"});
    let base = json!({"schema":"public","table":"contacts","column":"phone"});
    let mut indirect = base.clone();
    indirect["indirect"] = json!(["personal_data"]);
    let check = json!({"unresolved":false,"columns":[direct,indirect]});
    card.view["permissions"] = check.clone();
    card.restrict_indirect_marks();
    assert_eq!(card.view["permissions"]["columns"], json!([direct]));
    let mut input = json!({"revision":"original","changes":[base]});
    input["changes"][0]["property"] = json!("personal_data");
    assert!(!card.begin_correction(profile, &input));
    card.return_to_review(&json!({"kind":"permissions","permissions":check}))
        .unwrap();
    card.restrict_indirect_marks();
    let mut reject = json!({});
    card.observe(&mut reject, false);
    assert_eq!(reject["observation"]["columns"], json!([direct]));
    let mut approve = json!({});
    card.observe(&mut approve, true);
    assert_eq!(approve["observation"]["columns"], json!([direct, base]));
    assert!(card.begin_correction(profile, &input));
    input["changes"][0]["property"] = json!("client_data");
    assert!(!card.begin_correction(profile, &input));
}

#[test]
fn only_unchanged_columns_from_the_hold_count_across_edits() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    let email = json!({"schema":"public","table":"contacts","column":"email"});
    let phone = json!({"schema":"public","table":"contacts","column":"phone"});
    let original = json!({"column":"email","property":"personal_data"});
    let check = json!({"unresolved":false,"columns":[email, phone],"hits":[original]});
    card.view = json!({"permissionRevision":"original"});
    card.reserve_automatic();
    let hold = json!({"kind":"permissions","permissions":check});
    assert!(card.permission_hold(&hold));
    assert!(
        !card.permission_hold(&json!({"kind":"permissions","permissions":{"unresolved":true}}))
    );
    assert!(!card.permission_hold(&json!({"kind":"routines","permissions":check})));
    card.view["permissionRevision"] = json!("changed_during_reservation");
    assert!(!card.permission_hold(&hold));
    card.view["permissionRevision"] = json!("original");
    card.return_to_review(&hold).unwrap();
    reviews.refresh_permissions(
        profile,
        &json!({"revision":"other","marks":[]}),
        &[json!({"schema":"public","table":"deliveries","column":"status"})],
        None,
    );
    let card = reviews.cards.get(&reference).unwrap();
    let mut immediate = json!({});
    card.observe(&mut immediate, true);
    assert_eq!(immediate["observation"]["columns"], json!([email, phone]));
    assert_eq!(card.view["permissions"]["hits"], check["hits"]);
    assert!(card.needs_inspection());
    reviews.refresh_permissions(
        profile,
        &json!({"revision":"updated","marks":[]}),
        std::slice::from_ref(&phone),
        None,
    );
    let card = reviews.cards.get_mut(&reference).unwrap();
    let added = json!({"column":"phone","property":"client_data"});
    card.inspection["refresh"] = json!(false);
    card.inspected(
        json!({"permissions":{"unresolved":false,"hits":[added],"columns":[email,phone]}}),
    );
    assert_eq!(card.view["permissions"]["hits"], json!([added, original]));
    let mut action = json!({});
    card.observe(&mut action, true);
    assert_eq!(
        action["observation"],
        json!({"columns":[email],"revision":"updated","heldRevision":"original"})
    );
    card.view["permissions"]["unresolved"] = json!(true);
    let mut unresolved = json!({});
    card.observe(&mut unresolved, true);
    assert_eq!(unresolved, json!({}));
}

#[test]
fn disarming_keeps_manual_checks_on_the_same_profile() {
    let (root, conn) = crate::opening::tests::fixture();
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
    assert!(reviews.clear_stale(&profiles).is_empty());
    reviews.disarm(profile);
    for card in reviews.cards.values() {
        assert!(card.activation.is_none());
        assert_eq!(card.model, Some(model));
        assert_eq!(card.view["decision"]["concerns"], json!([]));
    }
}

#[test]
fn a_closed_route_cannot_reopen_an_unsent_attempt() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let route = Uuid::new_v4();
    let card = reviews.cards.values_mut().next().unwrap();
    card.bound = json!({"source":"automatic"});
    card.route = Some(route);
    let refused = json!({"kind":"connection","dispatched":false});
    assert!(card.can_return_to_review(&refused, Some(route)));
    assert!(
        !card.can_return_to_review(&json!({"kind":"cancelled","dispatched":false}), Some(route))
    );
    assert!(
        !card.can_return_to_review(&json!({"kind":"connection","dispatched":true}), Some(route))
    );
    reviews.retire(profile);
    let running = reviews.cards.values().next().unwrap();
    assert!(!running.can_return_to_review(&refused, None));
    assert!(!running.can_return_to_review(&refused, Some(Uuid::new_v4())));
    assert_eq!(capped(refused).unwrap()["status"], "failed");
}

#[test]
fn a_save_before_reservation_does_not_invalidate_the_driver_hold() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    card.result = None;
    card.view = json!({"permissionRevision":"initial"});
    let marks = json!({"revision":"before","marks":[]});
    reviews.refresh_permissions(profile, &marks, &[], None);
    let card = reviews.cards.get_mut(&reference).unwrap();
    card.reserve_automatic();
    let column =
        json!({"schema":"public","table":"contacts","column":"email","indirect":["personal_data"]});
    let result =
        json!({"kind":"permissions","permissions":{"unresolved":false,"columns":[column]}});
    assert!(card.permission_hold(&result));
    card.return_to_review(&result).unwrap();
    let mut approve = json!({});
    card.observe(&mut approve, true);
    assert_eq!(approve["observation"]["heldRevision"], "before");
    assert_eq!(card.view["permissions"]["columns"], json!([column]));
}

#[test]
fn correction_preserves_permission_evidence_without_losing_the_first_facts() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    card.result = None;
    let check = json!({"unresolved":false,"hits":[{"property":"client_data"}]});
    card.view = json!({"permissions":check});
    reviews.refresh_permissions(
        profile,
        &json!({"revision":"edited","marks":[]}),
        &[],
        Some(reference),
    );
    assert!(reviews.cards[&reference].needs_inspection());
    let facts = json!([{"columns":["email"]}]);
    let data = json!({"facts":facts,"permissions":{"unresolved":false,"hits":[]}});
    reviews
        .checks
        .push((reference, std::thread::spawn(move || Ok(data))));
    crate::opening::tests::wait(|| reviews.checks[0].1.is_finished());
    reviews.collect_checks();
    let card = &reviews.cards[&reference];
    assert!(!card.needs_inspection());
    assert_eq!(card.view["facts"], facts);
    assert_eq!(card.view["permissions"], check);
    let mut reject = json!({});
    card.observe(&mut reject, false);
    assert_eq!(reject, json!({}));
}

#[test]
fn a_waiting_card_keeps_its_findings_until_the_new_inspection_finishes() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    card.result = None;
    let hit =
        json!({"schema":"public","table":"contacts","column":"email","property":"personal_data"});
    let facts = json!([{"columns":["email"]}]);
    card.view = json!({"facts":facts,"permissions":{"unresolved":false,"hits":[hit]}});
    let refresh = |reviews: &mut Reviews, data: Value| {
        reviews.refresh_permissions(profile, &json!({"marks":[]}), &[], None);
        let view = &reviews.cards[&reference].view;
        assert_eq!(view["facts"], facts);
        assert!(
            view["permissions"]["hits"]
                .as_array()
                .unwrap()
                .contains(&hit)
        );
        assert_eq!(view["permissions"]["refreshing"], true);
        reviews.cards.get_mut(&reference).unwrap().inspection["refresh"] = json!(false);
        reviews
            .checks
            .push((reference, std::thread::spawn(move || Ok(data))));
        crate::opening::tests::wait(|| reviews.checks[0].1.is_finished());
        reviews.collect_checks();
        assert!(
            reviews.cards[&reference].view["permissions"]
                .get("refreshing")
                .is_none()
        );
    };
    refresh(&mut reviews, Value::Null);
    let failed = &reviews.cards[&reference].view["permissions"];
    assert_eq!(failed["unresolved"], true);
    assert_eq!(failed["hits"], json!([hit]));
    let partial =
        json!({"schema":"public","table":"contacts","column":"company","property":"client_data"});
    let another =
        json!({"schema":"public","table":"contacts","column":"phone","property":"personal_data"});
    refresh(
        &mut reviews,
        json!({"permissions":{"unresolved":true,"hits":[partial,another]}}),
    );
    let hits = reviews.cards[&reference].view["permissions"]["hits"]
        .as_array()
        .unwrap();
    assert!(hits.contains(&hit) && hits.contains(&partial));
    refresh(&mut reviews, Value::Null);
    let hits = reviews.cards[&reference].view["permissions"]["hits"]
        .as_array()
        .unwrap();
    assert!(hits.contains(&hit) && hits.contains(&partial) && hits.contains(&another));
    let latest = json!({"unresolved":false,"hits":[]});
    refresh(&mut reviews, json!({"facts":facts,"permissions":latest}));
    assert_eq!(reviews.cards[&reference].view["permissions"], latest);
}

#[test]
fn removing_the_last_mark_clears_a_waiting_writes_possible_hit() {
    let profile = Uuid::new_v4();
    let mut reviews = Reviews::with_read(profile);
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    card.result = None;
    let hit =
        json!({"schema":"public","table":"orders","column":"status","property":"personal_data"});
    card.view =
        json!({"verdict":"write","permissions":{"unresolved":true,"hits":[hit],"columns":[]}});
    reviews.refresh_permissions(profile, &json!({"marks":[]}), &[hit], None);
    let card = reviews.cards.get_mut(&reference).unwrap();
    assert_eq!(card.view["permissions"]["refreshing"], true);
    let cleared = json!({"unresolved":false,"columns":[],"hits":[]});
    card.inspected(json!({"permissions":cleared}));
    assert_eq!(card.view["permissions"], cleared);
}

#[test]
fn facts_arriving_during_a_reservation_survive_a_routine_hold() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let (&reference, card) = reviews.cards.iter_mut().next().unwrap();
    card.bound = json!({"source":"automatic","attemptId":"old","access":"read"});
    card.view = json!({"decision":{"concerns":[]},"automatic":true});
    reviews.checks.push((
        reference,
        std::thread::spawn(|| Ok(json!({"facts":[{"columns":["email"]}]}))),
    ));
    crate::opening::tests::wait(|| reviews.checks[0].1.is_finished());
    reviews.collect_checks();
    let card = reviews.cards.get_mut(&reference).unwrap();
    card.return_to_review(&json!({"kind":"routines"})).unwrap();
    assert_eq!(card.view["facts"][0]["columns"][0], "email");
}

#[test]
fn a_relation_hold_reaches_the_card_without_a_permission_hold() {
    for (kind, shown) in [
        ("views", "view"),
        ("foreign", "foreign"),
        ("relations", "relation"),
    ] {
        let mut reviews = Reviews::with_read(Uuid::new_v4());
        let card = reviews.cards.values_mut().next().unwrap();
        card.bound = json!({"requestId":"one","leaseId":"same","sql":"SELECT 1",
            "source":"automatic","access":"read","attemptId":"old"});
        card.view = json!({"id":"one","decision":{"concerns":[]}});
        let hold = json!({"kind":kind,"dispatched":false,
            "name":"public.monthly"});
        assert!(!card.permission_hold(&hold));
        card.return_to_review(&hold).unwrap();
        assert_eq!(
            card.view["hold"],
            json!({"kind":shown,"name":"public.monthly"})
        );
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
        "source":"automatic","access":"read","verdict":"read","attemptId":"old"});
    card.view = json!({"id":"one","decision":{"concerns":[]},"automatic":true,
        "startedAt":1,"stop":"pending"});
    card.return_to_review(&json!({"kind":"routines"})).unwrap();
    assert_eq!(
        card.bound,
        json!({"requestId":"one","leaseId":"same","sql":"SELECT 1","source":"human"})
    );
    assert_eq!(
        card.view,
        json!({"id":"one","decision":{"concerns":[]},"hold":{"kind":"function","name":null}})
    );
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
    let mut rolled = crate::executor::failure("cancelled", true, None);
    assert_eq!(
        capped(rolled.clone()).unwrap()["error"],
        "execution_unknown"
    );
    rolled["rolledBack"] = json!(true);
    assert_eq!(
        capped(rolled).unwrap(),
        json!({"status":"failed","error":"Stop requested"})
    );
}

#[test]
fn keeps_a_change_receipt_past_the_cut() {
    let change = json!({"ok":true,"fields":[{"name":"id","typeOid":23}],"rows":[["1"]],
        "truncated":true,"rowCount":3,"affectedRows":3});
    assert_eq!(
        capped(change).unwrap(),
        json!({"status":"approved","fields":[{"name":"id","typeOid":23}],"rows":[["1"]],
            "truncated":true,"rowCount":3,"affectedRows":3})
    );
    let silent =
        json!({"ok":true,"fields":[],"rows":[],"truncated":false,"rowCount":0,"affectedRows":2});
    assert_eq!(capped(silent).unwrap()["affectedRows"], 2);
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

#[test]
fn only_a_certain_data_mark_spares_the_model_a_read() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let card = reviews.cards.values_mut().next().unwrap();
    card.view = json!({"permissionRevision":"now"});
    let choices = |marks| {
        let mut card = Reviews::with_read(Uuid::new_v4());
        let card = card.cards.values_mut().next().unwrap();
        card.inspection = json!({"plan":{"sources":[{"name":"members"}]},"marks":marks});
        card.has_choices()
    };
    let mark =
        |property: &str, value: bool| json!({"table":"members","property":property,"value":value});
    assert!(!choices(json!([])));
    assert!(!choices(json!([
        mark("always_ask", true),
        mark("client_data", false)
    ])));
    let elsewhere = |mut mark: Value| {
        mark["table"] = json!("teams");
        json!([mark])
    };
    // A view or a partition can lead to a Yes. A No only counts on a table the read names.
    let yes = mark("client_data", true);
    assert!(choices(json!([yes])) && choices(elsewhere(yes)));
    let mut no = mark("personal_data", false);
    no["excluded"] = json!(true);
    assert!(choices(json!([no])) && !choices(elsewhere(no)));
    // Nothing is known before the driver answers, nor once an edit asks for a new answer.
    assert!(!card.resolved());
    for (unresolved, property, held) in [
        (false, "client_data", true),
        (false, "personal_data", true),
        (false, "always_ask", false),
        (true, "client_data", false),
    ] {
        card.view["permissions"] = Value::Null;
        let hits = json!([{"schema":"public","table":"members","property":property}]);
        card.inspected(json!({"permissions":{"unresolved":unresolved,"hits":hits}}));
        assert!(card.resolved());
        assert_eq!(card.marked(), held, "{property} {unresolved}");
    }
    card.view["permissions"]["refreshing"] = json!(true);
    assert!(!card.resolved());
}

#[test]
fn an_edit_ends_a_check_that_skipped_a_question_but_keeps_its_alert() {
    let profile = Uuid::new_v4();
    let places = json!([{"at":7,"property":"client_data"}]);
    let check = json!({"permissions":{"unresolved":false,"hits":[],"exempt":places}});
    let clear = json!({"concerns":[]});
    let alert = json!({"concerns":["secret"]});
    for (decision, narrowed, ends, stays) in [
        (Value::Null, true, true, Value::Null),
        (clear.clone(), true, true, Value::Null),
        (alert.clone(), true, false, alert),
        (clear.clone(), false, false, clear),
    ] {
        let mut reviews = Reviews::with_read(profile);
        let card = reviews.cards.values_mut().next().unwrap();
        card.result = None;
        card.bound = json!({"leaseId":"lease"});
        card.view = json!({"permissionRevision":"before"});
        card.inspected(check.clone());
        // The window never needs the places.
        assert!(card.view["permissions"]["exempt"].is_null());
        assert_eq!(
            card.exempt(),
            Some(json!({"revision":"before","places":places}))
        );
        card.view["decision"] = decision;
        (card.narrowed, card.activation) = (narrowed, Some(Uuid::new_v4()));
        let rules = json!({"revision":"after","marks":[]});
        let ended = reviews.refresh_permissions(profile, &rules, &[], None);
        assert_eq!(ended, vec![json!("lease"); usize::from(ends)]);
        let card = reviews.cards.values_mut().next().unwrap();
        assert_eq!(card.view["decision"], stays);
        assert_eq!(card.activation.is_none(), narrowed);
        // The old places are worth nothing under the new settings.
        assert!(card.exempt().is_none());
    }
}

#[test]
fn a_waiting_read_never_loses_an_alert_to_a_no_it_did_not_start_with() {
    let profile = Uuid::new_v4();
    let column = json!({"schema":"public","table":"members","column":"company_left","property":"client_data"});
    let mut no = column.clone();
    (no["value"], no["excluded"]) = (json!(false), json!(true));
    let (before, after) = (json!([]), json!([no]));
    let open = json!({"permissions":{"unresolved":false,"hits":[]}});
    let settled = json!({"permissions":{"unresolved":false,"hits":[],"excluded":[column]}});
    for (case, marks, first, excluded) in [
        ("checked before the edit", &before, Some(&open), json!([])),
        ("not checked yet", &before, None, json!([])),
        // Another partition kept the question open, or the first check failed.
        ("effective later", &after, Some(&open), json!([])),
        ("failed first", &after, Some(&Value::Null), json!([])),
        (
            "sent after the edit",
            &after,
            Some(&settled),
            json!([column]),
        ),
        ("sent after, not checked yet", &after, None, json!([column])),
    ] {
        let mut reviews = Reviews::with_read(profile);
        let card = reviews.cards.values_mut().next().unwrap();
        card.view = json!({});
        card.inspection = json!({"marks":marks});
        if let Some(first) = first {
            card.inspected(first.clone());
        }
        let mut save = |marks: &Value, check: &Value| {
            let rules = json!({"revision":Uuid::new_v4(),"marks":marks});
            reviews.refresh_permissions(profile, &rules, &[], None);
            let card = reviews.cards.values_mut().next().unwrap();
            card.inspected(check.clone());
            card.view["permissions"]["excluded"].clone()
        };
        assert_eq!(save(&after, &settled), excluded, "{case}");
        // Taking the No away brings the alert back for good.
        assert!(save(&before, &open).is_null(), "{case}");
        assert_eq!(save(&after, &settled), json!([]), "{case}");
    }
}

#[test]
fn a_run_that_disproves_a_skipped_question_takes_its_clear_answer_back() {
    for (kind, unresolved, edited, kept) in [
        ("routines", false, false, true),
        ("permissions", true, false, false),
        ("refused", false, true, false),
    ] {
        let mut reviews = Reviews::with_read(Uuid::new_v4());
        let card = reviews.cards.values_mut().next().unwrap();
        card.bound = json!({});
        card.view = json!({"permissionRevision":"before","decision":{"concerns":[]}});
        card.narrowed = true;
        card.reserve_automatic();
        if edited {
            card.view["permissionRevision"] = json!("after");
        }
        let mut result = json!({"kind":kind,"dispatched":false});
        if unresolved {
            result["permissions"] = json!({"unresolved":true,"hits":[],"columns":[]});
        }
        card.return_to_review(&result).unwrap();
        assert_eq!(card.clear_verdict(), kept, "{kind}");
    }
}

#[test]
fn a_hold_before_the_model_is_evidence_like_one_from_a_run() {
    let mut reviews = Reviews::with_read(Uuid::new_v4());
    let card = reviews.cards.values_mut().next().unwrap();
    card.view = json!({"permissionRevision":"now"});
    let direct = json!({"schema":"public","table":"members","column":"email"});
    let base = json!({"schema":"public","table":"contacts","column":"phone"});
    let mut indirect = base.clone();
    indirect["indirect"] = json!(["personal_data"]);
    let hit =
        json!({"schema":"public","table":"contacts","column":"phone","property":"personal_data"});
    card.inspected(
        json!({"permissions":{"unresolved":false,"hits":[hit],"columns":[direct,indirect]}}),
    );
    // Without Auto mode the warnings stay, and the approval teaches nothing.
    let mut approve = json!({});
    card.keep_hold(&card.checked.clone(), false);
    card.view["permissions"]["refreshing"] = json!(true);
    let found = card.checked.clone();
    card.inspected(json!({"permissions":{"unresolved":false,"hits":[],"columns":[direct]}}));
    assert_eq!(card.view["permissions"]["hits"], json!([hit]));
    card.observe(&mut approve, true);
    assert_eq!(approve, json!({}));
    assert_eq!(card.view["permissions"]["columns"], json!([direct]));
    card.keep_hold(&found, true);
    assert_eq!(
        card.view["permissions"]["columns"],
        json!([direct, indirect])
    );
    card.observe(&mut approve, true);
    assert_eq!(
        approve["observation"],
        json!({"revision":"now","heldRevision":"now","columns":[direct,base]})
    );
}
