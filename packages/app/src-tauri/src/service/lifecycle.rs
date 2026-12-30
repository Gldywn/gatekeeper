use super::*;

#[derive(Debug, PartialEq)]
pub enum Exit {
    Proceed,
    Confirm,
    Wait,
}

#[derive(Default)]
pub(super) struct Login {
    #[cfg(any(test, feature = "proof"))]
    state: i32,
}

impl Login {
    #[cfg(not(any(test, feature = "proof")))]
    fn item(&mut self, action: i32) -> i32 {
        unsafe extern "C" {
            fn login_item(action: i32) -> i32;
        }
        unsafe { login_item(action) }
    }

    #[cfg(any(test, feature = "proof"))]
    fn item(&mut self, action: i32) -> i32 {
        self.state = match (self.state, action) {
            (0, 1) => 1,
            (1 | 2, 2) => 0,
            _ => self.state,
        };
        self.state
    }

    pub(super) fn enable(&mut self) -> Result<(), ()> {
        matches!(self.item(1), 1 | 2).then_some(()).ok_or(())
    }
}

impl Host {
    pub(super) fn enable_login(&mut self) -> Result<(), ()> {
        if !self.profiles.registry().login_requested {
            let mut registry = self.profiles.registry().clone();
            registry.login_requested = true;
            self.profiles.save_registry(registry)?;
        }
        self.login.enable()
    }

    #[cfg(any(test, feature = "proof"))]
    pub fn exercise_login(&mut self, state: i32) {
        self.login.state = state;
    }

    #[cfg(any(test, feature = "proof"))]
    pub fn check_busy(&mut self) -> Result<(), ()> {
        let owner = self.launch.start_child();
        let mut busy = false;
        if Process::spawn(
            &self.entry,
            &self.root,
            &self.sockets,
            owner,
            &mut self.profiles,
            &mut busy,
            self.kev.clone(),
            self.bell.clone(),
        )
        .is_ok()
            || !busy
        {
            return Err(());
        }
        self.service.take();
        self.busy = true;
        self.failed = true;
        Ok(())
    }

    pub(super) fn status(&mut self) -> Value {
        let state = if self.profiles.registry().disabled {
            "stopped"
        } else if self.busy {
            "busy"
        } else if self.service.is_none() {
            "unavailable"
        } else {
            match self.login.item(0) {
                1 => "running",
                2 => "permission",
                _ => "login",
            }
        };
        let last = Uuid::deserialize(&self.profiles.registry().last_connection)
            .ok()
            .filter(|id| self.profiles.revision(*id).is_some());
        json!({"state":state,"downloading":self.download.as_ref().is_some_and(models::Download::running),
            "lastConnection":last,
            "askFirst":self.profiles.registry().ask_first,
            "tabOrder":tab_order(&self.profiles.registry().tab_order)})
    }

    pub fn executing(&self) -> bool {
        self.reviews.running().is_some()
    }

    fn running(&self) -> Option<(Uuid, String)> {
        let profile = self.reviews.running()?;
        Some((profile, self.profiles.label(profile)?))
    }

    // A running read keeps the service as it is, and the reply names its connection. So do
    // waiting requests when `keep` asks the service to hold rather than decline them.
    fn drain(&mut self, keep: bool) -> Result<Option<Value>, ()> {
        if self.service.is_none() {
            // A download goes on without the service, and must not start the model after it.
            self.kev.stop();
            return Ok(None);
        }
        let mut command = json!({"command":"drain"});
        let preparing = self.running();
        if let Some((_, name)) = &preparing {
            command["preparing"] = json!(name);
        }
        if keep {
            command["keepPending"] = json!(true);
        }
        let reply = self.service()?.call(command)?;
        if let Some(name) = reply["running"].as_str() {
            // A name can be reused after a rename. Only colour the original destination.
            let profile = preparing.map(|(id, _)| id).or_else(|| {
                let id = serde_json::from_value(reply["profileId"].clone()).ok()?;
                let revision = serde_json::from_value(reply["destinationRevision"].clone()).ok()?;
                self.profiles.current(id, revision)?;
                Some(id)
            });
            if let Some(id) = profile {
                let current = self
                    .profiles
                    .current(id, self.profiles.revision(id).ok_or(())?)
                    .ok_or(())?;
                return Ok(Some(
                    json!({"running":current.fields.name,"tag":self.profiles.tag(id),"readOnly":self.profiles.read_only(id)}),
                ));
            }
            return Ok(Some(json!({"running":name})));
        }
        if reply["pending"].is_u64() {
            return Ok(Some(reply));
        }
        if reply != json!({"drained":true}) {
            return Err(());
        }
        self.pending = None;
        self.kev.stop();
        self.reviews.reset();
        self.access.reset();
        self.service.take();
        Ok(None)
    }

    // Supervision must not restart a drained service while the update replaces the app,
    // and a quit must wait: the installer can leave no app at all if stopped halfway.
    pub fn stop_for_update(&mut self, consent: bool) -> Result<Option<Value>, ()> {
        if self.stopped || self.updating {
            return Err(());
        }
        let reply = self.drain(!consent)?;
        if reply.is_none() {
            self.failed = true;
            self.updating = true;
        }
        Ok(reply)
    }

    // Returns whether a quit waited for the install: the app then leaves without the service.
    pub fn resume_after_update(&mut self) -> bool {
        self.updating = false;
        let quit = std::mem::take(&mut self.quit_waiting);
        if !quit && !self.stopped && !self.profiles.registry().disabled {
            let _ = self.restart();
        }
        quit
    }

    pub fn finish_update(&mut self) -> bool {
        self.updating = false;
        std::mem::take(&mut self.quit_waiting)
    }

    // Tauri's own restart exits with another code and always proceeds.
    pub fn exit_requested(&mut self, code: Option<i32>) -> Exit {
        if code.unwrap_or_default() == 0 {
            if self.updating {
                self.quit_waiting = true;
                return Exit::Wait;
            }
            if self.executing() {
                return Exit::Confirm;
            }
        }
        self.shutdown();
        Exit::Proceed
    }

    // A quit confirmed over a running query still waits for an install.
    pub fn quit_now(&mut self) -> bool {
        if self.updating {
            self.quit_waiting = true;
            return false;
        }
        self.shutdown();
        true
    }

    pub(super) fn change_service(&mut self, operation: &str) -> Result<Value, ()> {
        if self.stopped || self.updating {
            return Err(());
        }
        if operation == "permission" && self.login.item(0) == 2 {
            self.login.item(3);
            return Ok(self.status());
        }
        let disable = match operation {
            "disable" => true,
            // A retry can race recovery. It never has consent to decline new work.
            "retry" if self.service.is_some() => {
                self.enable_login()?;
                return Ok(self.status());
            }
            "restart" | "retry" => false,
            _ => return Err(()),
        };
        // Only this owner can grant access. It cannot grant between this
        // snapshot and a successful drain while holding the host lock.
        let offline_grants = if disable && self.service.is_some() {
            Some(
                self.retained_grants()?
                    .iter()
                    .filter(|row| row["allowed"] == 1)
                    .map(|row| serde_json::from_value(row["destinationRevision"].clone()))
                    .collect::<Result<_, _>>()
                    .map_err(|_| ())?,
            )
        } else {
            None
        };
        if let Some(reply) = self.drain(false)? {
            return Ok(reply);
        }
        // Keep a failed disable stopped in this launch even if storage or macOS refuses.
        self.failed = true;
        self.busy = false;
        let mut registry = self.profiles.registry().clone();
        if registry.disabled != disable {
            registry.offline_grants = offline_grants;
            registry.disabled = disable;
            registry.login_requested = false;
            self.profiles.save_registry(registry)?;
        }
        if disable {
            self.listener.take();
            if self.login.item(2) != 0 {
                return Err(());
            }
        } else {
            self.restart()?;
        }
        Ok(self.status())
    }
}
