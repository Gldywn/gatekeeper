use super::*;
use crate::{
    opening::{Attempt, Stage},
    profiles::{Setup, Step},
};

impl Host {
    // A cancelled test may still own the next test's port. Let the supervisor
    // service other profiles throughout its termination grace period.
    pub fn for_form(host: &Mutex<Self>, test: bool) -> Result<std::sync::MutexGuard<'_, Self>, ()> {
        loop {
            let state = host.lock().map_err(|_| ())?;
            if state.stopped {
                return Err(());
            }
            if !test || !state.access.test_stopping() {
                return Ok(state);
            }
            drop(state);
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn protected_edit(&self, edit: Uuid) -> Result<bool, ()> {
        Ok(self.profiles.read_only(self.profiles.lookup(edit)?))
    }

    pub fn editor_steps(&mut self, session: Option<Uuid>, edit: Option<Uuid>) -> Result<Value, ()> {
        let id = edit.map(|e| self.profiles.lookup(e)).transpose()?;
        let editor = session.map(|key| (key, id));
        if session.is_some() && self.access.editor == editor {
            // Forget rotates the edit ID, but the unsaved native rows still
            // belong to this editor and profile.
            return Ok(Value::Null);
        }
        self.access.editor = editor;
        self.access.stop_test();
        if let Some(id) = id {
            self.access.dismiss_failure(id);
        }
        Ok(id
            .and_then(|id| self.profiles.setup(id))
            .map(|s| json!(s.steps))
            .unwrap_or(json!([])))
    }

    // Only the AppKit target calls this. The form carries the ordinary profile
    // fields. Steps come separately from the native field editors.
    pub fn local_edit(
        &mut self,
        session: Uuid,
        body: &Value,
        lines: &Value,
        consent: Option<&Value>,
    ) -> Result<Response, ()> {
        if self.stopped || self.access.draft.is_some() {
            return Err(());
        }
        let edit: Option<Uuid> = serde_json::from_value(body["editId"].clone()).map_err(|_| ())?;
        let profile = edit.map(|e| self.profiles.lookup(e)).transpose()?;
        if self.access.editor != Some((session, profile)) {
            return Err(());
        }
        let steps: Vec<Step> = serde_json::from_value(lines.clone()).map_err(|_| ())?;
        let setup = (!steps.is_empty()).then_some(Setup { steps });
        if body["action"] == "save"
            && let Some(id) = profile
        {
            if self.profiles.setup(id) != setup.as_ref() {
                if self.reviews.running_on(id) {
                    return Ok(Response::Done(json!({"running":true})));
                }
                let registry = self.profiles.registry();
                let (access, pending) = if registry.disabled {
                    let affected = !registry.registrations.is_empty()
                        && registry
                            .offline_grants
                            .as_ref()
                            .ok_or(())?
                            .contains(&self.profiles.revision(id).ok_or(())?);
                    (affected, false)
                } else {
                    let grants = self.grants()?;
                    let affected = |field: &str| {
                        grants
                            .iter()
                            .any(|g| g["profileId"] == json!(id) && g[field] == 1)
                    };
                    (affected("allowed"), affected("unsent"))
                };
                let name = &self
                    .profiles
                    .current(id, self.profiles.revision(id).ok_or(())?)
                    .ok_or(())?
                    .fields
                    .name;
                let warning = json!({"name":name,"access":access,"pending":pending});
                if (access || pending) && consent != Some(&warning) {
                    return Ok(Response::Done(json!({"warning":warning})));
                }
            }
        }
        let reply = self
            .profiles
            .prepare_editor(body, setup.clone(), |id| self.reviews.running_on(id))?;
        match self.publish(body, reply)? {
            Response::Probe(conn) => {
                let Some(setup) = setup else {
                    return Ok(Response::Probe(conn));
                };
                let test = Attempt::launch(self.root.clone(), setup, conn, true);
                let view = test.view(false, true);
                self.access.draft = Some(test);
                Ok(Response::Done(view))
            }
            reply => Ok(reply),
        }
    }

    pub fn test_progress(&mut self, id: Uuid) -> Result<Value, ()> {
        let attempt = self
            .access
            .draft
            .as_ref()
            .filter(|a| a.id == id)
            .ok_or(())?;
        let state = attempt.state.lock().unwrap();
        if attempt.finished() && state.stage == Stage::Ready && state.ready() {
            drop(state);
            self.access.draft.take();
            return Ok(json!({"connected":true}));
        }
        let failed = matches!(state.stage, Stage::Failed(_));
        drop(state);
        let view = attempt.view(false, true);
        if failed {
            self.failure(crate::usage::Failure::ConnectionTest);
        }
        Ok(view)
    }

    pub fn local_action(&mut self, action: &str, attempt: Uuid) -> Result<Value, ()> {
        self.route_action(action, attempt)
    }

    pub fn clear_output(&self) {
        self.access.clear_output();
    }
}
