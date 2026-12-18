use super::*;

impl Host {
    fn permission_call(&mut self, input: &Value) -> Result<Value, ()> {
        let reply = self
            .service()?
            .call(json!({"command":"permissions","input":input}))?;
        (!reply.is_null()).then_some(reply).ok_or(())
    }

    fn proposals(&mut self) -> Result<Value, ()> {
        let mut rows = self.permission_call(&json!({"kind":"pending"}))?;
        let registry = self.profiles.registry();
        if !registry.withdrawing.is_empty() {
            return Err(());
        }
        for row in rows.as_array_mut().ok_or(())? {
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
            Some("reject") => return state.permission_call(input),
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
            Some("save") => input["changes"].clone(),
            Some("get") => input["targets"].clone(),
            Some("count") => Value::Null,
            _ => return Err(()),
        };
        if !changes.is_null()
            && !changes
                .as_array()
                .is_some_and(|a| (1..=50).contains(&a.len()))
        {
            return Err(());
        }
        state.service()?;
        // A settings visit must not start a saved command or block lease renewal.
        let connection = state
            .access
            .connection(&state.profiles, profile, revision)
            .ok_or(())?;
        let route = state.access.route_id(profile, revision);
        let probes = state.probes.clone();
        drop(state);
        let query = json!({"count":input["kind"]=="count","targets":changes});
        let tables = probes.probe(connection, json!({"catalog":query}))?;
        let mut state = Self::for_form(host, false)?;
        if state.profiles.revision(profile) != Some(revision)
            || state.access.route_id(profile, revision) != route
        {
            return Err(());
        }
        if input["kind"] == "count" {
            // A null probe result means the login or role was rejected.
            return (tables.is_null() || tables.is_u64())
                .then_some(tables)
                .ok_or(());
        }
        let rows = tables.as_array().ok_or(())?;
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
        let next = state.permission_call(input)?;
        state.reviews.refresh_permissions(profile, &next["marks"]);
        Ok(next)
    }
}
