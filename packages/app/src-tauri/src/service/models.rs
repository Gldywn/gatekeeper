use super::*;
use crate::{
    installation::{Installation, Status},
    local::{self, KEV, MEMORY_GB, enough_memory},
};

pub(super) struct Download {
    item: Value,
    task: Arc<local::Download>,
    worker: std::thread::JoinHandle<std::io::Result<()>>,
}

impl Download {
    pub(super) fn running(&self) -> bool {
        !self.worker.is_finished()
    }

    fn start(kev: Arc<Installation>, item: Value) -> Self {
        let task = Arc::new(local::Download::new());
        let download = task.clone();
        let asked = kev.asked();
        let worker = std::thread::spawn(move || {
            let snapshot = download.fetch(&kev.store, &KEV)?;
            // The download also proves that the model starts, unless the service was stopped or
            // another model chosen since the person asked for it.
            kev.inspect(snapshot, asked);
            Ok(())
        });
        Self { item, task, worker }
    }

    fn status(&self) -> Result<Value, ()> {
        let mut item = self.item.clone();
        item["failed"] = json!(false);
        item["received"] = json!(
            self.task
                .progress
                .lock()
                .map_err(|_| ())?
                .unwrap_or(item["downloadBytes"].as_u64().ok_or(())?)
        );
        Ok(item)
    }

    pub(super) fn cancel(self) {
        *self.task.progress.lock().unwrap() = None;
        // A retry must not reuse staging until the cancelled transfer has closed it.
        let _ = self.worker.join();
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Selection {
    pub revision: Uuid,
    pub model: String,
    policy: String,
    thresholds: Option<BTreeMap<String, f64>>,
    key: String,
    #[serde(default)]
    no_credential: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "action", rename_all = "camelCase")]
enum Command {
    Models,
    DownloadModel {
        model: String,
        revision: Option<Uuid>,
    },
    CheckModel {
        model: String,
        revision: Option<Uuid>,
    },
    CancelDownload {
        model: String,
        revision: Option<Uuid>,
    },
    RemoveModel {
        model: String,
        revision: Option<Uuid>,
    },
    SaveModel {
        activate: bool,
        revision: Option<Uuid>,
        model: String,
        policy: String,
        key: Option<String>,
        thresholds: Option<BTreeMap<String, f64>>,
    },
    TestModel {
        revision: Option<Uuid>,
        model: String,
        key: Option<String>,
    },
    ModelStatus {
        token: Uuid,
    },
}

impl Selection {
    pub(super) fn input(&self) -> Value {
        json!({"revision":self.revision,"model":self.model,"policy":self.policy,
        "thresholds":self.thresholds,"key":self.key})
    }

    pub(super) fn configured(&self) -> bool {
        self.no_credential || !self.key.is_empty()
    }

    fn current(&self, catalog: &Value) -> bool {
        let Some(adapter) = catalog["available"].as_array().and_then(|list| {
            list.iter()
                .find(|m| m["id"] == self.model && m["state"] == "available")
        }) else {
            return false;
        };
        let Some(defaults) = adapter["defaults"].as_object() else {
            return false;
        };
        catalog["policy"] == self.policy
            && self.no_credential == adapter["credential"].is_null()
            && (!self.no_credential || self.key.is_empty())
            && self.thresholds.as_ref().is_none_or(|t| {
                t.len() == defaults.len()
                    && t.iter()
                        .all(|(id, value)| defaults.contains_key(id) && (0.0..=1.0).contains(value))
            })
    }
}

fn credential(
    current: Option<&Selection>,
    revision: Option<Uuid>,
    key: Option<String>,
) -> Result<String, ()> {
    if revision != current.map(|s| s.revision) {
        return Err(());
    }
    let key = key.unwrap_or_else(|| current.map(|s| s.key.clone()).unwrap_or_default());
    if key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(());
    }
    Ok(key)
}

impl Registry {
    // Keep saved keys, but retire old consent before even an offline launch can count it.
    pub(crate) fn refresh_models(&mut self) {
        let clouds: Value =
            serde_json::from_str(include_str!("../../../../service/src/cloud-models.json"))
                .expect("bundled model catalog");
        for saved in self
            .selection
            .iter_mut()
            .chain(&mut self.saved_model)
            .chain(&mut self.saved_models)
        {
            if clouds["jev"]["previous"] == saved.model {
                saved.model = clouds["jev"]["id"].as_str().expect("Jev id").to_owned();
            }
        }
        if let Some(previous) = self.selection.take_if(|s| clouds["policy"] != s.policy) {
            self.save_model(previous, false);
        }
    }

    fn check_file_revision(&self, model: &str, revision: Option<Uuid>) -> Result<(), ()> {
        let current = self.models().find(|s| s.model == model);
        if model != KEV.id || revision != current.map(|s| s.revision) {
            return Err(());
        }
        Ok(())
    }

    pub(super) fn uses(&self, model: &str) -> bool {
        self.selection.as_ref().is_some_and(|s| s.model == model)
    }

    fn models(&self) -> impl Iterator<Item = &Selection> {
        let mut seen = BTreeSet::new();
        self.selection
            .iter()
            .chain(&self.saved_model)
            .chain(&self.saved_models)
            .filter(move |s| seen.insert(&s.model))
    }

    fn remember_model(&mut self, model: Selection) {
        self.saved_models.retain(|s| s.model != model.model);
        self.saved_models.insert(0, model);
    }

    fn save_model(&mut self, next: Selection, activate: bool) {
        // A downgraded app can write a newer key into either legacy field
        // while preserving our old saved_models entries verbatim.
        if let Some(saved) = self.saved_model.take() {
            self.remember_model(saved);
        }
        if (activate
            || self
                .selection
                .as_ref()
                .is_some_and(|s| s.model == next.model))
            && let Some(mut previous) = self.selection.take()
        {
            previous.revision = Uuid::new_v4();
            self.remember_model(previous);
        }
        self.saved_models.retain(|s| s.model != next.model);
        if activate {
            self.selection = Some(next);
        } else {
            self.saved_models.insert(0, next);
        }
    }
}

#[test]
fn previous_policy_keeps_the_key_but_requires_consent_at_the_new_cutoffs() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let reopen = |registry| {
        let id = Uuid::new_v4();
        let mut profiles = Profiles::open(&dir, id).unwrap();
        profiles.save_registry(registry).unwrap();
        Profiles::open(&dir, id).unwrap().registry().clone()
    };
    for (before, after, policy) in [
        ("jev-1.13.0", "jev-1.16.0", "sql-v6"),
        ("gemini-decision-2", "gemini-decision-2", "sql-v6"),
        ("jev-1.16.0", "jev-1.16.0", "sql-v7"),
        ("gemini-decision-2", "gemini-decision-2", "sql-v7"),
    ] {
        let revision = Uuid::new_v4();
        let key = Uuid::new_v4().to_string();
        let custom = if policy == "sql-v6" {
            json!({"personal_disclosure":0.25})
        } else {
            json!({"identity":0.25,"money":0.2,"company":0.3,"secret":0.1,"unknown":0.4})
        };
        for thresholds in [Value::Null, custom] {
            let selection: Selection = serde_json::from_value(json!({
                "model":before, "revision":revision, "policy":policy,
                "thresholds":thresholds, "key":key
            }))
            .unwrap();
            let mut registry = reopen(Registry {
                selection: Some(selection),
                ..Registry::default()
            });
            assert!(registry.selection.is_none());
            let mut saved = registry.saved_models[0].clone();
            assert_eq!(credential(Some(&saved), Some(revision), None).unwrap(), key);
            let models = json!({"policy":"sql-v8","available":[{
                "id":after, "state":"available", "credential":"apiKey",
                "defaults":{"identity":0.3,"money":0.2,"company":0.3,"secret":0.1,"unknown":0.4}
            }]});
            let catalog = settings(models.clone(), &registry);
            assert_eq!(catalog["hasSelection"], false);
            assert_eq!(
                catalog["selected"],
                json!({
                    "model":after, "revision":revision, "hasKey":true,
                    "thresholds":null, "needsUpdate":true, "inUse":false
                })
            );
            saved.policy = "sql-v8".into();
            saved.thresholds = None;
            registry.save_model(saved, true);
            assert_eq!(
                settings(models, &reopen(registry))["selected"]["inUse"],
                true
            );
        }
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_key_saved_by_an_older_release_supersedes_its_inactive_copy() {
    let model = |id: &str| Selection {
        model: id.into(),
        revision: Uuid::new_v4(),
        key: Uuid::new_v4().to_string(),
        no_credential: false,
        generation: None,
        thresholds: None,
        policy: "test".into(),
    };
    for selected in [true, false] {
        let current = model("one");
        let mut registry = Registry {
            selection: selected.then(|| current.clone()),
            saved_model: (!selected).then(|| current.clone()),
            saved_models: vec![model("one")],
            ..Registry::default()
        };
        assert_eq!(registry.models().count(), 1);
        registry.save_model(model("two"), true);
        assert_eq!(registry.saved_models.len(), 1);
        assert_eq!(registry.saved_models[0].key, current.key);
    }
}

#[test]
fn download_does_not_accept_an_arbitrary_source() {
    let mut request = json!({"action":"downloadModel","model":KEV.id});
    assert!(Command::deserialize(&request).is_ok());
    request["source"] = json!("http://127.0.0.1");
    assert!(Command::deserialize(&request).is_err());
}

#[cfg(test)]
pub(super) fn check_offline_download(host: &mut Host) {
    assert!(host.service.is_none());
    let task = Arc::new(local::Download {
        progress: Mutex::new(Some(31)),
    });
    let pending = task.clone();
    let worker = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        while pending.progress.lock().unwrap().is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        Err(std::io::ErrorKind::Interrupted.into())
    });
    host.download = Some(Download {
        item: json!({"id":KEV.id,"state":"download","downloadBytes":KEV.bytes()}),
        task: task.clone(),
        worker,
    });
    assert_eq!(host.status()["downloading"], true);
    let catalog = host.model_command(&json!({"action":"models"})).unwrap();
    assert_eq!(catalog["available"][0]["id"], KEV.id);
    assert_eq!(catalog["available"][0]["received"], 31);
    for (model, revision) in [("other", Value::Null), (KEV.id, json!(Uuid::new_v4()))] {
        assert!(
            host.model_command(
                &json!({"action":"cancelDownload","model":model,"revision":revision})
            )
            .is_err()
        );
        assert_eq!(*task.progress.lock().unwrap(), Some(31));
    }
    let stopped = host
        .model_command(&json!({"action":"cancelDownload","model":KEV.id}))
        .unwrap();
    assert_eq!(stopped["available"], json!([]));
    assert!(host.download.is_none());
    assert_eq!(host.status()["downloading"], false);
    assert!(task.progress.lock().unwrap().is_none());
    assert!(!KEV.installed(&host.kev.store).unwrap());
}

#[cfg(test)]
pub(super) fn transfer(host: &Host) -> Arc<local::Download> {
    host.download.as_ref().unwrap().task.clone()
}

// Leaves its second attempt running.
#[cfg(test)]
pub(super) fn check_failed_download(host: &mut Host) {
    let full = std::io::ErrorKind::StorageFull;
    host.download = Some(Download {
        item: json!({"id":KEV.id,"state":"download","downloadBytes":KEV.bytes()}),
        task: Arc::default(),
        worker: std::thread::spawn(move || Err(full.into())),
    });
    while host.download.as_ref().is_some_and(Download::running) {
        std::thread::sleep(Duration::from_millis(5));
    }
    let entry = |catalog: Value| {
        let list = catalog["available"].as_array().unwrap();
        list.iter().find(|m| m["id"] == KEV.id).unwrap().clone()
    };
    // Any page that lists the models may come before the one that shows this one.
    for _ in 0..3 {
        let failed = entry(host.model_command(&json!({"action":"models"})).unwrap());
        assert_eq!(
            (&failed["state"], &failed["failed"]),
            (&json!("download"), &json!(true))
        );
    }
    let retried = host.model_command(&json!({"action":"downloadModel","model":KEV.id}));
    assert_ne!(entry(retried.unwrap())["failed"], true);
}

#[test]
fn configuring_another_model_preserves_consent_and_separate_settings() {
    let make = |name: &str, cutoff: f64| Selection {
        model: name.into(),
        revision: Uuid::new_v4(),
        key: Uuid::new_v4().to_string(),
        no_credential: false,
        generation: None,
        thresholds: Some(BTreeMap::from([("risk".into(), cutoff)])),
        policy: "test".into(),
    };
    let first = make("one", 0.15);
    let second = make("two", 0.80);
    let mut registry = Registry {
        saved_model: Some(first.clone()),
        ..Registry::default()
    };
    registry.save_model(second.clone(), false);
    assert!(registry.selection.is_none());
    assert_eq!(registry.models().count(), 2);
    registry.save_model(first.clone(), true);
    registry.save_model(second.clone(), false);
    assert_eq!(registry.selection.as_ref().unwrap().key, first.key);
    registry.save_model(second.clone(), true);
    assert_eq!(registry.selection.as_ref().unwrap().key, second.key);
    assert_eq!(registry.saved_models.len(), 1);
    let old = &registry.saved_models[0];
    assert_eq!(old.thresholds, first.thresholds);
    assert_eq!(old.key, first.key);
    assert!(credential(Some(old), Some(first.revision), None).is_err());
    assert!(credential(Some(old), Some(second.revision), None).is_err());
}

fn settings(mut catalog: Value, registry: &Registry) -> Value {
    let mut saved = Vec::new();
    for selected in registry.models() {
        let valid = selected.current(&catalog);
        let description = json!({
            "revision":selected.revision,
            "model":selected.model,
            "thresholds":if valid {json!(selected.thresholds)} else {Value::Null},
            "needsUpdate":!valid,
            "inUse":saved.is_empty() && registry.selection.is_some() && valid && selected.configured(),
            "hasKey":!selected.key.is_empty()
        });
        saved.push(description);
    }
    if !saved.is_empty() {
        catalog["hasSelection"] = json!(registry.selection.is_some());
        catalog["selected"] = saved.remove(0);
        catalog["saved"] = Value::Array(saved);
    }
    catalog
}

impl Host {
    fn model_call(&mut self, input: Value) -> Result<Value, ()> {
        self.service()?
            .call(json!({"command":"model","input":input}))
    }

    fn local_ready(&self, selected: &Selection) -> bool {
        selected.model == KEV.id
            && KEV.supported()
            && self.kev.intact()
            && KEV.current(&self.kev.store).is_ok_and(|s| {
                Some(s.generation.id) == selected.generation
                    && !matches!(self.kev.status(&s), Some(Status::Rejected))
            })
    }

    // A restore or removal outside Settings must invalidate consent before
    // the service restores delegations or claims the next read.
    pub(super) fn check_installation(&mut self) -> Result<(), ()> {
        if let Some(selected) = &self.profiles.registry().selection
            && selected.no_credential
            && !self.local_ready(selected)
        {
            self.deactivate_local(&selected.model.clone())?;
        }
        Ok(())
    }

    fn deactivate_local(&mut self, model: &str) -> Result<(), ()> {
        let registry = self.profiles.registry();
        let mut next = registry.clone();
        if let Some(selected) = registry.models().find(|s| s.model == model) {
            let mut saved = selected.clone();
            saved.revision = Uuid::new_v4();
            saved.generation = None;
            next.save_model(saved, false);
        }
        self.change_model(next)
    }

    // Describes what is installed. It never starts the model, whoever lists it.
    fn describe_local(&mut self, catalog: &mut Value) -> Result<(), ()> {
        self.check_installation()?;
        for item in catalog["available"].as_array_mut().ok_or(())? {
            if item["location"] != "local" || item["state"] != "available" {
                continue;
            }
            if item["id"] != KEV.id || !KEV.supported() {
                item["state"] = json!("unavailable");
                continue;
            }
            item["downloadBytes"] = json!(KEV.bytes());
            if let Some(job) = &self.download {
                if job.running() {
                    *item = job.status()?;
                    continue;
                }
                let result = self.download.take().ok_or(())?.worker.join();
                self.download_failed = !matches!(result, Ok(Ok(())));
                if self.download_failed {
                    self.failure(crate::usage::Failure::ModelDownload);
                }
            }
            match KEV.current(&self.kev.store) {
                Ok(snapshot) => match self.kev.status(&snapshot) {
                    None | Some(Status::Ready) => (),
                    Some(Status::Checking) => item["checking"] = json!(true),
                    Some(status) => {
                        self.failure(crate::usage::Failure::ModelCheck);
                        item["failed"] = json!(true);
                        // After a failed start the files are still good, and so is the choice of
                        // this model. Changed files need a removal.
                        if matches!(status, Status::Rejected) {
                            item["state"] = json!("unavailable");
                        }
                    }
                },
                Err(e)
                    if e.kind() == std::io::ErrorKind::NotFound
                        && !KEV.installed(&self.kev.store).map_err(|_| ())? =>
                {
                    if enough_memory() {
                        item["state"] = json!("download");
                        item["failed"] = json!(self.download_failed);
                    } else {
                        item["state"] = json!("unavailable");
                        item["memory"] = json!(MEMORY_GB);
                    }
                }
                Err(_) => {
                    self.failure(crate::usage::Failure::ModelCheck);
                    item["state"] = json!("unavailable");
                    item["failed"] = json!(true);
                }
            }
        }
        Ok(())
    }

    pub(super) fn model_command(&mut self, body: &Value) -> Result<Value, ()> {
        let command = Command::deserialize(body).map_err(|_| ())?;
        if let Command::ModelStatus { token } = command {
            let status = self.model_call(json!({"kind":"status","token":token}))?;
            if status["connected"] == false {
                self.failure(crate::usage::Failure::ModelCheck);
            }
            return Ok(status);
        }
        // The transfer belongs to the host. Even a stopped or unresponsive
        // child must not prevent cancellation.
        if let Command::CancelDownload { model, revision } = command {
            self.profiles
                .registry()
                .check_file_revision(&model, revision)?;
            if self
                .download
                .as_ref()
                .is_some_and(|job| job.item["id"] != model)
            {
                return Err(());
            }
            if let Some(job) = self.download.take() {
                job.cancel();
            }
            return self.model_command(&json!({"action":"models"}));
        }
        let mut catalog = match self.model_call(json!({"kind":"list"})) {
            Ok(catalog) => catalog,
            Err(()) if matches!(command, Command::Models) => {
                let available = match &self.download {
                    Some(job) if job.running() => vec![job.status()?],
                    _ => Vec::new(),
                };
                json!({"available":available,"policy":""})
            }
            Err(()) => return Err(()),
        };
        self.describe_local(&mut catalog)?;
        if !self.armed.is_empty() && matches!(command, Command::Models) {
            catalog["automatic"] = json!(self.armed.keys().collect::<Vec<_>>());
        }
        let available = catalog["available"].as_array().ok_or(())?;
        let registry = self.profiles.registry();
        let current = |model: &str| registry.models().find(|s| s.model == model);
        match command {
            Command::Models => Ok(settings(catalog, registry)),
            Command::DownloadModel {
                ref model,
                revision,
            }
            | Command::CheckModel {
                ref model,
                revision,
            }
            | Command::RemoveModel {
                ref model,
                revision,
            } => {
                registry.check_file_revision(model, revision)?;
                let item = available
                    .iter()
                    .find(|m| m["id"] == *model && m["location"] == "local")
                    .ok_or(())?;
                let state = &item["state"];
                match command {
                    Command::DownloadModel { .. }
                        if state == "download" && self.download.is_none() =>
                    {
                        self.download_failed = false;
                        self.download = Some(Download::start(self.kev.clone(), item.clone()));
                    }
                    Command::CheckModel { .. } if state == "available" => {
                        let snapshot = KEV.current(&self.kev.store).map_err(|_| ())?;
                        self.kev.inspect(snapshot, self.kev.asked());
                    }
                    Command::RemoveModel { .. }
                        if state == "available"
                            || (state == "unavailable" && item["failed"] == true) =>
                    {
                        self.deactivate_local(model)?;
                        // Nothing may still use the files that go.
                        if !self.kev.stop_now() {
                            return Err(());
                        }
                        KEV.remove(&self.kev.store).map_err(|_| ())?;
                    }
                    _ => return Err(()),
                }
                self.model_command(&json!({"action":"models"}))
            }
            Command::ModelStatus { .. } | Command::CancelDownload { .. } => Err(()),
            Command::TestModel {
                revision,
                model,
                key,
            } => {
                let key = credential(current(&model), revision, key)?;
                if cfg!(test) {
                    return Err(());
                }
                self.model_call(json!({"kind":"test","model":model,"key":key}))
            }
            Command::SaveModel {
                activate,
                revision,
                model,
                policy,
                key,
                thresholds,
            } => {
                let key = credential(current(&model), revision, key)?;
                let adapter = available.iter().find(|m| m["id"] == model).ok_or(())?;
                let no_credential = adapter["credential"].is_null();
                let generation = if no_credential {
                    let snapshot = KEV.current(&self.kev.store).map_err(|_| ())?;
                    // A choice needs a start that worked. New cutoffs for the model in use do not.
                    let kept = registry
                        .selection
                        .as_ref()
                        .is_some_and(|s| self.local_ready(s));
                    let started = matches!(self.kev.status(&snapshot), Some(Status::Ready));
                    if model != KEV.id || (activate && !kept && !started) {
                        return Err(());
                    }
                    Some(snapshot.generation.id)
                } else {
                    None
                };
                let selection = Selection {
                    generation,
                    revision: Uuid::new_v4(),
                    model,
                    policy,
                    key,
                    no_credential,
                    thresholds,
                };
                if !selection.current(&catalog) || (activate && !selection.configured()) {
                    return Err(());
                }
                let mut registry = registry.clone();
                let local = activate && no_credential;
                registry.save_model(selection, activate);
                self.change_model(registry)?;
                if local {
                    self.kev.activate();
                }
                Ok(settings(catalog, self.profiles.registry()))
            }
        }
    }

    fn change_model(&mut self, registry: Registry) -> Result<(), ()> {
        let active = |registry: &Registry| registry.selection.as_ref().map(|s| s.revision);
        let changed = active(&registry) != active(self.profiles.registry());
        // The memory goes back as soon as another model, or none, checks the reads.
        if !registry.uses(KEV.id) {
            self.kev.stop();
        }
        self.profiles.save_registry(registry)?;
        // A delegation covers one selection revision, independent of other saved models.
        if changed {
            self.armed.clear();
            self.reviews.clear_model();
            self.clear_evaluations(None);
        }
        Ok(())
    }

    pub(super) fn clear_evaluations(&mut self, leases: Option<Vec<Value>>) {
        let input = match leases {
            Some(ids) if ids.is_empty() => return,
            Some(ids) => json!({"kind":"drop","leases":ids}),
            None => json!({"kind":"clear"}),
        };
        if self.service.is_some() && self.model_call(input).ok() != Some(json!({})) {
            self.service.take();
        }
    }

    pub(super) fn model_for(&self) -> Option<&Selection> {
        let model = self.profiles.registry().selection.as_ref()?;
        // Tests never reach a provider. The local fixture stays on this machine, and the test
        // service answers every cloud request itself.
        (model.configured()
            && if model.no_credential {
                self.local_ready(model)
            } else {
                !cfg!(test) || self.entry.to_string_lossy().contains("test-service")
            })
        .then_some(model)
    }
}
