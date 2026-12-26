use super::*;
use crate::profiles::{Profiles, Response};
use std::os::unix::fs::DirBuilderExt;

const PEM: &str = "the certificate the server presented";

fn store() -> (Profiles, std::path::PathBuf, Uuid) {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let id = Uuid::new_v4();
    (Profiles::open(&dir, id).unwrap(), dir, id)
}

fn draft(action: &str) -> Value {
    json!({"action":action,"fields":{"name":"Books","host":"db.example.org","port":5432,
        "database":"books","user":"analyst","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":false,"confirmed":false})
}

fn signer(name: &str) -> Signer {
    Signer {
        name: name.into(),
        organization: Some("Example Cloud".into()),
        from: 0,
        until: 1,
        digest: "2E 4B".into(),
        self_signed: false,
    }
}

fn trial(store: &mut Profiles, body: &Value) -> Result<Trial, ()> {
    match store.prepare(body, |_| false)? {
        Response::Probe(trial) => Ok(*trial),
        Response::Done(value) => panic!("{value}"),
    }
}

fn presented() -> Refusal {
    Refusal {
        cause: Cause::Untrusted,
        certificate: Some(Box::new(Presented::Offered {
            signer: signer("Example Cloud Root CA"),
            pem: PEM.into(),
        })),
    }
}

/// A test the server's certificate refused, up to the button the person sees.
fn offered(store: &mut Profiles, body: &Value) -> Value {
    let test = trial(store, body).unwrap();
    let reply = store.settle(test, Err(presented()));
    assert_eq!(reply["cause"], "untrusted");
    assert!(!reply.to_string().contains(PEM));
    let mut click = body.clone();
    click["action"] = json!("trust");
    click["offer"] = reply["certificate"]["offer"].clone();
    assert!(click["offer"].is_string());
    click
}

fn proven(store: &mut Profiles, click: &Value) -> Value {
    let proof = trial(store, click).unwrap();
    assert_eq!(proof.check, Check::Proof);
    assert_eq!(proof.connection.ca.as_ref().unwrap().pem, PEM);
    let reply = store.settle(proof, Ok(None));
    assert_eq!(reply["connected"], true);
    assert_eq!(reply["trusted"]["signer"]["name"], "Example Cloud Root CA");
    assert!(!reply.to_string().contains(PEM));
    reply["trusted"]["id"].clone()
}

fn done(store: &mut Profiles, body: &Value) -> Result<Value, ()> {
    match store.prepare(body, |_| false)? {
        Response::Done(value) => Ok(value),
        Response::Probe(_) => panic!("unexpected test"),
    }
}

const SERVERS: [&str; 3] = [
    "instance.example.com",
    "writer.example.com",
    "reader.example.com",
];

fn tunnel() -> Value {
    let mut body = draft("test");
    body["fields"]["host"] = json!("localhost");
    body
}

fn name_offer(store: &mut Profiles, body: &Value, both: bool) -> Value {
    let test = trial(store, body).unwrap();
    assert_eq!(test.check, Check::Names);
    let names = SERVERS.map(String::from).to_vec();
    let refusal = Refusal {
        cause: Cause::Verification,
        certificate: Some(Box::new(Presented::Names {
            choices: names.clone(),
            names,
            signer: signer("Example Cloud Root CA"),
            pem: both.then(|| PEM.into()),
        })),
    };
    let reply = store.settle(test, Err(refusal));
    assert!(!reply.to_string().contains(PEM));
    reply["certificate"].clone()
}

fn pick(body: &Value, offer: &Value, index: usize) -> Value {
    let mut click = body.clone();
    click["action"] = json!("trust");
    click["offer"] = offer["names"][index]["offer"].clone();
    click["proposed"] = offer["names"][index]["name"].clone();
    click
}

#[test]
fn the_chosen_name_and_its_button_must_agree_and_expire_together() {
    let (mut store, ..) = store();
    let test = tunnel();
    for (field, value) in [
        ("proposed", json!(SERVERS[1])),
        ("proposed", Value::Null),
        ("password", json!(Uuid::new_v4())),
    ] {
        let offer = name_offer(&mut store, &test, false);
        let mut click = pick(&test, &offer, 2);
        click[field] = value;
        assert!(trial(&mut store, &click).is_err());
        assert!(trial(&mut store, &pick(&test, &offer, 1)).is_err());
    }
    let offer = name_offer(&mut store, &test, false);
    let click = pick(&test, &offer, 2);
    let proof = trial(&mut store, &click).unwrap();
    assert_eq!(proof.connection.fields.server_name, SERVERS[2]);
    assert!(proof.connection.ca.is_none());
    assert!(trial(&mut store, &click).is_err());
    assert!(trial(&mut store, &pick(&test, &offer, 1)).is_err());
    let _next = trial(&mut store, &test).unwrap();
    assert_eq!(store.settle(proof, Ok(None))["connected"], false);
}

#[test]
fn a_proposed_name_does_not_change_the_draft_or_the_file_until_proven() {
    for both in [false, true] {
        let (mut store, dir, id) = store();
        let mut test = tunnel();
        if !both {
            test["ca"] = json!({"name":"example.pem","pem":"file"});
        }
        let offer = name_offer(&mut store, &test, both);
        assert_eq!(offer["trustSigner"], both);
        let proof = trial(&mut store, &pick(&test, &offer, 1)).unwrap();
        assert_eq!(proof.check, Check::Proof);
        assert_eq!(proof.connection.fields.host, "localhost");
        assert_eq!(proof.connection.fields.server_name, SERVERS[1]);
        assert_eq!(
            proof.connection.ca.as_ref().unwrap().pem,
            if both { PEM } else { "file" }
        );
        let reply = store.settle(proof, Ok(None));
        assert_eq!(reply["serverName"], SERVERS[1]);
        assert_eq!(reply["trusted"].is_object(), both);
        assert!(!Profiles::open(&dir, id).unwrap().has_connections());
        let mut save = test;
        save["action"] = json!("save");
        if both {
            save["trusted"] = reply["trusted"]["id"].clone();
            assert!(done(&mut store, &save).is_err());
        }
        save["fields"]["serverName"] = reply["serverName"].clone();
        let saved = done(&mut store, &save).unwrap();
        let profile = &saved["profiles"][0];
        assert_eq!(profile["serverName"], SERVERS[1]);
        assert_eq!(profile["trusted"].is_object(), both);
        if !both {
            assert_eq!(profile["caName"], "example.pem");
            let mut edit = tunnel();
            edit["editId"] = profile["editId"].clone();
            let offer = name_offer(&mut store, &edit, false);
            let proof = trial(&mut store, &pick(&edit, &offer, 1)).unwrap();
            assert_eq!(proof.connection.ca.as_ref().unwrap().pem, "file");
            edit["fields"]["serverName"] = store.settle(proof, Ok(None))["serverName"].clone();
            edit["action"] = json!("save");
            let saved = done(&mut store, &edit).unwrap();
            assert_eq!(saved["profiles"][0]["caName"], "example.pem");
        }
    }
}

#[test]
fn proving_a_name_under_default_roots_does_not_restore_a_previous_signer() {
    for saved in [false, true] {
        let (mut store, ..) = store();
        let mut original = tunnel();
        original["fields"]["serverName"] = json!(SERVERS[1]);
        let click = offered(&mut store, &original);
        let id = proven(&mut store, &click);
        let mut test = tunnel();
        let mut revision = Value::Null;
        if saved {
            original["action"] = json!("save");
            original["trusted"] = id.clone();
            let before = done(&mut store, &original).unwrap();
            let row = &before["profiles"][0];
            test["editId"] = row["editId"].clone();
            revision = row["destinationRevision"].clone();
        }
        let offer = name_offer(&mut store, &test, false);
        let proof = trial(&mut store, &pick(&test, &offer, 1)).unwrap();
        assert!(proof.connection.ca.is_none());
        let reply = store.settle(proof, Ok(None));
        test["action"] = json!("save");
        test["fields"]["serverName"] = reply["serverName"].clone();
        if saved {
            test["forgetCa"] = json!(true);
            let after = done(&mut store, &test).unwrap();
            let row = &after["profiles"][0];
            assert!(row["caName"].is_null() && row["trusted"].is_null());
            assert_ne!(row["destinationRevision"], revision);
        } else {
            test["trusted"] = id;
            assert!(done(&mut store, &test).is_err());
        }
    }
}

#[test]
fn only_an_empty_local_name_can_be_suggested_and_failure_only_gives_hints() {
    let (mut store, ..) = store();
    let mut body = tunnel();
    for (key, value) in [
        ("host", "db.example.com"),
        ("serverName", "localhost"),
        ("tls", "disable"),
    ] {
        let mut changed = body.clone();
        changed["fields"][key] = json!(value);
        assert_ne!(trial(&mut store, &changed).unwrap().check, Check::Names);
    }
    body["fields"]["host"] = json!("::1");
    let offer = name_offer(&mut store, &body, true);
    let mut click = pick(&body, &offer, 1);
    click["fields"]["serverName"] = json!(SERVERS[1]);
    assert!(trial(&mut store, &click).is_err());
    let offer = name_offer(&mut store, &body, true);
    let proof = trial(&mut store, &pick(&body, &offer, 0)).unwrap();
    let refused = store.settle(proof, Err(Cause::Unproven.into()));
    assert_eq!(refused["certificate"]["manual"], json!([]));
    assert_eq!(refused["certificate"]["issuer"], "Example Cloud Root CA");
    assert!(refused.get("serverName").is_none());
    assert!(refused.get("trusted").is_none());
    let offer = name_offer(&mut store, &body, true);
    let mut proof = trial(&mut store, &pick(&body, &offer, 0)).unwrap();
    let signer = &mut proof.candidate.as_mut().unwrap().signer;
    signer.self_signed = true;
    signer.name.clear();
    let refused = store.settle(proof, Err(Cause::Unproven.into()));
    assert_eq!(refused["certificate"]["manual"], json!([]));

    for ca in [Value::Null, json!({"name":"example.pem","pem":"file"})] {
        body["ca"] = ca;
        let offer = name_offer(&mut store, &body, false);
        let proof = trial(&mut store, &pick(&body, &offer, 0)).unwrap();
        let refused = store.settle(proof, Err(Cause::Unproven.into()));
        assert_eq!(refused["certificate"], json!({"manual":[], "issuer":null}));
        assert!(refused.get("serverName").is_none());
        assert!(refused.get("trusted").is_none());
    }
    assert!(name_offer(&mut store, &body, true).is_null());
}

#[test]
fn retry_after_a_failed_proof_saves_only_the_selected_mode() {
    let (mut store, ..) = store();
    let mut body = tunnel();
    let offer = name_offer(&mut store, &body, true);
    let click = pick(&body, &offer, 1);
    let proof = trial(&mut store, &click).unwrap();
    let refused = store.settle(proof, Err(Cause::Unproven.into()));
    assert_eq!(refused["cause"], "unproven");
    assert!(trial(&mut store, &click).is_err());
    body["fields"]["tls"] = json!("require");
    let retry = trial(&mut store, &body).unwrap();
    assert_eq!(retry.check, Check::Chosen);
    assert!(retry.connection.fields.tls == Tls::Require);
    assert!(retry.connection.fields.server_name.is_empty());
    assert!(retry.connection.ca.is_none());
    body["testId"] = store.settle(retry, Ok(Some("analyst".into())))["testId"].clone();
    assert!(body["testId"].is_string());
    body["action"] = json!("save");
    let saved = done(&mut store, &body).unwrap();
    let row = &saved["profiles"][0];
    assert_eq!(row["tls"], "require");
    assert!(row["trusted"].is_null() && row["caName"].is_null());
    assert!(row["serverName"].as_str().unwrap_or_default().is_empty());
}

#[test]
fn require_preserves_saved_verification_settings_at_the_same_address() {
    for trusted in [false, true] {
        let (mut store, dir, id) = store();
        let key = store.archive_key(true).unwrap();
        let mut body = tunnel();
        body["fields"]["serverName"] = json!(SERVERS[1]);
        if trusted {
            let click = offered(&mut store, &body);
            body["trusted"] = proven(&mut store, &click);
        } else {
            body["ca"] = json!({"name":"example.pem","pem":PEM});
        }
        body["action"] = json!("save");
        let saved = done(&mut store, &body).unwrap();
        let first = &saved["profiles"][0];
        let mut edit = tunnel();
        edit["editId"] = first["editId"].clone();
        edit["fields"]["tls"] = json!("require");
        edit["password"] = Value::Null;
        assert!(trial(&mut store, &edit).is_err());
        edit["password"] = body["password"].clone();
        let test = trial(&mut store, &edit).unwrap();
        assert_eq!(test.check, Check::Chosen);
        let result = store.settle(test, Ok(Some("lino".into())));
        assert_eq!(result["changeUser"], "lino");
        edit["testId"] = result["testId"].clone();
        edit["action"] = json!("save");
        let changed = done(&mut store, &edit).unwrap();
        let row = &changed["profiles"][0];
        assert_ne!(row["destinationRevision"], first["destinationRevision"]);
        assert_eq!(row["tls"], "require");
        assert_eq!(row["serverName"], SERVERS[1]);
        let mut reopened = Profiles::open(&dir, id).unwrap();
        assert_eq!(reopened.archive_key(false), Some(key));
        edit["editId"] = row["editId"].clone();
        edit["action"] = json!("test");
        edit["password"] = Value::Null;
        edit["testId"] = Value::Null;
        let profile = serde_json::from_value(row["profileId"].clone()).unwrap();
        let revision = reopened.revision(profile).unwrap();
        let saved = reopened.current(profile, revision).unwrap();
        assert_eq!(saved.change_user.as_deref(), Some("lino"));
        assert_eq!(trial(&mut reopened, &edit).unwrap().check.mode(), "user");
        let mut changed = edit.clone();
        changed["password"] = body["password"].clone();
        changed["forgetCa"] = json!(true);
        assert!(
            trial(&mut reopened, &changed)
                .unwrap()
                .connection
                .ca
                .is_none()
        );
        changed["forgetCa"] = json!(false);
        changed["fields"]["host"] = json!("other.example.org");
        let moved = trial(&mut reopened, &changed).unwrap().connection;
        assert!(moved.fields.server_name.is_empty());
        assert_eq!(moved.ca.is_some(), !trusted);
        body["editId"] = edit["editId"].clone();
        body["ca"] = Value::Null;
        body["trusted"] = Value::Null;
        let restored = done(&mut reopened, &body).unwrap();
        let revision = reopened.revision(profile).unwrap();
        let saved = reopened.current(profile, revision).unwrap();
        assert_eq!(saved.change_user, None);
        let last = &restored["profiles"][0];
        for field in ["profileId", "tls", "serverName", "caName", "trusted"] {
            assert_eq!(first[field], last[field]);
        }
        assert_ne!(last["destinationRevision"], row["destinationRevision"]);
        body["editId"] = last["editId"].clone();
        body["action"] = json!("test");
        assert_eq!(
            trial(&mut reopened, &body)
                .unwrap()
                .connection
                .ca
                .unwrap()
                .pem,
            PEM
        );
    }
}

#[test]
fn a_proven_authority_reaches_the_profile_only_through_save() {
    let (mut store, dir, id) = store();
    let test = draft("test");
    let click = offered(&mut store, &test);
    let kept = proven(&mut store, &click);
    assert!(!Profiles::open(&dir, id).unwrap().has_connections());

    let mut save = test.clone();
    save["trusted"] = kept.clone();
    // Test connection with the new authority uses it like any other.
    let again = trial(&mut store, &save).unwrap();
    assert_eq!(again.check, Check::Read);
    assert_eq!(again.connection.ca.as_ref().unwrap().pem, PEM);
    assert_eq!(store.settle(again, Ok(None)), json!({"connected":true}));

    save["action"] = json!("save");
    let saved = done(&mut store, &save).unwrap();
    let row = &saved["profiles"][0];
    assert_eq!(row["trusted"]["name"], "Example Cloud Root CA");
    assert!(!saved.to_string().contains(PEM));
    let mut reopened = Profiles::open(&dir, id).unwrap();
    let rows = done(&mut reopened, &json!({"action":"profiles"})).unwrap();
    assert_eq!(rows[0]["trusted"], row["trusted"]);
    // Save forgets what the form held.
    save["fields"]["name"] = json!("Invoices");
    assert!(done(&mut store, &save).is_err());
}

#[test]
fn a_click_counts_once_and_for_the_tested_draft_alone() {
    let (mut store, ..) = store();
    let test = draft("test");
    let click = offered(&mut store, &test);
    trial(&mut store, &click).unwrap();
    assert!(trial(&mut store, &click).is_err());

    let changes: [(&str, Value); 11] = [
        ("/fields/host", json!("db.example.net")),
        ("/fields/port", json!(5433)),
        ("/fields/serverName", json!("other.example.org")),
        ("/fields/user", json!("owner")),
        ("/fields/database", json!("ledger")),
        ("/fields/tls", json!("disable")),
        ("/password", json!(Uuid::new_v4())),
        ("/password", Value::Null),
        ("/offer", json!(Uuid::new_v4())),
        ("/ca", json!({"name":"example.pem","pem":"file"})),
        ("/trusted", json!(Uuid::new_v4())),
    ];
    for (path, value) in changes {
        let click = offered(&mut store, &test);
        let mut changed = click.clone();
        let (parent, key) = path.rsplit_once('/').unwrap();
        changed.pointer_mut(parent).unwrap()[key] = value;
        assert!(trial(&mut store, &changed).is_err(), "{path}");
    }
    // The connection's own name says nothing about the server.
    let mut renamed = offered(&mut store, &test);
    renamed["fields"]["name"] = json!("Invoices");
    trial(&mut store, &renamed).unwrap();
}

#[test]
fn only_the_trust_command_carries_an_offer() {
    let (mut store, ..) = store();
    let mut click = offered(&mut store, &draft("test"));
    for action in ["test", "save"] {
        click["action"] = json!(action);
        assert!(store.prepare(&click, |_| false).is_err());
    }
    click["action"] = json!("trust");
    click["offer"] = Value::Null;
    assert!(store.prepare(&click, |_| false).is_err());
}

#[test]
fn changed_commands_need_another_test() {
    let (mut store, ..) = store();
    let setup = |line: &str| {
        Some(Setup {
            steps: vec![crate::profiles::Step {
                line: line.into(),
                keep: false,
            }],
        })
    };
    let run = |store: &mut Profiles, body: &Value, line: &str| {
        let reply = store.prepare_editor(body, setup(line), |_| false)?;
        match reply {
            Response::Probe(trial) => Ok(*trial),
            Response::Done(_) => Err(()),
        }
    };
    for (line, ok) in [("access", true), ("other", false)] {
        let mut body = draft("test");
        let test = run(&mut store, &body, "access").unwrap();
        let reply = store.settle(test, Err(presented()));
        body["action"] = json!("trust");
        body["offer"] = reply["certificate"]["offer"].clone();
        assert_eq!(run(&mut store, &body, line).is_ok(), ok);
    }
}

#[test]
fn a_late_answer_offers_and_keeps_nothing() {
    let (mut store, ..) = store();
    let body = draft("test");
    let late = trial(&mut store, &body).unwrap();
    let first = trial(&mut store, &body).unwrap();
    assert_eq!(
        store.settle(late, Ok(Some("lino".into()))),
        json!({"connected":true})
    );
    let second = trial(&mut store, &body).unwrap();
    assert!(
        store
            .settle(first, Err(presented()))
            .get("certificate")
            .is_none()
    );
    assert!(
        store
            .settle(second, Err(presented()))
            .get("certificate")
            .is_some()
    );

    let click = offered(&mut store, &body);
    let proof = trial(&mut store, &click).unwrap();
    // The form closed while the server was answering.
    store.forget_trials();
    assert_eq!(
        store.settle(proof, Ok(None)),
        json!({"connected":false,"cause":"unproven","local":false})
    );
}

#[test]
fn a_failed_proof_and_an_abandoned_one_keep_the_previous_choice() {
    let (mut store, ..) = store();
    let mut body = draft("save");
    body["ca"] = json!({"name":"example.pem","pem":"file"});
    let saved = done(&mut store, &body).unwrap();
    let row = &saved["profiles"][0];
    assert_eq!(
        (&row["caName"], &row["trusted"]),
        (&json!("example.pem"), &Value::Null)
    );

    // A file the person chose is stronger than a proof, so nothing is read in its place.
    let mut test = draft("test");
    test["editId"] = row["editId"].clone();
    assert_eq!(trial(&mut store, &test).unwrap().check, Check::Chosen);

    test["forgetCa"] = json!(true);
    let click = offered(&mut store, &test);
    let proof = trial(&mut store, &click).unwrap();
    let reply = store.settle(proof, Err(Cause::Unproven.into()));
    assert_eq!(
        reply,
        json!({"connected":false,"cause":"unproven","local":false})
    );
    let rows = done(&mut store, &json!({"action":"profiles"})).unwrap();
    assert_eq!(rows[0]["caName"], "example.pem");
    assert_eq!(rows[0]["destinationRevision"], row["destinationRevision"]);
}

#[test]
fn a_saved_password_never_takes_part_in_a_proof() {
    let (mut store, ..) = store();
    let saved = done(&mut store, &draft("save")).unwrap();
    let before = saved["profiles"][0].clone();
    let mut test = draft("test");
    test["editId"] = before["editId"].clone();
    test["password"] = Value::Null;
    let click = offered(&mut store, &test);
    assert!(trial(&mut store, &click).is_err());

    let mut click = offered(&mut store, &test);
    click["password"] = json!(Uuid::new_v4());
    let kept = proven(&mut store, &click);
    let mut save = click.clone();
    save["action"] = json!("save");
    save.as_object_mut().unwrap().remove("offer");
    save["trusted"] = kept;
    let mut silent = save.clone();
    silent["password"] = Value::Null;
    assert!(done(&mut store, &silent).is_err());
    let after = done(&mut store, &save).unwrap();
    let after = &after["profiles"][0];
    // Agents lose their access, as with a file.
    assert_ne!(before["destinationRevision"], after["destinationRevision"]);

    // Another address is another server, and a trusted signer does not follow it there.
    let mut moved = draft("test");
    moved["editId"] = after["editId"].clone();
    moved["fields"]["host"] = json!("db.example.net");
    assert!(trial(&mut store, &moved).unwrap().connection.ca.is_none());

    // The authority changed later: the form may read again, and Forget returns to the default roots.
    let mut test = draft("test");
    test["editId"] = after["editId"].clone();
    test["password"] = Value::Null;
    assert_eq!(trial(&mut store, &test).unwrap().check, Check::Read);
    test["forgetCa"] = json!(true);
    assert!(store.prepare(&test, |_| false).is_err());
    let mut forget = draft("save");
    forget["editId"] = after["editId"].clone();
    forget["forgetCa"] = json!(true);
    let last = done(&mut store, &forget).unwrap();
    let last = &last["profiles"][0];
    assert_eq!(
        (&last["caName"], &last["trusted"]),
        (&Value::Null, &Value::Null)
    );
    assert_ne!(after["destinationRevision"], last["destinationRevision"]);
}

#[test]
fn an_authority_stays_with_the_server_that_proved_itself() {
    let (mut store, ..) = store();
    let click = offered(&mut store, &draft("test"));
    let kept = proven(&mut store, &click);
    let mut save = draft("save");
    save["trusted"] = kept;
    for (field, value) in [
        ("host", json!("db.example.net")),
        ("port", json!(5433)),
        ("serverName", json!("other.example.org")),
        ("tls", json!("disable")),
    ] {
        let mut other = save.clone();
        other["fields"][field] = value;
        assert!(done(&mut store, &other).is_err());
    }
    let mut both = save.clone();
    both["forgetCa"] = json!(true);
    assert!(done(&mut store, &both).is_err());
    // Another login or database is still the same server.
    save["fields"]["user"] = json!("owner");
    done(&mut store, &save).unwrap();
}

#[test]
fn a_short_password_is_asked_about_again_before_an_unproven_server_gets_an_answer() {
    let (mut store, ..) = store();
    let mut body = draft("test");
    body["password"] = json!(&Uuid::new_v4().to_string()[..6]);
    assert_eq!(done(&mut store, &body).unwrap(), json!({"weak":true}));
    body["confirmed"] = json!(true);
    let mut click = offered(&mut store, &body);
    // Accepting it for a login under TLS says nothing about a server nobody knows.
    click["confirmed"] = json!(false);
    assert_eq!(done(&mut store, &click).unwrap(), json!({"weak":true}));
    // The question does not use the offer up.
    click["confirmed"] = json!(true);
    trial(&mut store, &click).unwrap();
}

#[test]
fn an_empty_password_never_counts_for_a_proof() {
    let (mut store, ..) = store();
    let mut body = draft("test");
    body["password"] = json!("");
    let click = offered(&mut store, &body);
    assert!(trial(&mut store, &click).is_err());
    // Typed after the offer, it belongs to it.
    let mut click = offered(&mut store, &body);
    click["password"] = json!(Uuid::new_v4());
    trial(&mut store, &click).unwrap();
}

#[test]
fn each_test_asks_the_child_for_its_own_work_only() {
    assert_eq!(Check::Chosen.mode(), "user");
    assert_eq!(Check::Read.mode(), "certificate");
    assert_eq!(Check::Proof.mode(), "proof");
}

#[test]
fn a_missing_signer_gives_its_name_and_no_button() {
    let (mut store, ..) = store();
    let test = trial(&mut store, &draft("test")).unwrap();
    let reply = store.settle(
        test,
        Err(Refusal {
            cause: Cause::Untrusted,
            certificate: Some(Box::new(Presented::Missing("Example Cloud Root CA".into()))),
        }),
    );
    assert_eq!(
        reply["certificate"],
        json!({"missing":"Example Cloud Root CA"})
    );
}
