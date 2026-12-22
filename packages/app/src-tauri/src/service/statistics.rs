use super::*;
use crate::usage::{Failure, date, post, release, save};
use std::time::{SystemTime, UNIX_EPOCH};

const DAY: i64 = 86400;
const MINUTE: Duration = Duration::from_secs(60);

unsafe extern "C" {
    fn usage_system_version() -> isize;
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    choice: Option<bool>,
    once: BTreeSet<String>,
    month: String,
    day: Option<i64>,
    automatic: bool,
    failure_day: i64,
    failures: Vec<Failure>,
}

pub(super) struct Statistics {
    path: PathBuf,
    state: State,
    start: Instant,
    next: Instant,
    pending: Vec<(Instant, Value)>,
    // Dropping the last strong reference cancels pending sends, even after a new opt-in.
    consent: Option<Arc<()>>,
}

impl Statistics {
    pub(super) fn open(root: &Path) -> Self {
        let path = root.join("usage.json");
        let state = match fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
                State::default()
            }
            result => result
                .ok()
                .and_then(|bytes| serde_json::from_slice::<State>(&bytes).ok())
                .filter(|s| s.choice.is_some())
                .unwrap_or_else(|| State {
                    choice: Some(false),
                    ..State::default()
                }),
        };
        let consent = (state.choice == Some(true) && release()).then(|| Arc::new(()));
        let start = Instant::now() + MINUTE;
        Self {
            path,
            state,
            consent,
            start,
            next: start,
            pending: vec![],
        }
    }

    pub(super) fn enabled(&self) -> bool {
        self.state.choice == Some(true)
    }

    pub(super) fn offer(&self) -> bool {
        self.state.choice.is_none()
    }

    pub(super) fn shown(&mut self) -> Result<(), ()> {
        if self.offer() {
            self.choose(false)?;
        }
        Ok(())
    }

    pub(super) fn choose(&mut self, enabled: bool) -> Result<(), ()> {
        if !enabled {
            // A failed save must not keep this session's permission alive.
            self.consent = None;
            self.pending.clear();
            self.state.choice = Some(false);
            self.state.day = None;
            self.state.automatic = false;
        }
        let mut next = self.state.clone();
        next.choice = Some(enabled);
        self.commit(next, vec![])?;
        if enabled && release() && self.consent.is_none() {
            self.consent = Some(Arc::new(()));
        }
        self.next = self.start;
        Ok(())
    }

    fn commit(&mut self, next: State, events: Vec<Value>) -> Result<(), ()> {
        save(&self.path, &serde_json::to_vec(&next).map_err(|_| ())?).map_err(|_| ())?;
        self.state = next;
        let now = Instant::now().max(self.start);
        for event in events {
            let delay = unsafe { libc::arc4random_uniform(3_600_001) };
            self.pending
                .push((now + Duration::from_millis(delay.into()), event));
        }
        Ok(())
    }

    fn send_due(&mut self, now: Instant) {
        let Some(consent) = &self.consent else { return };
        for (_, event) in self.pending.extract_if(.., |(due, _)| *due <= now) {
            let active = Arc::downgrade(consent);
            std::thread::spawn(move || {
                if active.strong_count() != 0 {
                    post(&event);
                }
            });
        }
    }
}

fn today(now: SystemTime) -> i64 {
    now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64 / DAY
}

fn fraction(count: u64, total: u64) -> &'static str {
    if count == 0 {
        "none"
    } else if count < total.div_ceil(2) {
        "some"
    } else {
        "most"
    }
}

impl State {
    fn daily(&mut self, day: i64, installed: i64, counts: &Value, events: &mut Vec<Value>) {
        if self.day == Some(day) {
            return;
        }
        if let Some(previous) = self.day.filter(|&d| d < day) {
            let age = match previous - installed {
                ..7 => "week-1",
                7..28 => "weeks-2-4",
                28..90 => "months-2-3",
                _ => "later",
            };
            let Some(total) = counts["requests"].as_u64() else {
                return;
            };
            let requests = match total {
                0 => "0",
                1..10 => "1-9",
                10..50 => "10-49",
                _ => "50+",
            };
            events.push(json!({"name":"day","props":{"requests":requests,"age":age}}));
            if total > 0 {
                let automatic = counts["automatic"].as_u64().unwrap_or_default();
                let auto = if automatic == 0 && !self.automatic {
                    "off"
                } else {
                    fraction(automatic, total)
                };
                let denied = fraction(counts["denied"].as_u64().unwrap_or_default(), total);
                events.push(json!({"name":"review","props":{"auto":auto,"denied":denied}}));
            }
        }
        self.day = Some(day);
        self.automatic = false;
    }

    fn monthly(
        &mut self,
        month: &str,
        selected: Option<&str>,
        auto: bool,
        events: &mut Vec<Value>,
    ) {
        if month == self.month {
            return;
        }
        self.month = month.to_owned();
        let choice = match selected {
            Some(id @ ("jev-1.13.0" | "gemini-decision-2")) => id,
            _ => "none",
        };
        let mode = if auto { "on" } else { "off" };
        events.push(json!({"name":"model","props":{"choice":choice,"auto_mode":mode}}));
        let macos = match unsafe { usage_system_version() } {
            major @ (13..=15 | 26) => major.to_string(),
            _ => "other".to_string(),
        };
        let app = concat!(
            env!("CARGO_PKG_VERSION_MAJOR"),
            ".",
            env!("CARGO_PKG_VERSION_MINOR")
        );
        events.push(json!({"name":"platform","props":{"app":app,"macos":macos}}));
    }

    fn once(&mut self, name: &str, key: &str, value: &str, events: &mut Vec<Value>) {
        if self.once.insert(format!("{name}/{value}")) {
            events.push(json!({"name":name,"props":{(key):value}}));
        }
    }

    fn failure(&mut self, day: i64, step: Failure) -> Option<Value> {
        if day != self.failure_day {
            self.failure_day = day;
            self.failures.clear();
        }
        if self.failures.contains(&step) {
            return None;
        }
        self.failures.push(step);
        Some(json!({"name":"failure","props":{"step":step}}))
    }
}

impl Host {
    pub fn failure(&mut self, step: Failure) {
        if self.usage.consent.is_none() {
            return;
        }
        let mut next = self.usage.state.clone();
        if let Some(event) = next.failure(today(SystemTime::now()), step) {
            let _ = self.usage.commit(next, vec![event]);
        }
    }

    pub(super) fn collect_usage(&mut self) {
        if self.usage.consent.is_none() {
            return;
        }
        let now = Instant::now();
        if now < self.usage.start {
            return;
        }
        self.usage.send_due(now);
        let day = today(SystemTime::now());
        let armed = !self.armed.is_empty();
        if now < self.usage.next
            && (!armed || self.usage.state.automatic || self.usage.state.day != Some(day))
        {
            return;
        }
        self.usage.next = now + MINUTE;
        let mut next = self.usage.state.clone();
        let mut events = vec![];
        // Count a finished UTC day on the next use. The audit trail already has the totals.
        if (next.day != Some(day) || !next.once.contains("setup_step/first_decision"))
            && let Some(process) = self.service.as_mut()
            && let Ok(counts) =
                process.call(json!({"command":"usage","day":next.day.unwrap_or(day).min(day)}))
        {
            let installed = fs::metadata(self.root.join("installation"))
                .and_then(|m| m.created())
                .map(today)
                .unwrap_or(day);
            next.daily(day, installed, &counts, &mut events);
            if counts["requested"] == 1 {
                next.once("setup_step", "step", "first_request", &mut events)
            }
            if counts["decided"] == 1 {
                next.once("setup_step", "step", "first_decision", &mut events)
            }
        }
        let registry = self.profiles.registry();
        if self.profiles.has_connections() {
            next.once("setup_step", "step", "connection", &mut events)
        }
        for client in ["claude-code", "codex-cli", "opencode", "other"] {
            if registry.numbers.contains_key(client) {
                next.once("setup_step", "step", "agent", &mut events);
                next.once("agent", "client", client, &mut events);
            }
        }
        next.monthly(
            &date(day * DAY)[..7],
            registry.selection.as_ref().map(|m| m.model.as_str()),
            armed,
            &mut events,
        );
        if next.day == Some(day) {
            next.automatic |= armed
        }
        if !events.is_empty()
            || next.day != self.usage.state.day
            || next.automatic != self.usage.state.automatic
        {
            let _ = self.usage.commit(next, events);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_visible_offer_consumes_the_invitation() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let usage = Statistics::open(&root);
        assert!(!usage.enabled());
        assert!(usage.offer());
        let mut usage = Statistics::open(&root);
        assert!(usage.offer());
        usage.shown().unwrap();
        assert!(!usage.enabled());
        assert!(!Statistics::open(&root).offer());
        usage.choose(true).unwrap();
        usage.shown().unwrap();
        let mut usage = Statistics::open(&root);
        assert!(usage.enabled());
        assert!(usage.consent.is_none());
        usage.choose(false).unwrap();
        assert!(!Statistics::open(&root).offer());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unreadable_or_invalid_state_never_invites_or_shares() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let path = root.join("usage.json");
        let check = || {
            let usage = Statistics::open(&root);
            assert!(!usage.offer() && !usage.enabled() && usage.consent.is_none());
        };
        fs::write(&path, b"{").unwrap();
        check();
        fs::write(&path, serde_json::to_vec(&State::default()).unwrap()).unwrap();
        check();
        fs::remove_file(&path).unwrap();
        fs::create_dir(path).unwrap();
        check();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pending_events_are_delayed_and_cancelled_even_if_saving_fails() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let launch = Instant::now();
        let mut usage = Statistics::open(&root);
        usage.choose(true).unwrap();
        usage.consent = Some(Arc::new(()));
        let active = Arc::downgrade(usage.consent.as_ref().unwrap());
        usage
            .commit(usage.state.clone(), vec![json!(1), json!(2)])
            .unwrap();
        assert!(usage.start >= launch + MINUTE);
        assert_eq!(usage.pending.len(), 2);
        for (due, _) in &usage.pending {
            assert!((usage.start..=usage.start + MINUTE * 60).contains(due));
        }
        usage.send_due(launch);
        assert_eq!(usage.pending.len(), 2);
        assert!(Statistics::open(&root).pending.is_empty());
        fs::create_dir(root.join("usage.new")).unwrap();
        assert!(usage.choose(false).is_err());
        assert!(active.upgrade().is_none());
        assert!(!usage.enabled() && usage.pending.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_clock_correction_restores_each_period_without_reporting_a_future_day() {
        let mut state = State {
            day: Some(20),
            month: "2027-01".into(),
            failure_day: 20,
            failures: vec![Failure::ServiceStart],
            ..State::default()
        };
        let mut events = vec![];
        state.daily(10, 1, &json!({"requests":1}), &mut events);
        assert_eq!(state.day, Some(10));
        assert!(events.is_empty());
        state.monthly("2026-01", None, false, &mut events);
        assert_eq!(state.month, "2026-01");
        assert!(state.failure(10, Failure::ServiceStart).is_some());
        assert_eq!(state.failure_day, 10);
        assert!(state.failure(10, Failure::ServiceStart).is_none());
    }
    #[test]
    fn events_are_bounded_by_step_day_and_month() {
        let mut state = State::default();
        let mut events = vec![];
        for day in [1, 1, 8, 8, 29, 91, 92] {
            state.daily(
                day,
                1,
                &json!({"requests":10,"automatic":4,"denied":5}),
                &mut events,
            );
            state.monthly("2026-01", Some("private"), false, &mut events);
            state.once("agent", "client", "other", &mut events);
        }
        assert_eq!(events.len(), 11);
        assert_eq!(events[0]["props"]["choice"], "none");
        assert_eq!(
            events[3],
            json!({"name":"day","props":{"age":"week-1","requests":"10-49"}})
        );
        assert_eq!(
            events[4],
            json!({"name":"review","props":{"auto":"some","denied":"most"}})
        );
        assert_eq!(events[5]["props"]["age"], "weeks-2-4");
        assert_eq!(events[7]["props"]["age"], "months-2-3");
        assert_eq!(events[9]["props"]["age"], "later");
        state.daily(93, 1, &json!({"requests":0}), &mut events);
        assert_eq!(events.len(), 12);
        assert_eq!(events[11]["props"]["requests"], "0");
        assert_eq!(
            state.failure(1, Failure::ModelCheck).unwrap()["props"]["step"],
            "model_check"
        );
        assert!(state.failure(1, Failure::ModelCheck).is_none());
        assert!(state.failure(1, Failure::ConnectionTest).is_some());
        assert!(state.failure(2, Failure::ModelCheck).is_some());
    }
}
