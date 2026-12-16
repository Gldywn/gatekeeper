use super::*;
use std::os::unix::fs::DirBuilderExt;

impl Profiles {
    fn handle(
        &mut self,
        body: &Value,
        test: impl FnOnce(Connection) -> Result<String, ()>,
    ) -> Result<Value, ()> {
        self.prepare(body).map(|response| response.finish(test))
    }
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

fn draft() -> Value {
    json!({"action":"save","fields":{"name":"Billing","host":"db.example.com","port":5432,
        "database":"ledger","user":"analyst","role":"","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false})
}

fn no_test(_: Connection) -> Result<String, ()> {
    panic!("unexpected connection")
}

#[test]
fn import_hides_password_and_ignored_values_and_does_not_save() {
    let mut store = store();
    let secret = Uuid::new_v4().to_string();
    let result = store
        .use_url(format!(
            "postgres://a%40b:{secret}@db.example.com/ledger%20eu?options={secret}&sslcert={secret}"
        ))
        .unwrap();
    assert_eq!(result["user"], "a@b");
    assert_eq!(result["database"], "ledger eu");
    assert_eq!(result["ignored"], json!(["options", "sslcert"]));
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
            Ok("analyst".into())
        })
        .unwrap();
    assert_eq!(reply, json!({"connected":true,"role":null}));
    request["fields"]["role"] = json!("reader");
    assert_eq!(
        store.handle(&request, |_| Ok("analyst".into())).unwrap()["connected"],
        false
    );
    assert_eq!(
        store.handle(&request, |_| Ok("reader".into())).unwrap()["role"],
        "reader"
    );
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
    assert!(store.prepare(&action).is_err());
    action["settings"]
        .as_object_mut()
        .unwrap()
        .remove("extraSetting");
    store.prepare(&action).unwrap();
    assert_eq!(
        json!(store.directory)["preferences"][0]["settings"]["extraSetting"],
        true
    );
}

#[test]
fn settings_follow_renames_but_never_a_new_destination() {
    let mut store = store();
    let mut request = draft();
    let first = store.handle(&request, no_test).unwrap();
    let mut preference = first["profiles"][0]["settings"].clone();
    assert_eq!(preference["schemaAccess"], false);
    preference["schemaAccess"] = json!(true);
    preference["piiFlagging"] = json!(false);
    let change =
        json!({"action":"settings","editId":first["profiles"][0]["editId"],"settings":preference});
    let saved = store.handle(&change, no_test).unwrap();
    assert!(store.handle(&change, no_test).is_err());
    request["editId"] = saved["profiles"][0]["editId"].clone();
    request["fields"]["name"] = json!("Invoices");
    let renamed = store.handle(&request, no_test).unwrap();
    assert_eq!(renamed["profiles"][0]["settings"], preference);
    let other = store.handle(&draft(), no_test).unwrap();
    assert_eq!(other["profiles"][1]["settings"]["schemaAccess"], false);
    request["editId"] = renamed["profiles"][0]["editId"].clone();
    request["fields"]["database"] = json!("books");
    let replaced = store.handle(&request, no_test).unwrap();
    assert_eq!(
        replaced["profiles"][0]["settings"],
        first["profiles"][0]["settings"]
    );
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
    assert_eq!(reopened.summaries().unwrap()[0], *edited);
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
fn retry_after_failed_write_and_reject_bad_endpoints() {
    let mut store = store();
    let mut request = draft();
    for host in ["", "/tmp", "a,b", "host:80", "host\0x", "db.example.com/x"] {
        request["fields"]["host"] = json!(host);
        assert!(store.handle(&request, no_test).is_err());
    }
    for raw in [
        "https://user@host/db",
        "postgres://user@host/%FF",
        "postgres://user@host/db%00",
        "postgres://user@host/db?sslmode=disable&sslmode=verify-full",
    ] {
        assert!(store.use_url(raw.to_owned()).is_err());
    }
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
