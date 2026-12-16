use super::*;
use crate::{
    opening::{Attempt, Stage},
    profiles::{Setup, Step},
};

impl Host {
    pub fn editor_steps(&mut self, edit: Option<Uuid>) -> Result<Value, ()> {
        self.access.draft.take();
        let id = edit.map(|e| self.profiles.lookup(e)).transpose()?;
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
        body: &Value,
        lines: &Value,
        consent: Option<&Value>,
    ) -> Result<Response, ()> {
        if self.stopped || self.access.draft.is_some() {
            return Err(());
        }
        let steps: Vec<Step> = serde_json::from_value(lines.clone()).map_err(|_| ())?;
        let setup = (!steps.is_empty()).then_some(Setup { steps });
        if body["action"] == "save" && !body["editId"].is_null() {
            let edit = serde_json::from_value(body["editId"].clone()).map_err(|_| ())?;
            let id = self.profiles.lookup(edit)?;
            if self.profiles.setup(id) != setup.as_ref() {
                let grants = self.grants()?;
                let affected = |field: &str| {
                    grants
                        .iter()
                        .any(|g| g["profileId"] == json!(id) && g[field] == 1)
                };
                let access = affected("allowed");
                let pending = affected("pending") || affected("metadata");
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
        let reply = self.profiles.prepare_editor(body, setup.clone())?;
        match self.publish(body, reply)? {
            Response::Probe(conn) => {
                let Some(setup) = setup else {
                    return Ok(Response::Probe(conn));
                };
                let test = Attempt::launch(self.root.clone(), setup, conn, true);
                let view = test.view(false);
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
        if state.stage == Stage::Ready && state.ready() {
            let result = json!({"connected":true,"role":state.role});
            drop(state);
            self.access.draft.take();
            return Ok(result);
        }
        drop(state);
        Ok(attempt.view(false))
    }

    pub fn local_action(&mut self, action: &str, attempt: Uuid) -> Result<Value, ()> {
        self.route_action(action, attempt)
    }

    pub fn clear_output(&self) {
        self.access.clear_output();
    }
}
