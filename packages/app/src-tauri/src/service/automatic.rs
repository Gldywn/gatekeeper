use super::*;

#[derive(Clone, Copy)]
pub(super) struct Activation {
    pub destination: Uuid,
    pub token: Uuid,
    pub model: Uuid,
}

impl Activation {
    fn command(self, profile: Uuid, enabled: bool) -> Value {
        json!({"command":"autoMode","profileId":profile,"destinationRevision":self.destination,
               "activation":enabled.then_some(self.token),"revision":self.model})
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    action: String,
    profile_id: Uuid,
    destination_revision: Uuid,
    revision: Uuid,
    enabled: bool,
}

impl Host {
    pub(super) fn disarm_all(&mut self) {
        for (id, mode) in std::mem::take(&mut self.armed) {
            self.reviews.disarm(id);
            if let Some(process) = self.service.as_mut()
                && process.call(mode.command(id, false)).ok() != Some(json!({}))
            {
                self.service.take();
            }
        }
    }

    pub(super) fn restore_modes(&self, process: &mut Process) -> Result<(), ()> {
        for (&id, mode) in &self.armed {
            if process.call(mode.command(id, true))? != json!({}) {
                return Err(());
            }
        }
        Ok(())
    }

    pub(super) fn change_mode(&mut self, body: &Value) -> Result<Response, ()> {
        let change = Change::deserialize(body).map_err(|_| ())?;
        let id = change.profile_id;
        let model = self.profiles.registry().selection.as_ref().ok_or(())?;
        if change.action != "autoMode"
            || self.profiles.revision(id) != Some(change.destination_revision)
            || model.revision != change.revision
        {
            return Err(());
        }
        if change.enabled {
            // Refreshing the catalog can invalidate an installation and rotate its revision.
            let catalog = self.model_command(&json!({"action":"models"}))?;
            if catalog["selected"]["inUse"] != true
                || catalog["selected"]["revision"] != json!(change.revision)
            {
                return Err(());
            }
        }
        let mode = Activation {
            destination: change.destination_revision,
            model: change.revision,
            token: Uuid::new_v4(),
        };
        self.reviews.disarm(id);
        self.armed.remove(&id);
        // Disarming takes effect in the host even if the child has just died.
        // Never reuse a process whose copy of the delegation is uncertain.
        if self
            .service()
            .and_then(|p| p.call(mode.command(id, change.enabled)))
            .ok()
            != Some(json!({}))
        {
            self.service.take();
            if change.enabled {
                return Err(());
            }
        }
        if change.enabled {
            self.armed.insert(id, mode);
        }
        Ok(Response::Done(json!(change.enabled)))
    }
}
