use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

// The registry's name for an agent, and its command in the person's PATH. Claude Code is the one of
// the terminal, and Ask's own is Claude.
const AGENTS: [(&str, &str); 2] = [("codex-cli", "codex"), ("claude", "claude")];

/// The agents of this Mac. The person's shell is asked once for each launch, on the first look at
/// Ask. The answer holds their environment: it stays in memory and never reaches a log.
#[derive(Default)]
pub(super) struct Agents {
    worker: Option<JoinHandle<Value>>,
    found: Option<Value>,
    // Whether the service that runs now has it.
    told: bool,
    stop: Arc<AtomicBool>,
}

impl Agents {
    fn look(&mut self, root: &Path) {
        if self.worker.is_some() || self.found.is_some() {
            return;
        }
        let (root, stop) = (root.to_owned(), self.stop.clone());
        self.worker = Some(std::thread::spawn(move || {
            let env = crate::opening::environment(&root, &stop).unwrap_or_default();
            find(env)
        }));
    }

    pub(super) fn looking(&self) -> bool {
        self.worker.is_some()
    }

    pub(super) fn forget_service(&mut self) {
        self.told = false;
    }

    pub(super) fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn find(mut env: BTreeMap<String, String>) -> Value {
    let path = env.get("PATH").cloned().unwrap_or_default();
    let command = |name: &str| {
        std::env::split_paths(&path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(name))
            .find(|path| {
                fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            })
            .and_then(|path| path.to_str().map(str::to_owned))
    };
    let paths: BTreeMap<_, _> = AGENTS.map(|(id, name)| (id, command(name))).into();
    // These describe the shell that has just ended, not a program the person would start.
    for name in ["PWD", "OLDPWD", "SHLVL", "_", "TMPDIR"] {
        env.remove(name);
    }
    if let Ok(dir) = std::env::var("TMPDIR") {
        env.insert("TMPDIR".into(), dir);
    }
    json!({"action":"agents","paths":paths,"env":env,"guard":guard()})
}

// Runs an agent in a group of its own, which ends with it and with the service.
fn guard() -> Vec<String> {
    let exe = std::env::current_exe().ok();
    let exe = exe.and_then(|path| path.to_str().map(str::to_owned));
    // The test runner prints on the output the agent needs, so it gets another one first.
    #[cfg(test)]
    let args = |exe| {
        let run = "exec \"$0\" --ignored --exact opening::tests::agent -- \"$@\" 4>&1 1>/dev/null";
        vec!["/bin/sh".into(), "-c".into(), run.into(), exe]
    };
    #[cfg(not(test))]
    let args = |exe| vec![exe, "--watch-agent".into()];
    exe.map(args).unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Send {
    #[serde(rename = "action")]
    _action: String,
    agent: String,
    profile_id: Uuid,
    destination_revision: Uuid,
    conversation_id: Uuid,
    text: String,
    window: Value,
    // Only on the first one of a conversation.
    share: Option<bool>,
    #[serde(default)]
    enable_schema: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareResult {
    #[serde(rename = "action")]
    _action: String,
    profile_id: Uuid,
    destination_revision: Uuid,
    conversation_id: Uuid,
    request_id: String,
}

impl Host {
    /// What the window reads and asks for. `clicked` says that native code has just consumed the
    /// person's own click or Enter for this very body. Only then can a question be sent
    /// or sharing turned on. Suggestions use the host's catalog path instead.
    pub fn ask_command(&mut self, input: &Value, clicked: bool) -> Result<Value, ()> {
        match input["action"].as_str().ok_or(())? {
            "send" if clicked => self.send_ask(input),
            "shareResult" if clicked => self.share_result(input),
            "share" if clicked || input["share"] == false => self.ask_service(input),
            "list" => {
                self.check_activation(&input["profileId"], &input["activation"])?;
                let mut query = input.clone();
                query.as_object_mut().ok_or(())?.remove("activation");
                self.agents.look(&self.root);
                self.ask_service(&query)
            }
            "open" | "requests" | "stop" | "rename" | "delete" => self.ask_service(input),
            _ => Err(()),
        }
    }

    fn share_result(&mut self, input: &Value) -> Result<Value, ()> {
        let target: ShareResult = Deserialize::deserialize(input).map_err(|_| ())?;
        self.profiles
            .current(target.profile_id, target.destination_revision)
            .ok_or(())?;
        self.reconcile()?;
        let saved = self.open_archive(json!({
            "command":"archive","conversationId":target.conversation_id,"requestId":target.request_id,
            "profileId":target.profile_id,"destinationRevision":target.destination_revision
        }))?;
        let result = if saved["status"] == "approved" {
            saved
        } else {
            let primary = saved["databaseMessage"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(())?;
            json!({"status":"failed","error":primary})
        };
        self.ask_service(&json!({
            "action":"shareResult","conversationId":target.conversation_id,"requestId":target.request_id,
            "profileId":target.profile_id,"destinationRevision":target.destination_revision,"result":result
        }))
    }

    fn send_ask(&mut self, input: &Value) -> Result<Value, ()> {
        let send: Send = Deserialize::deserialize(input).map_err(|_| ())?;
        if send.text.trim().is_empty()
            || send.text.contains('\0')
            || send.text.encode_utf16().count() > 40_000
        {
            return Err(());
        }
        let window = self.window_access(send.profile_id)?;
        if window != send.window
            || !window["needs"].is_null()
            || self.profiles.revision(send.profile_id) != Some(send.destination_revision)
        {
            return Err(());
        }
        // Nothing leaves before the person has answered. They can turn it off again later.
        if send.share.is_some() && !self.profiles.shares_schema(send.profile_id) {
            if !send.enable_schema {
                return Ok(json!({"schemaAccess":false}));
            }
            // Enable and send is one gesture. Never wait for a second IPC after a settings save.
            self.profiles
                .current(send.profile_id, send.destination_revision)
                .ok_or(())?;
            let Response::Done(list) = self.handle(&json!({"action":"profiles"}))? else {
                return Err(());
            };
            let mut profile = list
                .as_array()
                .ok_or(())?
                .iter()
                .find(|p| p["profileId"] == input["profileId"])
                .ok_or(())?
                .clone();
            profile["settings"]["schemaAccess"] = json!(true);
            self.handle(&json!({"action":"settings","editId":profile["editId"],"settings":profile["settings"]}))?;
        }
        let (registration, generation) = self.grant_ask(
            &send.agent,
            send.profile_id,
            send.destination_revision,
            send.conversation_id,
            send.share,
        )?;
        self.agents.look(&self.root);
        self.ask_service(&json!({
            "action":"send","conversationId":send.conversation_id,"registrationId":registration,
            "generation":generation,"text":send.text
        }))
    }

    pub(super) fn suggest_questions(
        &mut self,
        profile: Uuid,
        revision: Uuid,
        input: &Value,
        rows: &[Value],
    ) -> Result<Value, ()> {
        let agent = input["agent"].as_str().ok_or(())?;
        access::ask_name(agent).ok_or(())?;
        if !self.profiles.shares_schema(profile) {
            return Err(());
        }
        // Only the driver's catalog can supply names. An oversized frame would close
        // the service channel, so leave large catalogs to ordinary questions.
        let names: Vec<_> = rows
            .iter()
            .map(|r| json!({"table":r["table"],"columns":r["columns"]}))
            .collect();
        if serde_json::to_vec(&names).map_err(|_| ())?.len() > 900 * 1024 {
            return Ok(json!({}));
        }
        self.ask_service(&json!({
            "action":"suggest","profileId":profile,"destinationRevision":revision,
            "agent":agent,"tables":names,"checkOnly":input["checkOnly"] == true
        }))
    }

    fn ask_service(&mut self, input: &Value) -> Result<Value, ()> {
        let reply = self
            .service()?
            .call(json!({"command":"ask","input":input}))?;
        (!reply.is_null()).then_some(reply).ok_or(())
    }

    /// Tells the service which agents it can start, once for each service process.
    pub(super) fn tell_agents(&mut self) -> Result<(), ()> {
        if self
            .agents
            .worker
            .as_ref()
            .is_some_and(JoinHandle::is_finished)
        {
            let worker = self.agents.worker.take().ok_or(())?;
            self.agents.found = Some(worker.join().unwrap_or_else(|_| find(BTreeMap::new())));
        }
        if !self.agents.told
            && let Some(found) = self.agents.found.clone()
        {
            let reply = self
                .service()?
                .call(json!({"command":"ask","input":found}))?;
            self.agents.told = reply == json!({});
        }
        Ok(())
    }
}
