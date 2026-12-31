use super::*;

fn catalog_result(
    access: &mut access::Access,
    key: (Uuid, Uuid),
    revision: Uuid,
    count: bool,
    tables: Value,
) -> Result<Value, ()> {
    if tables.is_null() {
        access.reject_catalog(key, revision);
    }
    if access.catalog_rejected(key, revision) {
        return count.then_some(Value::Null).ok_or(());
    }
    match (count, &tables) {
        (true, n) if n.is_u64() => Ok(tables),
        (false, Value::Array(_)) => Ok(tables),
        _ => Err(()),
    }
}

#[test]
fn catalog_rejections_apply_only_to_the_current_edit() {
    let mut access = access::Access::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let revision = Uuid::new_v4();
    assert!(catalog_result(&mut access, key, revision, true, json!(false)).is_err());
    assert!(!access.rejected(key));
    assert_eq!(
        catalog_result(&mut access, key, revision, true, Value::Null),
        Ok(Value::Null)
    );
    access.reset();
    assert!(access.rejected(key));
    assert!(catalog_result(&mut access, key, revision, false, json!([])).is_err());
    let edited = (key.0, Uuid::new_v4());
    assert_eq!(
        catalog_result(&mut access, edited, revision, true, json!(0)),
        Ok(json!(0))
    );
    assert!(catalog_result(&mut access, edited, revision, false, Value::Null).is_err());
    assert!(access.rejected(edited));
}

impl Host {
    fn permission_call(&mut self, input: &Value) -> Result<Value, ()> {
        let reply = self
            .service()?
            .call(json!({"command":"permissions","input":input}))?;
        (!reply.is_null()).then_some(reply).ok_or(())
    }

    // Bound each private service reply independently of the number of columns.
    fn pages(&mut self, mut input: Value) -> Result<Value, ()> {
        let mut rows = Vec::new();
        loop {
            let result = self.permission_call(&input)?;
            let page = result.as_array().ok_or(())?;
            let memories = page
                .iter()
                .take_while(|r| r["remember"] == true || input["kind"] == "memory")
                .count();
            rows.extend_from_slice(page);
            if memories < 128 {
                return Ok(Value::Array(rows));
            }
            input["after"] = page[memories - 1]["id"].clone();
        }
    }

    fn proposals(&mut self) -> Result<Value, ()> {
        let mut rows = self.pages(json!({"kind":"pending"}))?;
        let registry = self.profiles.registry();
        if !registry.withdrawing.is_empty() {
            return Err(());
        }
        for row in rows.as_array_mut().ok_or(())? {
            if row["remember"] == true {
                continue;
            }
            let agent = registry
                .registrations
                .values()
                .find(|a| {
                    row["registrationId"] == json!(a.id) && !registry.revoking.contains(&a.id)
                })
                .ok_or(())?;
            row["agent"] = json!(agent.name());
            row["harness"] = json!(agent.client);
            row.as_object_mut().ok_or(())?.remove("registrationId");
        }
        Ok(rows)
    }

    pub fn permissions(host: &Mutex<Self>, input: &Value) -> Result<Value, ()> {
        Self::check_permissions(host, input, Probes::probe)
    }

    pub(in crate::service) fn check_permissions(
        host: &Mutex<Self>,
        input: &Value,
        probe: impl FnOnce(&Probes, crate::connection::Connection, Value) -> Result<Value, ()>,
    ) -> Result<Value, ()> {
        let mut state = Self::for_form(host, false)?;
        if input == &json!({"kind":"pending"}) {
            return state.proposals();
        }
        let profile = Uuid::deserialize(&input["profileId"]).map_err(|_| ())?;
        let revision = Uuid::deserialize(&input["destinationRevision"]).map_err(|_| ())?;
        if state.profiles.revision(profile) != Some(revision) {
            return Err(());
        }
        let changes = match input["kind"].as_str() {
            Some("reject" | "forget" | "resume" | "undo") => return state.permission_call(input),
            Some("memory") => return state.pages(input.clone()),
            Some("rules") => {
                return state.permission_call(
                    &json!({"kind":"get","profileId":profile,"destinationRevision":revision}),
                );
            }
            Some("accept") => state
                .proposals()?
                .as_array()
                .ok_or(())?
                .iter()
                .find(|p| {
                    p["id"] == input["id"]
                        && p["profileId"] == input["profileId"]
                        && p["destinationRevision"] == input["destinationRevision"]
                        && p["revision"] == input["revision"]
                })
                .ok_or(())?["changes"]
                .clone(),
            Some("save" | "correct") => input["changes"].clone(),
            Some("get") => input["targets"].clone(),
            Some("suggest") if state.profiles.shares_schema(profile) => Value::Null,
            Some("count" | "schema") => Value::Null,
            _ => return Err(()),
        };
        if !changes.is_null()
            && !changes
                .as_array()
                .is_some_and(|a| (1..=50).contains(&a.len()))
        {
            return Err(());
        }
        let correction = if input["kind"] == "correct" {
            let reference = Uuid::deserialize(&input["reference"]).map_err(|_| ())?;
            Some((
                reference,
                state.correction(profile, reference, input.clone())?,
            ))
        } else {
            None
        };
        let count = input["kind"] == "count";
        let key = (profile, state.profiles.edit_id(profile).ok_or(())?);
        let window = state.window_access(profile)?;
        // A correction belongs to an already admitted Queue card and its lease.
        if correction.is_none() && (input["window"] != window || !window["needs"].is_null()) {
            return Err(());
        }
        if state.access.catalog_rejected(key, revision) {
            return catalog_result(&mut state.access, key, revision, count, Value::Null);
        }
        let owner = state.service()?.authority().ok_or(())?.0;
        // A settings visit must not start a saved command or block lease renewal.
        let connection = state
            .access
            .connection(&state.profiles, profile, revision)
            .ok_or(())?;
        let route = state.access.route_id(profile, revision);
        if route.is_none() && state.profiles.setup(profile).is_some() {
            return Err(());
        }
        let schema = input["kind"] == "schema";
        if schema
            && input
                != &json!({"kind":"schema","profileId":profile,
            "destinationRevision":revision,"window":window})
        {
            return Err(());
        }
        let probes = state.probes.clone();
        drop(state);
        let query = if schema {
            json!({"schema":true})
        } else {
            json!({"count":count,"targets":changes})
        };
        let tables = probe(&probes, connection, json!({"catalog":query}))?;
        let mut state = Self::for_form(host, false)?;
        if state.profiles.revision(profile) != Some(revision)
            || state.service()?.authority().ok_or(())?.0 != owner
            || state.profiles.edit_id(profile) != Some(key.1)
            || state.access.route_id(profile, revision) != route
            || (correction.is_none() && state.window_access(profile)? != window)
        {
            return Err(());
        }
        let tables = catalog_result(&mut state.access, key, revision, count, tables)?;
        if count || schema {
            return Ok(tables);
        }
        let rows = tables.as_array().ok_or(())?;
        if input["kind"] == "suggest" {
            return state.suggest_questions(profile, revision, input, rows);
        }
        if input["kind"] == "get" {
            let mut reply = state.permission_call(&json!({
                "kind":"get","profileId":profile,"destinationRevision":revision
            }))?;
            reply["tables"] = tables;
            return Ok(reply);
        }
        for change in changes.as_array().ok_or(())? {
            if !rows.iter().any(|t| {
                t["schema"] == change["schema"]
                    && t["table"] == change["table"]
                    && (change.get("column").is_none()
                        || t["columns"]
                            .as_array()
                            .is_some_and(|c| c.contains(&change["column"])))
            }) {
                return Err(());
            }
        }
        let registry = state.profiles.registry();
        if !registry.revoking.is_empty() || !registry.withdrawing.is_empty() {
            return Err(());
        }
        let mut change = correction
            .as_ref()
            .map_or(input, |(_, change)| change)
            .clone();
        change.as_object_mut().ok_or(())?.remove("window");
        let next = state.permission_call(&change)?;
        let ended = state.reviews.refresh_permissions(
            profile,
            &next,
            changes.as_array().ok_or(())?,
            correction.map(|(reference, _)| reference),
        );
        state.clear_evaluations(Some(ended));
        Ok(next)
    }
}
