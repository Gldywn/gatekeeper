use super::*;
use crate::connection::Cause;
use std::os::unix::fs::DirBuilderExt;

impl Profiles {
    fn handle(
        &mut self,
        body: &Value,
        test: impl FnOnce(Connection) -> Result<(), Cause>,
    ) -> Result<Value, ()> {
        Ok(match self.prepare(body, |_| false)? {
            Response::Done(value) => value,
            Response::Probe(trial) => {
                let outcome = test(trial.connection.clone());
                self.settle(*trial, outcome.map(|()| None).map_err(Refusal::from))
            }
        })
    }
}

fn assert_reopened(mut actual: Value, expected: &Value) {
    if let Some(rows) = actual.as_array() {
        assert_eq!(rows.len(), expected.as_array().unwrap().len());
        for (index, row) in rows.iter().enumerate() {
            assert_reopened(row.clone(), &expected[index]);
        }
        return;
    }
    assert!(Uuid::deserialize(&actual["activation"]).is_ok());
    assert_ne!(actual["activation"], expected["activation"]);
    actual["activation"] = expected["activation"].clone();
    assert_eq!(&actual, expected);
}

fn store() -> Profiles {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    Profiles::open(&dir, Uuid::new_v4()).unwrap()
}

#[test]
fn history_key_survives_reopen_without_silently_replacing_a_lost_key() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let id = Uuid::new_v4();
    let mut store = Profiles::open(&dir, id).unwrap();
    assert!(store.archive_key(false).is_none());
    let key = store.archive_key(true).unwrap();
    store.handle(&draft(), no_test).unwrap();
    assert_eq!(
        Profiles::open(&dir, id).unwrap().archive_key(false),
        Some(key)
    );
    let mut legacy: Value = serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
    legacy.as_object_mut().unwrap().remove("archive_created");
    store
        .vault
        .write(&serde_json::to_vec(&legacy).unwrap())
        .unwrap();
    let mut reopened = Profiles::open(&dir, id).unwrap();
    assert_eq!(reopened.archive_key(true), Some(key));
    std::fs::remove_file(&reopened.archive.0).unwrap();
    assert_eq!(reopened.archive_key(false), Some(key));
    assert_eq!(reopened.archive_key(true), Some(key));
    assert!(!reopened.archive.0.exists());
    assert!(
        Profiles::open(&dir, id)
            .unwrap()
            .archive_key(true)
            .is_none()
    );
    assert!(
        Profiles::open(&dir, Uuid::new_v4())
            .unwrap()
            .archive_key(false)
            .is_none()
    );
}

#[test]
fn the_first_tab_survives_reopen_and_starts_on_queue_in_an_earlier_save() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let id = Uuid::new_v4();
    let mut store = Profiles::open(&dir, id).unwrap();
    let saved = store.handle(&draft(), no_test).unwrap();
    let mut earlier: Value = serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
    let removed = earlier["relay"]
        .as_object_mut()
        .unwrap()
        .remove("ask_first");
    assert_eq!(removed, Some(json!(false)));
    store
        .vault
        .write(&serde_json::to_vec(&earlier).unwrap())
        .unwrap();
    let mut store = Profiles::open(&dir, id).unwrap();
    let mut registry = store.registry().clone();
    assert!(!registry.ask_first);
    registry.ask_first = true;
    store.save_registry(registry).unwrap();
    let mut store = Profiles::open(&dir, id).unwrap();
    assert!(store.registry().ask_first);
    let profiles = store
        .handle(&json!({"action":"profiles"}), no_test)
        .unwrap();
    assert_reopened(profiles, &saved["profiles"]);
}

fn draft() -> Value {
    json!({"action":"save","fields":{"name":"Billing","host":"db.example.com","port":5432,
        "database":"ledger","user":"analyst","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false})
}

fn no_test(_: Connection) -> Result<(), Cause> {
    panic!("unexpected connection")
}

#[test]
fn temporary_database_preserves_default_and_only_restores_its_own_settings() {
    let mut store = store();
    let mut request = draft();
    request["fields"]["database"] = json!("billing");
    let row = store.handle(&request, no_test).unwrap()["profiles"][0].clone();
    let id = Uuid::deserialize(&row["profileId"]).unwrap();
    let revision = store.revision(id).unwrap();
    let first = store.stage(id, "analytics".into()).unwrap();
    assert_eq!(store.revision(id), Some(revision));
    assert!(store.finish_switch(&Value::Null).is_none());
    let next = store.stage(id, "analytics".into()).unwrap();
    assert_eq!(first["destinationRevision"], next["destinationRevision"]);
    assert_ne!(first["activation"], next["activation"]);
    assert_eq!(store.finish_switch(&next["activation"]), Some(id));
    let alternate = store.revision(id).unwrap();
    assert_ne!(alternate, revision);
    assert!(store.current(id, revision).is_none());
    assert_eq!(
        store.current(id, alternate).unwrap().fields.database,
        "analytics"
    );
    let active = store.directory.summaries().unwrap().remove(0);
    assert_ne!(active["editId"], row["editId"]);
    assert_eq!(active["defaultDatabase"], "billing");
    let mut settings = active["settings"].clone();
    settings["schemaAccess"] = json!(true);
    let edited = store
        .handle(
            &json!({"action":"settings","editId":active["editId"],"settings":settings}),
            no_test,
        )
        .unwrap();
    request["editId"] = edited["profiles"][0]["editId"].clone();
    request["fields"]["name"] = json!("Finance");
    let saved = store.handle(&request, no_test).unwrap();
    assert_eq!(saved["profiles"][0]["database"], "analytics");
    assert_eq!(store.revision(id), Some(alternate));
    assert!(store.shares_schema(id));
    let reopened: Directory =
        serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
    let saved = reopened.summaries().unwrap().remove(0);
    assert_eq!(saved["database"], "billing");
    assert_eq!(saved["settings"]["schemaAccess"], false);
    let back = store.stage(id, "billing".into()).unwrap();
    assert_eq!(store.finish_switch(&back["activation"]), Some(id));
    assert_eq!(store.revision(id), Some(revision));
    assert!(!store.shares_schema(id));
    let again = store.stage(id, "analytics".into()).unwrap();
    assert_eq!(again["schemaAccess"], true);
    assert_eq!(again["destinationRevision"], next["destinationRevision"]);
    let edit = store.edit_id(id).unwrap();
    store
        .handle(&json!({"action":"forget","editId":edit}), no_test)
        .unwrap();
    assert_eq!(store.finish_switch(&again["activation"]), Some(id));
    assert_eq!(
        store.directory.summaries().unwrap()[0]["hasPassword"],
        false
    );
    let back = store.stage(id, "billing".into()).unwrap();
    let edit = store.edit_id(id).unwrap();
    store
        .handle(&json!({"action":"remove","editId":edit}), no_test)
        .unwrap();
    assert!(store.finish_switch(&back["activation"]).is_none());
    assert!(!store.has_connections());
}

#[test]
fn rail_order_changes_only_positions_and_survives_reopen_and_edits() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let installation = Uuid::new_v4();
    let mut store = Profiles::open(&dir, installation).unwrap();
    let mut request = draft();
    for name in ["Billing", "Production", "Dev"] {
        request["fields"]["name"] = json!(name);
        store.handle(&request, no_test).unwrap();
    }
    let targets = store.targets();
    let mut rows = store.directory.summaries().unwrap();
    let ids = rows.iter().map(|p| &p["profileId"]).collect::<Vec<_>>();
    let order = |ids: Value| json!({"action":"orderConnections","profileIds":ids});
    let original = store.vault.read().unwrap();
    for invalid in [
        json!([ids[0], ids[1]]),
        json!([ids[0], ids[1], ids[1]]),
        json!([ids[0], ids[1], Uuid::new_v4()]),
        json!([ids[0], ids[1], ids[2], ids[0]]),
    ] {
        assert!(store.handle(&order(invalid), no_test).is_err());
        assert!(store.vault.read().unwrap() == original);
    }
    let change = order(json!([ids[2], ids[0], ids[1]]));
    assert!(store.handle(&change, no_test).unwrap().is_null());
    let mut store = Profiles::open(&dir, installation).unwrap();
    assert_reopened(store.targets(), &targets);
    for (row, position) in rows.iter_mut().zip([1, 2, 0]) {
        row["railPosition"] = json!(position);
    }
    assert_reopened(json!(store.directory.summaries().unwrap()), &json!(rows));

    request["editId"] = rows[2]["editId"].clone();
    request["password"] = Value::Null;
    request["fields"]["name"] = json!("Sandbox");
    store.handle(&request, no_test).unwrap();
    store
        .handle(
            &json!({"action":"remove","editId":rows[0]["editId"]}),
            no_test,
        )
        .unwrap();
    store.handle(&draft(), no_test).unwrap();
    assert!(store.handle(&change, no_test).is_err());
    let rows = Profiles::open(&dir, installation)
        .unwrap()
        .directory
        .summaries()
        .unwrap();
    assert_eq!(rows[0]["railPosition"], 2);
    assert_eq!(rows[1]["name"], "Sandbox");
    assert_eq!(rows[1]["railPosition"], 0);
    assert!(rows[2].get("railPosition").is_none());
}

#[test]
fn an_untagged_directory_reopens_without_rewriting_old_profiles() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let installation = Uuid::new_v4();
    let mut store = Profiles::open(&dir, installation).unwrap();
    let key = store.archive_key(true).unwrap();
    let saved = store.handle(&draft(), no_test).unwrap();
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let bytes = store.vault.read().unwrap().unwrap();
    let mut legacy: Value = serde_json::from_slice(&bytes).unwrap();
    // The previous directory format always wrote a connection color.
    legacy["preferences"][0]["settings"]["color"] = json!("Rose");
    let bytes = serde_json::to_vec(&legacy).unwrap();
    store.vault.write(&bytes).unwrap();
    assert!(legacy.get("tags").is_none());
    assert!(legacy["preferences"][0].get("tag_id").is_none());
    let mut reopened = Profiles::open(&dir, installation).unwrap();
    assert_eq!(reopened.archive_key(false), Some(key));
    assert_eq!(reopened.label(id).as_deref(), Some("Billing (read-only)"));
    assert_eq!(json!(reopened.color(id)), "Graphite");
    assert!(
        json!(reopened.directory)["preferences"][0]["settings"]
            .get("color")
            .is_none()
    );
    assert_reopened(
        reopened.directory.summaries().unwrap().remove(0),
        &saved["profiles"][0],
    );
    assert_eq!(reopened.vault.read().unwrap().unwrap(), bytes);
}

#[test]
fn an_existing_label_collision_can_be_repaired_without_blocking_other_saves() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let installation = Uuid::new_v4();
    let mut store = Profiles::open(&dir, installation).unwrap();
    store.handle(&draft(), no_test).unwrap();
    let mut other = draft();
    other["fields"]["name"] = json!("Billing (read-only)");
    assert!(store.handle(&other, no_test).is_err());
    other["fields"]["name"] = json!("Atlas");
    let saved = store.handle(&other, no_test).unwrap();
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let mut old = store.directory.clone();
    old.profiles.get_mut(&id).unwrap().connection.fields.name = "Billing (read-only)".into();
    store
        .vault
        .write(&serde_json::to_vec(&old).unwrap())
        .unwrap();

    let mut reopened = Profiles::open(&dir, installation).unwrap();
    assert_eq!(
        reopened.label(id).as_deref(),
        Some("Billing (read-only) (read-only)")
    );
    other["fields"]["name"] = json!("Reports");
    reopened.handle(&other, no_test).unwrap();
    reopened
        .handle(
            &json!({"action":"saveTag","color":"Rose","name":"Dev"}),
            no_test,
        )
        .unwrap();
    other["editId"] = saved["profiles"][1]["editId"].clone();
    other["fields"]["name"] = json!("Atlas");
    reopened.handle(&other, no_test).unwrap();
    assert_eq!(reopened.label(id).as_deref(), Some("Atlas (read-only)"));
    let mut writable = draft();
    writable["readOnly"] = json!(false);
    reopened.handle(&writable, no_test).unwrap();
}

#[test]
fn a_new_name_is_checked_even_if_protection_keeps_the_same_label() {
    let mut store = store();
    let mut literal = draft();
    literal["fields"]["name"] = json!("Billing (read-only)");
    literal["readOnly"] = json!(false);
    let bare = store.handle(&literal, no_test).unwrap();
    literal["readOnly"] = json!(true);
    store.handle(&literal, no_test).unwrap();
    let before = store.vault.read().unwrap();
    let mut changed = draft();
    changed["editId"] = bare["profiles"][0]["editId"].clone();
    assert!(store.handle(&changed, no_test).is_err());
    assert_eq!(store.vault.read().unwrap(), before);
}

#[test]
fn tags_are_shared_and_label_conflicts_roll_back_the_whole_directory() {
    let mut store = store();
    let tag = |name: &str| json!({"action":"saveTag","color":"Rose","name":name});
    for invalid in ["", "a,b", "(x", "x)", "a\nb", "12345678901234567"] {
        assert!(store.handle(&tag(invalid), no_test).is_err());
    }
    let mut save = draft();
    let successful = checked(&mut store, &save, "analyst");
    let prod = store.handle(&tag(" prod "), no_test).unwrap()["id"].clone();
    assert!(store.handle(&tag("Prod"), no_test).is_err());
    save["testId"] = successful["testId"].clone();
    save["tagId"] = prod.clone();
    let saved = store.handle(&save, no_test).unwrap();
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    assert_eq!(
        store.label(id).as_deref(),
        Some("Billing (Prod, read-only)")
    );
    let mut other = draft();
    other["tagId"] = prod.clone();
    other["fields"]["name"] = json!("Atlas");
    store.handle(&other, no_test).unwrap();
    let rename = |name: &str| json!({"action":"saveTag","id":prod,"name":name,"color":"Mint"});
    let updated = store.handle(&rename("Test"), no_test).unwrap();
    assert_eq!(
        updated["profiles"][0]["editId"],
        saved["profiles"][0]["editId"]
    );
    assert_eq!(
        updated["profiles"][0]["destinationRevision"],
        saved["profiles"][0]["destinationRevision"]
    );
    assert_eq!(updated["profiles"][1]["tag"], updated["profiles"][0]["tag"]);
    let mut literal = draft();
    literal["fields"]["name"] = json!("Billing (Prod, read-only)");
    store.handle(&literal, no_test).unwrap();
    let plain = store.handle(&draft(), no_test).unwrap();
    let before = store.vault.read().unwrap();
    let delete = json!({"action":"deleteTag","id":prod});
    assert_eq!(
        store.handle(&delete, no_test).unwrap()["conflict"],
        "Billing (read-only)"
    );
    assert_eq!(
        store.handle(&rename("Prod"), no_test).unwrap()["conflict"],
        "Billing (Prod, read-only)"
    );
    assert_eq!(store.vault.read().unwrap(), before);
    store
        .handle(
            &json!({"action":"remove","editId":plain["profiles"][3]["editId"]}),
            no_test,
        )
        .unwrap();
    let clear = store.handle(&delete, no_test).unwrap();
    assert_eq!(clear["tags"], json!([]));
    assert!(
        clear["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.get("tag") == Some(&Value::Null))
    );
    assert_eq!(store.label(id).as_deref(), Some("Billing (read-only)"));
}

fn checked(store: &mut Profiles, draft: &Value, user: &str) -> Value {
    let mut test = draft.clone();
    test["action"] = json!("test");
    let Response::Probe(trial) = store.prepare(&test, |_| false).unwrap() else {
        panic!()
    };
    store.settle(*trial, Ok(Some(user.into())))
}

#[test]
fn only_the_user_shown_for_this_test_can_be_saved() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let installation = Uuid::new_v4();
    let mut store = Profiles::open(&dir, installation).unwrap();
    let mut save = draft();
    let mut invented = save.clone();
    invented["changeUser"] = json!("other");
    assert!(store.prepare(&invented, |_| false).is_err());
    let first = checked(&mut store, &save, "lino");
    assert_eq!(first["changeUser"], "lino");
    assert!(!store.has_connections());
    save["testId"] = first["testId"].clone();
    let latest = checked(&mut store, &save, "nova");
    assert!(store.handle(&save, no_test).is_err());
    save["testId"] = latest["testId"].clone();
    save["fields"]["name"] = json!("Orders");
    let saved = store.handle(&save, no_test).unwrap();
    assert!(!saved.to_string().contains("nova"));
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let rev = store.revision(id).unwrap();
    let mut reopened = Profiles::open(&dir, installation).unwrap();
    assert_eq!(
        reopened.current(id, rev).unwrap().change_user.as_deref(),
        Some("nova")
    );
    let next = reopened.stage(id, "analytics".into()).unwrap();
    reopened.finish_switch(&Value::Null);
    assert_eq!(
        reopened.current(id, rev).unwrap().change_user.as_deref(),
        Some("nova")
    );
    let active = reopened.stage(id, "analytics".into()).unwrap();
    assert_eq!(active["destinationRevision"], next["destinationRevision"]);
    reopened.finish_switch(&active["activation"]);
    let alternate = reopened.revision(id).unwrap();
    assert_eq!(reopened.current(id, alternate).unwrap().change_user, None);
    let back = reopened.stage(id, "ledger".into()).unwrap();
    reopened.finish_switch(&back["activation"]);
    assert_eq!(
        reopened.current(id, rev).unwrap().change_user.as_deref(),
        Some("nova")
    );
    save["editId"] = saved["profiles"][0]["editId"].clone();
    save["testId"] = Value::Null;
    save["readOnly"] = json!(false);
    save["tagId"] = store
        .handle(
            &json!({"action":"saveTag","name":"Dev","color":"Rose"}),
            no_test,
        )
        .unwrap()["id"]
        .clone();
    let saved = store.handle(&save, no_test).unwrap();
    assert_eq!(
        store.current(id, rev).unwrap().change_user.as_deref(),
        Some("nova")
    );
    save["editId"] = saved["profiles"][0]["editId"].clone();
    let again = checked(&mut store, &save, "analyst");
    assert!(again.get("changeUser").is_none());
    save["testId"] = again["testId"].clone();
    store.handle(&save, no_test).unwrap();
    assert_eq!(store.current(id, rev).unwrap().change_user, None);
}

#[test]
fn changing_the_destination_commands_or_password_loses_the_test_and_the_saved_user() {
    for (field, value) in [
        ("host", json!("other.example.com")),
        ("port", json!(6543)),
        ("serverName", json!("other.example.com")),
        ("database", json!("orders")),
        ("user", json!("other")),
        ("tls", json!("disable")),
        ("ca", json!({"name":"file","pem":"example"})),
        ("password", json!(Uuid::new_v4())),
        ("commands", Value::Null),
        ("forget", Value::Null),
    ] {
        let mut store = store();
        let mut save = draft();
        save["testId"] = checked(&mut store, &save, "lino")["testId"].clone();
        let saved = store.handle(&save, no_test).unwrap();
        let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
        assert_eq!(
            store.directory.profiles[&id]
                .connection
                .change_user
                .as_deref(),
            Some("lino")
        );
        save["editId"] = saved["profiles"][0]["editId"].clone();
        if field == "forget" {
            store
                .handle(&json!({"action":"forget","editId":save["editId"]}), no_test)
                .unwrap();
        } else {
            save["testId"] = checked(&mut store, &save, "nova")["testId"].clone();
            let mut setup = None;
            match field {
                "commands" => {
                    setup = Some(Setup {
                        steps: vec![Step {
                            line: "sample".into(),
                            keep: false,
                        }],
                    })
                }
                "ca" | "password" => save[field] = value,
                _ => save["fields"][field] = value,
            }
            assert!(
                store
                    .prepare_editor(&save, setup.clone(), |_| false)
                    .is_err(),
                "{field}"
            );
            save["testId"] = Value::Null;
            store
                .prepare_editor(&save, setup, |_| false)
                .unwrap()
                .finish(|_| panic!());
        }
        assert_eq!(
            store.directory.profiles[&id].connection.change_user, None,
            "{field}"
        );
    }
}

#[test]
fn never_suggest_a_partial_or_invisible_change_user() {
    let mut store = store();
    let save = draft();
    for name in ["", " ", " lino", "lino ", &"ü".repeat(32)] {
        assert_eq!(checked(&mut store, &save, name), json!({"connected":true}));
    }
    for c in [
        '\0',
        '\r',
        '\n',
        '\t',
        '\u{7f}',
        '\u{85}',
        '\u{a0}',
        '\u{ad}',
        '\u{34f}',
        '\u{61c}',
        '\u{115f}',
        '\u{1160}',
        '\u{200b}',
        '\u{202e}',
        '\u{2067}',
        '\u{2800}',
        '\u{3164}',
        '\u{fe0f}',
        '\u{feff}',
        '\u{ffa0}',
        '\u{fff9}',
        '\u{fffc}',
        '\u{13430}',
        '\u{13442}',
        '\u{16fe4}',
        '\u{1d159}',
        '\u{e0001}',
    ] {
        assert_eq!(
            checked(&mut store, &save, &format!("li{c}no")),
            json!({"connected":true}),
            "{c:?}"
        );
    }
    for name in ["Été  <&>", &"a".repeat(63)] {
        assert_eq!(checked(&mut store, &save, name)["changeUser"], name);
    }
}

#[test]
fn capitalize_before_uniqueness_and_keep_color_out_of_the_destination() {
    let mut store = store();
    let mut request = draft();
    request["fields"]["name"] = json!("équipe EU");
    let first = store.handle(&request, no_test).unwrap();
    let prior = &first["profiles"][0];
    assert_eq!(prior["name"], "Équipe EU");
    assert_eq!(prior["database"], "ledger");
    assert!(prior["settings"].get("color").is_none());
    request["fields"]["name"] = json!("Équipe EU");
    assert!(store.prepare(&request, |_| false).is_err());
    request["editId"] = prior["editId"].clone();
    request["tagId"] = json!(Uuid::new_v4());
    assert!(store.prepare(&request, |_| false).is_err());
    request["tagId"] = store
        .handle(
            &json!({"action":"saveTag","name":"Test","color":"Honey"}),
            no_test,
        )
        .unwrap()["id"]
        .clone();
    let next = store.handle(&request, no_test).unwrap();
    let next = &next["profiles"][0];
    assert_eq!(prior["destinationRevision"], next["destinationRevision"]);
    assert_eq!(next["tag"]["color"], "Honey");
    let mut settings = next["settings"].clone();
    settings["schemaAccess"] = json!(true);
    let updated = store
        .handle(
            &json!({"action":"settings","editId":next["editId"],"settings":settings}),
            no_test,
        )
        .unwrap();
    assert_eq!(updated["profiles"][0]["tag"]["color"], "Honey");
    assert_eq!(
        updated["profiles"][0]["destinationRevision"],
        prior["destinationRevision"]
    );
}

#[test]
fn certificate_identity_is_bound_to_the_password_and_revision() {
    let mut store = store();
    let mut request = draft();
    request["fields"]["host"] = json!("127.0.0.1");
    let first = store.handle(&request, no_test).unwrap();
    let prior = &first["profiles"][0];
    request["editId"] = prior["editId"].clone();
    request["fields"]["serverName"] = json!("db.example.com");
    request["password"] = Value::Null;
    assert!(store.prepare(&request, |_| false).is_err());
    request["password"] = json!(Uuid::new_v4());
    let next = store.handle(&request, no_test).unwrap();
    assert_ne!(
        prior["destinationRevision"],
        next["profiles"][0]["destinationRevision"]
    );
    assert_eq!(next["profiles"][0]["serverName"], "db.example.com");
    request["editId"] = next["profiles"][0]["editId"].clone();
    request["fields"]["serverName"] = json!("server,other");
    assert_eq!(
        store.handle(&request, no_test).unwrap(),
        json!({"invalid":"serverName"})
    );
}

#[test]
fn only_native_edits_can_change_setup_and_each_change_rotates_the_revision() {
    let mut store = store();
    let mut request = draft();
    let saved = store.handle(&request, no_test).unwrap();
    let mut prior = saved["profiles"][0].clone();
    let record = |store: &Profiles| {
        let data: Value = serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
        data["profiles"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone()
    };
    assert!(
        record(&store)["connection"]["fields"]
            .get("serverName")
            .is_none()
    );
    let mut setup = Setup {
        steps: vec![Step {
            line: "  sample  ".into(),
            keep: false,
        }],
    };
    request["editId"] = prior["editId"].clone();
    request["setup"] = json!(setup);
    assert!(store.prepare(&request, |_| false).is_err());
    request.as_object_mut().unwrap().remove("setup");
    let parsed = |value: &Value| match Command::deserialize(value).unwrap() {
        Command::Save(d) => d,
        _ => unreachable!(),
    };
    for edit in 0..6 {
        match edit {
            0 => (),
            1 => request["fields"]["name"] = json!("Invoices"),
            2 => setup.steps[0].line.pop().map(drop).unwrap(),
            3 => setup.steps[0].keep = true,
            4 => setup.steps.push(Step {
                line: "other".into(),
                keep: false,
            }),
            _ => setup.steps.reverse(),
        }
        let next = store
            .apply(parsed(&request), false, Some(Some(setup.clone())), |_| {
                false
            })
            .unwrap()
            .finish(no_test);
        assert!(!next.to_string().contains("sample"));
        assert!(!store.targets().to_string().contains("sample"));
        let row = &next["profiles"][0];
        assert_eq!(
            prior["destinationRevision"] == row["destinationRevision"],
            edit == 1
        );
        prior = row.clone();
        request["editId"] = row["editId"].clone();
        assert!(store.prepare(&request, |_| false).is_err());
        let dir: Directory = serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
        assert!(dir.profiles.values().next().unwrap().setup.as_ref() == Some(&setup));
        assert!(record(&store).get("connection").is_none());
    }
    for line in ["", " ", "a\0b", "a\nb", "a\rb", "a\u{2028}b"] {
        setup.steps[0].line = line.into();
        assert!(
            store
                .apply(parsed(&request), false, Some(Some(setup.clone())), |_| {
                    false
                })
                .is_err()
        );
    }
    let cleared = store
        .apply(parsed(&request), false, Some(None), |_| false)
        .unwrap()
        .finish(no_test);
    assert_ne!(
        prior["destinationRevision"],
        cleared["profiles"][0]["destinationRevision"]
    );
}

#[test]
fn import_hides_password_and_ignored_values_and_does_not_save() {
    let mut store = store();
    let secret = Uuid::new_v4().to_string();
    let result = store
        .use_url(format!(
            "postgres://%20a%40b%09:{secret}@db.example.com/%09ledger%20eu%20?options={secret}&sslcert={secret}&sslmode={secret}"
        ))
        .unwrap();
    assert_eq!(result["user"], "a@b");
    assert_eq!(result["database"], "ledger eu");
    assert_eq!(result["ignored"], json!(["options", "sslcert", "sslmode"]));
    assert_eq!(result["tls"], "verify-full");
    assert!(!result.to_string().contains(&secret));
    let mut request = draft();
    request["token"] = result["token"].clone();
    request["password"] = Value::Null;
    request["action"] = json!("test");
    assert!(store.handle(&request, no_test).is_err());
    request["fields"]["user"] = result["user"].clone();
    request["fields"]["host"] = json!("other.example.com");
    assert!(store.handle(&request, no_test).is_err());
    request["fields"]["host"] = result["host"].clone();
    let reply = store
        .handle(&request, |conn| {
            assert!(conn.password == secret);
            Ok(())
        })
        .unwrap();
    assert_eq!(reply, json!({"connected":true}));
    assert_eq!(
        store.handle(&request, |_| Err(Cause::NoTls)).unwrap(),
        json!({"connected":false,"cause":"noTls","local":false})
    );
    request["fields"]["tls"] = json!("disable");
    store
        .handle(&request, |conn| {
            assert!(conn.password == secret);
            Ok(())
        })
        .unwrap();
    request["fields"]["port"] = json!(15432);
    assert!(store.handle(&request, no_test).is_err());
    request["fields"]["port"] = json!(5432);
    request["fields"]["role"] = json!("reader");
    assert!(store.handle(&request, no_test).is_err());
    request["fields"].as_object_mut().unwrap().remove("role");
    store
        .handle(
            &json!({"action":"discard","token":result["token"]}),
            no_test,
        )
        .unwrap();
    assert!(store.handle(&request, no_test).is_err());
    assert!(store.vault.read().unwrap().is_none());
}

#[test]
fn a_pasted_url_sets_the_closest_mode_that_is_never_weaker() {
    let mut store = store();
    let both = json!(["sslrootcert", "sslmode"]);
    for (options, tls, ignored) in [
        ("", "verify-full", json!([])),
        ("sslmode=disable", "disable", json!([])),
        ("sslmode=allow", "require", json!(["sslmode"])),
        ("sslmode=prefer", "require", json!(["sslmode"])),
        ("sslmode=require", "require", json!([])),
        ("sslmode=verify-ca", "verify-full", json!(["sslmode"])),
        ("sslmode=verify-full", "verify-full", json!([])),
        ("ssl=true", "require", json!([])),
        ("ssl=1", "require", json!([])),
        ("ssl=false", "disable", json!([])),
        ("ssl=0", "disable", json!([])),
        // Nobody can judge these, so they never weaken the check.
        ("sslmode=foo", "verify-full", json!(["sslmode"])),
        ("sslmode=", "verify-full", json!(["sslmode"])),
        ("ssl=foo", "verify-full", json!(["ssl"])),
        // The strictest of two options wins, in any order.
        ("ssl=true&sslmode=verify-full", "verify-full", json!([])),
        ("sslmode=verify-full&ssl=true", "verify-full", json!([])),
        ("ssl=0&sslmode=disable", "disable", json!([])),
        // A CA file asks for a check, except without TLS.
        ("sslrootcert=ca", "verify-full", json!(["sslrootcert"])),
        ("sslrootcert=ca&sslmode=prefer", "verify-full", both),
        (
            "sslmode=disable&sslrootcert=ca",
            "disable",
            json!(["sslrootcert"]),
        ),
        (
            "sslmode=require&channel_binding=require",
            "require",
            json!(["channel_binding"]),
        ),
    ] {
        let url = format!("postgres://analyst@db.example.com/ledger?{options}");
        let view = store.use_url(url).unwrap();
        assert_eq!(view["tls"], tls, "{options}");
        assert_eq!(view["ignored"], ignored, "{options}");
    }
}

#[test]
fn a_local_server_without_tls_keeps_the_password_of_the_url_for_the_retry() {
    let mut store = store();
    let secret = Uuid::new_v4().to_string();
    let view = store
        .use_url(format!("postgres://analyst:{secret}@localhost/ledger"))
        .unwrap();
    let mut request = draft();
    request["action"] = json!("test");
    request["password"] = Value::Null;
    request["token"] = view["token"].clone();
    request["fields"]["host"] = view["host"].clone();
    request["fields"]["tls"] = view["tls"].clone();
    let refused = store.handle(&request, |conn| {
        assert!(conn.fields.tls == Tls::VerifyFull);
        Err(Cause::NoTls)
    });
    assert_eq!(
        refused.unwrap(),
        json!({"connected":false,"cause":"noTls","local":true})
    );
    request["fields"]["tls"] = json!("disable");
    let reply = store.handle(&request, |conn| {
        assert!(conn.password == secret && conn.fields.tls == Tls::Disable);
        Ok(())
    });
    assert_eq!(reply.unwrap(), json!({"connected":true}));
}

#[test]
fn a_saved_connection_keeps_its_mode_and_revision_across_a_restart_and_a_rename() {
    for tls in ["verify-full", "require", "disable"] {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let installation = Uuid::new_v4();
        let mut store = Profiles::open(&dir, installation).unwrap();
        let mut save = draft();
        save["fields"]["tls"] = json!(tls);
        let first = store.handle(&save, no_test).unwrap()["profiles"][0].clone();
        assert_eq!(first["tls"], tls);
        let stored = store.vault.read().unwrap();
        let mut reopened = Profiles::open(&dir, installation).unwrap();
        assert!(reopened.vault.read().unwrap() == stored);
        assert_reopened(reopened.directory.summaries().unwrap().remove(0), &first);
        save["editId"] = first["editId"].clone();
        save["password"] = Value::Null;
        save["fields"]["name"] = json!("Orders");
        let renamed = reopened.handle(&save, no_test).unwrap()["profiles"][0].clone();
        assert_eq!(renamed["tls"], tls);
        assert_eq!(renamed["destinationRevision"], first["destinationRevision"]);
    }
}

#[test]
fn tls_changes_keep_the_destination_and_saved_password_checks_separate() {
    let mut store = store();
    let mut request = draft();
    request["fields"]["host"] = json!("localhost");
    let saved = store.handle(&request, no_test).unwrap();
    let first = &saved["profiles"][0];
    request["editId"] = first["editId"].clone();
    request["password"] = Value::Null;
    request["action"] = json!("test");
    assert_eq!(
        store.handle(&request, |_| Err(Cause::NoTls)).unwrap(),
        json!({"connected":false,"cause":"noTls","local":true})
    );
    request["fields"]["tls"] = json!("disable");
    assert!(store.handle(&request, no_test).is_err());
    request["action"] = json!("save");
    request["password"] = json!(Uuid::new_v4());
    request["ca"] = json!({"name":"example.pem","pem":"sample"});
    let next = store.handle(&request, no_test).unwrap();
    assert_eq!(next["profiles"][0]["caName"], "example.pem");
    assert_ne!(
        first["destinationRevision"],
        next["profiles"][0]["destinationRevision"]
    );
}

#[test]
fn a_saved_read_role_is_dropped_on_open() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let id = Uuid::new_v4();
    let mut store = Profiles::open(&dir, id).unwrap();
    store.handle(&draft(), no_test).unwrap();
    let mut legacy: Value = serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
    for profile in legacy["profiles"].as_object_mut().unwrap().values_mut() {
        profile["connection"]["fields"]["role"] = json!("reader");
    }
    store
        .vault
        .write(&serde_json::to_vec(&legacy).unwrap())
        .unwrap();
    let reopened = Profiles::open(&dir, id).unwrap();
    assert_eq!(
        reopened.directory.summaries().unwrap()[0]["name"],
        "Billing"
    );
    assert!(!json!(reopened.directory).to_string().contains("reader"));
}

#[test]
fn future_settings_survive_an_edit_without_reaching_the_view() {
    let mut store = store();
    store.handle(&draft(), no_test).unwrap();
    let mut record = json!(store.directory);
    record["preferences"][0]["settings"]["extraSetting"] = json!(true);
    store.directory = serde_json::from_value(record).unwrap();
    let summary = store.directory.summaries().unwrap();
    let mut action = json!({"action":"settings","editId":summary[0]["editId"],"settings":summary[0]["settings"]});
    assert!(action["settings"].get("extraSetting").is_none());
    action["settings"]["extraSetting"] = json!(false);
    assert!(store.prepare(&action, |_| false).is_err());
    action["settings"]
        .as_object_mut()
        .unwrap()
        .remove("extraSetting");
    store.prepare(&action, |_| false).unwrap();
    assert_eq!(
        json!(store.directory)["preferences"][0]["settings"]["extraSetting"],
        true
    );
}

#[test]
fn import_and_editor_start_at_five_minutes_but_old_settings_keep_never() {
    let mut store = store();
    let mut request = draft();
    let imported = store
        .use_url(format!(
            "postgres://analyst:{}@db.example.com/ledger",
            Uuid::new_v4()
        ))
        .unwrap();
    request["token"] = imported["token"].clone();
    request["password"] = Value::Null;
    let first = store
        .prepare_editor(&request, None, |_| false)
        .unwrap()
        .finish(no_test);
    assert_eq!(first["profiles"][0]["settings"]["autoStopMinutes"], 5);
    let mut old = json!(store.directory);
    for field in [Some(0), None] {
        let preference = &mut old["preferences"][0];
        if let Some(minutes) = field {
            preference["settings"]["autoStopMinutes"] = json!(minutes);
        } else {
            preference["settings"]
                .as_object_mut()
                .unwrap()
                .remove("autoStopMinutes");
        }
        let loaded: Directory = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(
            loaded.summaries().unwrap()[0]["settings"]["autoStopMinutes"],
            0
        );
    }
}

#[test]
fn only_the_first_profile_keeps_its_step_across_restarts() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let installation = Uuid::new_v4();
    let reopen = || Profiles::open(&dir, installation).unwrap();
    let mut store = reopen();
    let mut request = draft();
    let first = store.handle(&request, no_test).unwrap();
    assert_eq!(first["profiles"][0]["settings"]["setupStep"], 1);
    store = reopen();
    assert_reopened(
        store.directory.summaries().unwrap().remove(0),
        &first["profiles"][0],
    );
    request["fields"]["name"] = json!("Second");
    let other = store.handle(&request, no_test).unwrap();
    assert!(other["profiles"][1]["settings"].get("setupStep").is_none());
    let mut profile = other["profiles"][0].clone();
    for (step, minutes, access) in [
        (1, 15, false),
        (2, 15, false),
        (2, 15, true),
        (3, 15, true),
        (2, 15, true),
        (3, 0, true),
        (0, 0, true),
    ] {
        let mut settings = profile["settings"].clone();
        settings["schemaAccess"] = json!(access);
        if step == 0 {
            settings.as_object_mut().unwrap().remove("setupStep");
        } else {
            settings["setupStep"] = json!(step);
        }
        settings["autoStopMinutes"] = json!(minutes);
        let save = json!({"action":"settings","editId":profile["editId"],"settings":settings});
        let path = store.vault.0.clone();
        store.vault.0 = path.join("missing");
        assert!(store.handle(&save, no_test).is_err());
        assert_eq!(store.directory.summaries().unwrap()[0], profile);
        store.vault.0 = path;
        store.handle(&save, no_test).unwrap();
        store = reopen();
        profile = store.directory.summaries().unwrap().remove(0);
        assert_eq!(profile["settings"], settings);
        if step != 1 {
            settings["setupStep"] = json!(1);
            let reset = json!({"action":"settings","editId":profile["editId"],"settings":settings});
            assert!(store.handle(&reset, no_test).is_err());
        }
    }
}

#[test]
fn settings_follow_renames_but_never_a_new_destination() {
    let mut store = store();
    let mut request = draft();
    let first = store.handle(&request, no_test).unwrap();
    let mut preference = first["profiles"][0]["settings"].clone();
    assert_eq!(preference["schemaAccess"], false);
    preference["schemaAccess"] = json!(true);
    preference["recentlyResolved"] = json!(50);
    assert_eq!(preference["autoStopMinutes"], 5);
    preference["autoStopMinutes"] = json!(15);
    let change =
        json!({"action":"settings","editId":first["profiles"][0]["editId"],"settings":preference});
    let mut invalid = change.clone();
    invalid["settings"]["autoStopMinutes"] = json!(7);
    assert!(store.handle(&invalid, no_test).is_err());
    let saved = store.handle(&change, no_test).unwrap();
    // Enabling access outside setup also resolves the pending choice.
    preference["setupStep"] = json!(2);
    assert_eq!(saved["profiles"][0]["settings"], preference);
    let id = serde_json::from_value(saved["profiles"][0]["profileId"].clone()).unwrap();
    assert_eq!(store.auto_stop_ms(id), Some(900_000));
    assert!(store.handle(&change, no_test).is_err());
    request["editId"] = saved["profiles"][0]["editId"].clone();
    request["fields"]["name"] = json!("Invoices");
    let renamed = store.handle(&request, no_test).unwrap();
    assert_eq!(renamed["profiles"][0]["settings"], preference);
    let other = store.handle(&draft(), no_test).unwrap();
    assert_eq!(other["profiles"][1]["settings"]["schemaAccess"], false);
    assert_eq!(other["profiles"][1]["settings"]["autoStopMinutes"], 5);
    request["editId"] = renamed["profiles"][0]["editId"].clone();
    request["fields"]["database"] = json!("books");
    let replaced = store.handle(&request, no_test).unwrap();
    let mut defaults = first["profiles"][0]["settings"].clone();
    defaults.as_object_mut().unwrap().remove("setupStep");
    assert_eq!(replaced["profiles"][0]["settings"], defaults);
}

#[test]
fn rename_replacement_and_stale_edits() {
    let mut store = store();
    let mut request = draft();
    let saved = store.handle(&request, no_test).unwrap();
    assert!(
        !saved
            .to_string()
            .contains(request["password"].as_str().unwrap())
    );
    let first = &saved["profiles"][0];
    request["editId"] = first["editId"].clone();
    request["password"] = Value::Null;
    request["fields"]["name"] = json!("Accounts");
    request["readOnly"] = json!(false);
    let renamed = store.handle(&request, no_test).unwrap();
    let current = &renamed["profiles"][0];
    assert_eq!(first["profileId"], current["profileId"]);
    assert_eq!(first["destinationRevision"], current["destinationRevision"]);
    assert_eq!(current["readOnly"], false);
    assert_eq!(store.targets()[0]["readOnly"], false);
    assert!(store.handle(&request, no_test).is_err());
    assert!(
        store
            .handle(
                &json!({"action":"remove","editId":first["editId"]}),
                no_test
            )
            .is_err()
    );
    let replacement = store.handle(&draft(), no_test).unwrap();
    assert_ne!(replacement["profileId"], first["profileId"]);
    request["editId"] = current["editId"].clone();
    request["fields"]["host"] = json!("other.example.com");
    assert!(store.handle(&request, no_test).is_err());
    request["password"] = json!(Uuid::new_v4());
    let changed = store.handle(&request, no_test).unwrap();
    let edited = &changed["profiles"][0];
    assert_ne!(
        edited["destinationRevision"],
        current["destinationRevision"]
    );
    let reopened: Directory =
        serde_json::from_slice(&store.vault.read().unwrap().unwrap()).unwrap();
    assert_reopened(reopened.summaries().unwrap().remove(0), edited);
    let forgotten = store
        .handle(
            &json!({"action":"forget","editId":edited["editId"]}),
            no_test,
        )
        .unwrap();
    assert_eq!(forgotten["profiles"][0]["hasPassword"], false);
    assert!(
        !String::from_utf8(store.vault.read().unwrap().unwrap())
            .unwrap()
            .contains(request["password"].as_str().unwrap())
    );
    store
        .handle(
            &json!({"action":"remove","editId":forgotten["profiles"][0]["editId"]}),
            no_test,
        )
        .unwrap();
    assert_eq!(store.directory.profiles.len(), 1);
}

#[test]
fn rejected_drafts_identify_only_the_field_and_never_probe_or_save() {
    let mut store = store();
    let setup = Setup {
        steps: vec![Step {
            line: "true".into(),
            keep: false,
        }],
    };
    for (field, value) in [
        ("name", json!("A\tB")),
        ("host", json!("db.example.com:5432")),
        ("database", json!("d".repeat(1025))),
        ("user", json!("a\tb")),
        ("serverName", json!("*.example.com")),
        ("ca", json!({"name":"example.pem","pem":""})),
        ("ca", json!({"name":"example.der","pem":"a\0b"})),
        ("password", json!("a".repeat(16385))),
    ] {
        let mut request = draft();
        if matches!(field, "password" | "ca") {
            request[field] = value;
        } else {
            request["fields"][field] = value;
        }
        for action in ["test", "save"] {
            request["action"] = json!(action);
            let expected = json!({"invalid":field});
            assert_eq!(store.handle(&request, no_test).unwrap(), expected);
            let native = store
                .prepare_editor(&request, Some(setup.clone()), |_| false)
                .unwrap();
            assert_eq!(native.finish(no_test), expected);
        }
    }
    let mut request = draft();
    request["fields"]["name"] = json!(format!("ß{}", "a".repeat(199)));
    assert_eq!(
        store.handle(&request, no_test).unwrap(),
        json!({"invalid":"name"})
    );
    assert!(store.vault.read().unwrap().is_none());
}

#[test]
fn retry_after_failed_write_and_reject_bad_endpoints() {
    let mut store = store();
    let mut request = draft();
    for host in ["", "/tmp", "a,b", "host:80", "host\0x", "db.example.com/x"] {
        request["fields"]["host"] = json!(host);
        assert_eq!(
            store.handle(&request, no_test).unwrap(),
            json!({"invalid":"host"})
        );
    }
    for raw in [
        "https://user@host/db",
        "postgres://user@host",
        "postgres://host/db",
        "postgres://user@-host/db",
        "postgres://user@host/%FF",
        "postgres://user@host/db%00",
        "postgres://user@host/db?sslmode=disable&sslmode=verify-full",
    ] {
        let body = json!({"action":"useUrl","url":raw});
        assert_eq!(
            store.handle(&body, no_test).unwrap(),
            json!({"invalid":"url"})
        );
    }
    let imported = store.use_url("postgres://user@my_db/db".into()).unwrap();
    assert_eq!(imported["host"], "my_db");
    request["fields"]["host"] = json!("::1");
    request["password"] = json!(&Uuid::new_v4().to_string()[..4]);
    assert_eq!(
        store.handle(&request, no_test).unwrap(),
        json!({"weak":true})
    );
    request["confirmed"] = json!(true);
    let path = store.vault.0.clone();
    store.vault.0 = path.join("missing");
    assert!(store.handle(&request, no_test).is_err());
    assert!(store.directory.profiles.is_empty());
    store.vault.0 = path;
    assert!(store.handle(&request, no_test).is_ok());
}

#[test]
fn native_connection_colors_match_the_window() {
    let css = include_str!("../../../src/appearance.css");
    for rule in css.split("[data-color=\"").skip(1) {
        let (name, value) = rule.split_once("\"]").unwrap();
        let color: Color = serde_json::from_value(json!(name)).unwrap();
        assert!(
            value
                .split('}')
                .next()
                .unwrap()
                .contains(&format!("#{:06x}", color.rgb()))
        );
    }
}

#[test]
fn legacy_preferences_without_protection_stay_locked() {
    let pref: Preference = serde_json::from_value(json!({"id":Uuid::new_v4()})).unwrap();
    assert!(pref.read_only);
    assert_eq!(pref.settings.auto_stop_minutes, 0);
}
