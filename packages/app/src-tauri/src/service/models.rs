use super::*;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Selection {
    pub revision: Uuid,
    pub model: String,
    policy: String,
    thresholds: Option<BTreeMap<String, f64>>,
    key: String,
    #[serde(default)]
    no_credential: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "action", rename_all = "camelCase")]
enum Command {
    Models,
    SaveModel {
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
}

fn credential(
    current: Option<&Selection>,
    revision: Option<Uuid>,
    model: &str,
    key: Option<String>,
) -> Result<String, ()> {
    if revision != current.map(|s| s.revision) {
        return Err(());
    }
    let key = key.unwrap_or_else(|| {
        current
            .filter(|s| s.model == model)
            .map(|s| s.key.clone())
            .unwrap_or_default()
    });
    if key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(());
    }
    Ok(key)
}

fn settings(mut catalog: Value, current: Option<&Selection>) -> Value {
    if let Some(selected) = current {
        catalog["selected"] = json!({
            "revision":selected.revision,
            "model":selected.model,
            "thresholds":if catalog["policy"]==selected.policy {json!(selected.thresholds)} else {Value::Null},
            "hasKey":!selected.key.is_empty()
        });
    }
    catalog
}

impl Host {
    fn model_call(&mut self, input: Value) -> Result<Value, ()> {
        self.service()?
            .call(json!({"command":"model","input":input}))
    }

    pub(super) fn model_command(&mut self, body: &Value) -> Result<Value, ()> {
        let command = Command::deserialize(body).map_err(|_| ())?;
        if let Command::ModelStatus { token } = command {
            return self.model_call(json!({"kind":"status","token":token}));
        }
        let mut catalog = match self.model_call(json!({"kind":"list"})) {
            Ok(catalog) => catalog,
            Err(()) if matches!(command, Command::Models) => json!({"available":[],"policy":""}),
            Err(()) => return Err(()),
        };
        if !self.armed.is_empty() && matches!(command, Command::Models) {
            catalog["automatic"] = json!(self.armed.keys().collect::<Vec<_>>());
        }
        let available = catalog["available"].as_array().ok_or(())?;
        let current = self.profiles.registry().selection.as_ref();
        match command {
            Command::Models => Ok(settings(catalog, current)),
            Command::ModelStatus { .. } => Err(()),
            Command::TestModel {
                revision,
                model,
                key,
            } => {
                let key = credential(current, revision, &model, key)?;
                if cfg!(test) {
                    return Err(());
                }
                self.model_call(json!({"kind":"test","model":model,"key":key}))
            }
            Command::SaveModel {
                revision,
                model,
                policy,
                key,
                thresholds,
            } => {
                let key = credential(current, revision, &model, key)?;
                let adapter = available
                    .iter()
                    .find(|m| m["id"] == model && m["state"] == "available")
                    .ok_or(())?;
                let defaults = adapter["defaults"].as_object().ok_or(())?;
                let no_credential = adapter["credential"].is_null();
                if no_credential && !key.is_empty() {
                    return Err(());
                }
                if catalog["policy"] != policy
                    || thresholds.as_ref().is_some_and(|t| {
                        t.len() != defaults.len()
                            || t.iter().any(|(id, value)| {
                                !defaults.contains_key(id) || !(0.0..=1.0).contains(value)
                            })
                    })
                {
                    return Err(());
                }
                let mut registry = self.profiles.registry().clone();
                registry.selection = Some(Selection {
                    revision: Uuid::new_v4(),
                    model,
                    policy,
                    key,
                    no_credential,
                    thresholds,
                });
                self.profiles.save_registry(registry)?;
                self.armed.clear();
                self.reviews.clear_model(None);
                self.clear_evaluations(None);
                Ok(settings(
                    catalog,
                    self.profiles.registry().selection.as_ref(),
                ))
            }
        }
    }

    pub(super) fn clear_evaluations(&mut self, profile: Option<Uuid>) {
        let mut input = json!({"kind":"clear"});
        if let Some(id) = profile {
            input["profileId"] = json!(id);
        }
        if self.service.is_some() && self.model_call(input).ok() != Some(json!({})) {
            self.service.take();
        }
    }

    pub(super) fn model_for(&self, profile: Uuid) -> Option<&Selection> {
        let model = self.profiles.registry().selection.as_ref()?;
        (!cfg!(test)
            && model.configured()
            && (self.armed.contains_key(&profile) || self.profiles.suggestions(profile)))
        .then_some(model)
    }
}
