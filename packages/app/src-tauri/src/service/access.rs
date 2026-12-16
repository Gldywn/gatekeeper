use super::*;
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

enum Opening {
    Checking(Receiver<bool>, bool),
    Ready,
    Lost(Instant),
}

#[derive(Default)]
pub(super) struct Access {
    prompt: Option<Prompt>,
    next: Option<Instant>,
    openings: BTreeMap<(Uuid, Uuid), Opening>,
}

impl Access {
    pub fn reset(&mut self) {
        if let Some(prompt) = &mut self.prompt {
            prompt.stale = true;
        }
        self.openings.clear();
        self.next = None;
    }
}

impl Registration {
    fn name(&self) -> String {
        let label = match self.client.as_str() {
            "codex-cli" => "Codex CLI",
            "claude-code" => "Claude Code",
            "opencode" => "OpenCode",
            other => other,
        };
        if self.number == 1 {
            label.into()
        } else {
            format!("{label} {}", self.number)
        }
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
        let name = self
            .profiles
            .current(grant.profile_id, grant.destination_revision)
            .ok_or(())?
            .fields
            .name
            .clone();
        let icon: &[u8] = match access.client.as_str() {
            "codex-cli" => include_bytes!("../../target/native/codex.svg"),
            "claude-code" => include_bytes!("../../target/native/claude-code.svg"),
            "opencode" => include_bytes!("../../target/native/opencode.svg"),
            _ => &[],
        };
        let question = std::ffi::CString::new(format!("Allow {} to use {name}?", access.name()))
            .map_err(|_| ())?;
        let (tx, answer) = mpsc::channel();
        #[cfg(feature = "proof")]
        let capture = std::ffi::CString::new(
            self.root
                .join(format!(
                    "alert-{}.tiff",
                    if access.client == "claude-code" {
                        "14"
                    } else if name == "Billing" {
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
                    icon: *const u8,
                    len: usize,
                    capture: *const libc::c_char,
                ) -> bool;
            }
            #[cfg(feature = "proof")]
            let path = capture.as_ptr();
            #[cfg(not(feature = "proof"))]
            let path = std::ptr::null();
            let allowed = unsafe { ask_access(question.as_ptr(), icon.as_ptr(), icon.len(), path) };
            let _ = tx.send(allowed);
        });
        Ok(())
    }

    pub(super) fn refresh(&mut self) -> Result<(), ()> {
        let now = Instant::now();
        if self.access.next.is_some_and(|next| now < next) {
            return Ok(());
        }
        self.access.next = Some(now + Duration::from_millis(400));
        let grants: Vec<Grant> = self
            .grants()?
            .into_iter()
            .map(serde_json::from_value)
            .collect::<Result<_, _>>()
            .map_err(|_| ())?;
        if let Some(prompt) = self.access.prompt.take() {
            match prompt.answer.try_recv() {
                Ok(allowed)
                    if prompt.current(
                        &grants,
                        self.profiles
                            .current(prompt.grant.profile_id, prompt.grant.destination_revision)
                            .map(|c| c.fields.name.as_str()),
                    ) =>
                {
                    let decision = if allowed { "allow" } else { "decline" };
                    self.service()?.call(json!({"command":"decide","generation":prompt.grant.generation,"decision":decision}))?;
                    return Ok(());
                }
                Err(TryRecvError::Empty) => self.access.prompt = Some(prompt),
                _ => (),
            }
        }
        let mut pending = BTreeSet::new();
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
            // One disposable readiness probe per destination, even when multiple
            // sessions are waiting. This cannot hand an agent statement to libpq.
            let key = (grant.profile_id, grant.destination_revision);
            if !pending.insert(key) {
                continue;
            }
            let mut retry = false;
            match self.access.openings.get(&key) {
                Some(Opening::Ready) => continue,
                Some(Opening::Checking(rx, _)) => {
                    let result = match rx.try_recv() {
                        Ok(true) => Opening::Ready,
                        Err(TryRecvError::Empty) => continue,
                        _ => Opening::Lost(now + Duration::from_secs(3)),
                    };
                    self.access.openings.insert(key, result);
                    continue;
                }
                Some(Opening::Lost(at)) if now < *at => continue,
                Some(Opening::Lost(_)) => retry = true,
                None => (),
            }
            let conn = self.profiles.current(key.0, key.1).ok_or(())?.clone();
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                let _ = tx.send(postgres::test(conn).is_ok());
            });
            self.access
                .openings
                .insert(key, Opening::Checking(rx, retry));
        }
        self.access.openings.retain(|key, _| pending.contains(key));
        Ok(())
    }

    fn snapshot(&mut self) -> Result<Value, ()> {
        let roster = self.service()?.call(json!({"command":"roster"}))?;
        let sessions = roster["sessions"].as_array().ok_or(())?;
        let grants = self.grants()?;
        let mut agents = Vec::new();
        for access in self.profiles.registry().registrations.values() {
            let id = json!(access.id);
            let active: Vec<_> = sessions
                .iter()
                .filter(|s| s["registrationId"] == id)
                .collect();
            let allowed: Vec<_> = grants
                .iter()
                .filter(|g| g["allowed"] == 1 && g["registrationId"] == id)
                .collect();
            agents.push(json!({"id":id,"name":access.name(),"client":access.client,"sessions":active,"allowed":allowed}));
        }
        agents.sort_by_key(|a| match a["client"].as_str() {
            Some("codex-cli") => 0,
            Some("claude-code") => 1,
            _ => 2,
        });
        let lost: Vec<_> = self
            .access
            .openings
            .iter()
            .filter_map(|((id, _), state)| {
                let seconds = match state {
                    Opening::Lost(at) => at
                        .saturating_duration_since(Instant::now())
                        .as_secs_f64()
                        .ceil() as u64,
                    Opening::Checking(_, true) => 0,
                    _ => return None,
                };
                Some(json!({"id":id,"seconds":seconds}))
            })
            .collect();
        Ok(json!({"agents":agents,"lost":lost}))
    }

    pub(super) fn access_command(&mut self, body: &Value) -> Option<Result<Value, ()>> {
        if body == &json!({"action":"accesses"}) {
            return Some(self.snapshot());
        }
        let action = body["action"].as_str()?;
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
                    .grants()?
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
fn no_answer_survives_rename_withdrawal_or_replacement() {
    let mut grant = Grant {
        profile_id: Uuid::new_v4(),
        destination_revision: Uuid::new_v4(),
        registration_id: Uuid::new_v4(),
        generation: Uuid::new_v4(),
        allowed: 0,
        pending: 1,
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
