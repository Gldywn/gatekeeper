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

fn settings(mut catalog: Value, registry: &Registry) -> Value {
    if let Some(selected) = registry
        .selection
        .as_ref()
        .or(registry.saved_model.as_ref())
    {
        let valid = selected.current(&catalog);
        catalog["selected"] = json!({
            "revision":selected.revision,
            "model":selected.model,
            "thresholds":if valid {json!(selected.thresholds)} else {Value::Null},
            "needsUpdate":!valid,
            "inUse":registry.selection.is_some() && valid && selected.configured(),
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
        let registry = self.profiles.registry();
        let current = registry
            .selection
            .as_ref()
            .or(registry.saved_model.as_ref());
        match command {
            Command::Models => Ok(settings(catalog, registry)),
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
                activate,
                revision,
                model,
                policy,
                key,
                thresholds,
            } => {
                let key = credential(current, revision, &model, key)?;
                let adapter = available.iter().find(|m| m["id"] == model).ok_or(())?;
                let no_credential = adapter["credential"].is_null();
                let selection = Selection {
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
                (registry.selection, registry.saved_model) = if activate {
                    (Some(selection), None)
                } else {
                    (None, Some(selection))
                };
                self.profiles.save_registry(registry)?;
                self.armed.clear();
                self.reviews.clear_model(None);
                self.clear_evaluations(None);
                Ok(settings(catalog, self.profiles.registry()))
            }
        }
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
        (!cfg!(test) && model.configured()).then_some(model)
    }
}
