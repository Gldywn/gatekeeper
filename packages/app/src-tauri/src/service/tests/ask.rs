use super::*;
use std::os::unix::fs::symlink;

// The same stand-in as the service's own tests, where the person's shell finds it. No folder of
// this machine is in that PATH, so no real agent can be found.
fn person(fake: &str) -> (PathBuf, PathBuf) {
    let root = crate::opening::tests::fixture().0;
    let home = root.join("fixture home");
    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    let agent = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../service/evals/agents/fake-codex.mjs")
        .canonicalize()
        .unwrap();
    symlink(agent, bin.join("codex")).unwrap();
    let path = std::env::var_os("PATH").unwrap();
    let node = std::env::split_paths(&path)
        .map(|dir| dir.join("node"))
        .find(|node| node.is_file())
        .unwrap();
    symlink(node, bin.join("node")).unwrap();
    let log = home.join("agent.log");
    fs::write(
        home.join(".zshrc"),
        format!(
            "echo 'a greeting=1'\nexport PATH=\"$HOME/bin:/usr/bin:/bin\"\nexport FAKE='{fake}' FAKE_LOG=\"$HOME/agent.log\"\n"
        ),
    )
    .unwrap();
    (root, log)
}

fn notes(log: &Path, field: &str) -> Vec<Value> {
    fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|note| note.get(field).cloned())
        .collect()
}

fn turn_until(host: &mut Host, what: &str, mut done: impl FnMut(&mut Host, &Turn) -> bool) {
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        let turn = host.turn();
        if done(host, &turn) {
            return;
        }
        assert!(Instant::now() < until, "{what}");
        host.bell
            .wait(&host.sources(), host.pause().min(Duration::from_millis(50)));
    }
}

fn gone(pid: i64) -> bool {
    unsafe { libc::kill(pid as i32, 0) != 0 }
}

struct Chat {
    root: PathBuf,
    log: PathBuf,
    host: Host,
    send: Value,
}

fn chat(fake: &str) -> Chat {
    let (root, log) = person(fake);
    let mut host = start(&root);
    let saved = host
        .handle(
            &json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
            "port":1,"database":"ledger","user":"analyst","tls":"disable"},
            "password":Uuid::new_v4(),"readOnly":false,"confirmed":false}),
        )
        .unwrap()
        .finish(|_| panic!());
    let profile: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let send = json!({"action":"send","agent":"codex-cli","profileId":profile,
        "destinationRevision":host.profiles.revision(profile).unwrap(),
        "conversationId":Uuid::new_v4(),"text":"wait here","share":true,
        "window":host.window_access(profile).unwrap()});
    Chat {
        root,
        log,
        host,
        send,
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn disconnect_invalidates_window_work_even_after_an_agent_reconnects() {
    let Chat {
        root,
        log,
        mut host,
        mut send,
    } = chat("good");
    let id = Uuid::deserialize(&send["profileId"]).unwrap();
    let revision = host.profiles.revision(id).unwrap();
    let disconnect = json!({"action":"disconnect","profileId":id,"destinationRevision":revision});
    host.handle(&disconnect).unwrap();
    host.access.reset();
    send["enableSchema"] = json!(true);
    assert!(host.ask_command(&send, true).is_err());
    send["window"] = host.window_access(id).unwrap();
    assert!(host.ask_command(&send, true).is_err());
    assert!(host.grants().unwrap().is_empty() && !host.profiles.shares_schema(id));
    share_schema(&mut host);
    let edit = host.profiles.edit_id(id).unwrap();
    let connection = |h: &Host| {
        json!({"action":"connect","profileId":id,
        "destinationRevision":revision,"window":h.window_access(id).unwrap()})
    };
    let connect = connection(&host);
    host.handle(&connect).unwrap();
    assert_eq!(host.window_access(id).unwrap()["needs"], "opening");
    crate::opening::tests::wait(|| {
        host.refresh().unwrap();
        host.window_access(id).unwrap()["needs"] == "retry"
    });
    let failed = host.window_access(id).unwrap();
    assert!(failed["cause"].is_string());
    host.handle(&disconnect).unwrap();
    let locked = Mutex::new(host);
    let mut read = json!({"kind":"get","profileId":id,"destinationRevision":revision});
    let rows = json!([{"schema":"public","table":"orders","columns":["total"]}]);
    for kind in ["get", "count", "schema", "suggest", "save"] {
        let mut state = locked.lock().unwrap();
        state.access.mark_ready((id, edit));
        let connect = connection(&state);
        assert_eq!(connect["window"]["needs"], "connect");
        read["window"] = connect["window"].clone();
        drop(state);
        assert!(Host::check_permissions(&locked, &read, |_, _, _| panic!()).is_err());
        let mut state = locked.lock().unwrap();
        state.handle(&connect).unwrap();
        read["window"] = state.window_access(id).unwrap();
        assert!(read["window"]["needs"].is_null());
        let mut request = read.clone();
        request["kind"] = json!(kind);
        if kind == "save" {
            request["changes"] = json!([{"schema":"public","table":"orders","column":"total",
                "property":"personal_data","value":true}]);
            request["revision"] = Value::Null;
        }
        if kind == "suggest" {
            request["agent"] = json!("codex-cli");
        }
        drop(state);
        assert!(
            Host::check_permissions(&locked, &request, |_, conn, _| {
                assert_eq!(conn.fields.database, "ledger");
                let mut state = locked.lock().unwrap();
                state.handle(&disconnect).unwrap();
                assert!(state.handle(&connect).is_err());
                state.access.mark_ready((id, edit));
                let resume = connection(&state);
                state.handle(&resume).unwrap();
                Ok(if kind == "count" {
                    json!(1)
                } else {
                    rows.clone()
                })
            })
            .is_err()
        );
        assert!(Host::check_permissions(&locked, &read, |_, _, _| panic!()).is_err());
        locked.lock().unwrap().handle(&disconnect).unwrap();
    }
    read["kind"] = json!("rules");
    let rules = Host::permissions(&locked, &read).unwrap();
    assert_eq!(rules["marks"], json!([]));
    let host = locked.into_inner().unwrap();
    assert!(notes(&log, "prompt").is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

fn share_schema(host: &mut Host) {
    let profiles = host.handle(&json!({"action":"profiles"})).unwrap();
    let profile = profiles.finish(|_| panic!())[0].take();
    let mut settings = profile["settings"].clone();
    settings["schemaAccess"] = json!(true);
    settings.as_object_mut().unwrap().remove("setupStep");
    host.handle(&json!({"action":"settings","editId":profile["editId"],"settings":settings}))
        .unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn suggestions_use_only_catalog_names_and_create_no_grant() {
    let Chat {
        root,
        log,
        mut host,
        send,
    } = chat("good");
    let profile = Uuid::deserialize(&send["profileId"]).unwrap();
    let revision = Uuid::deserialize(&send["destinationRevision"]).unwrap();
    let list =
        json!({"action":"list","profileId":profile,"activation":host.profiles.activation(profile)});
    host.ask_command(&list, false).unwrap();
    turn_until(&mut host, "no agent", |host, _| {
        host.ask_command(&list, false).unwrap()["agents"]["codex-cli"] == "found"
    });
    let mut input = json!({"agent":"codex-cli","checkOnly":false,"tables":[{"table":"injected"}]});
    let rows =
        [json!({"schema":"private","table":"orders","columns":["total"],"comment":"ignored"})];
    assert!(
        host.suggest_questions(profile, revision, &input, &rows)
            .is_err()
    );
    share_schema(&mut host);
    let large = [json!({"table":"orders","columns":["x".repeat(900 * 1024)]})];
    assert_eq!(
        host.suggest_questions(profile, revision, &input, &large),
        Ok(json!({}))
    );
    assert_eq!(
        host.suggest_questions(profile, revision, &input, &rows),
        Ok(json!({"preparing":"codex-cli"}))
    );
    turn_until(&mut host, "still preparing", |host, _| {
        host.ask_command(&list, false).unwrap()["preparing"].is_null()
    });
    input["checkOnly"] = json!(true);
    let kept = host
        .suggest_questions(profile, revision, &input, &rows)
        .unwrap();
    assert_eq!(kept["questions"].as_array().unwrap().len(), 3);
    assert_eq!(
        notes(&log, "prompt"),
        [json!(
            "Gatekeeper: table and column names\n[[\"orders\",\"total\"]]"
        )]
    );
    assert_eq!(notes(&log, "pid").len(), 1);
    assert!(host.grants().unwrap().is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn ask_needs_a_click_and_the_schema_then_finds_the_agent_and_replies() {
    let Chat {
        root,
        log,
        mut host,
        send,
    } = chat("good");
    let profile = Uuid::deserialize(&send["profileId"]).unwrap();
    let list =
        json!({"action":"list","profileId":profile,"activation":host.profiles.activation(profile)});
    // The general command path must never bypass the gesture check.
    assert!(host.handle(&json!({"action":"ask","input":list})).is_err());
    assert!(host.ask_command(&send, false).is_err());
    let share = json!({"action":"share","conversationId":send["conversationId"],"share":true});
    assert!(host.ask_command(&share, false).is_err());
    let injected = json!({"action":"suggest","profileId":send["profileId"],
        "destinationRevision":send["destinationRevision"],"agent":"codex-cli",
        "checkOnly":false,"tables":[{"table":"injected","columns":[]}]});
    assert!(host.ask_command(&injected, true).is_err());
    let locked = Mutex::new(host);
    let mut automatic = injected.clone();
    automatic["kind"] = json!("suggest");
    assert!(Host::permissions(&locked, &automatic).is_err());
    let mut host = locked.into_inner().unwrap();
    for action in ["agents", "send", "other"] {
        let input = json!({"action":action,"paths":{},"env":{},"guard":["/bin/sh"]});
        assert!(host.ask_command(&input, true).is_err(), "{action}");
    }
    // A no on Schema access leaves nothing behind, and nobody was asked for an agent.
    assert_eq!(
        host.ask_command(&send, true),
        Ok(json!({"schemaAccess":false}))
    );
    assert!(host.grants().unwrap().is_empty() && !host.agents.looking());
    let first = host.ask_command(&list, false).unwrap();
    assert_eq!(first["agents"], json!({}));
    assert!(host.agents.looking());
    // Sent before the shell has answered: the reply waits for it.
    let mut hello = send.clone();
    hello["enableSchema"] = json!(true);
    assert!(host.ask_command(&hello, false).is_err());
    hello["text"] = json!("say hello");
    assert_eq!(host.ask_command(&hello, true), Ok(json!({})));
    assert!(host.ask_command(&injected, true).is_err());
    let open = json!({"action":"open","conversationId":send["conversationId"]});
    let mut asked = false;
    turn_until(&mut host, "no reply", |host, turn| {
        asked |= turn.asked;
        let thread = host.ask_command(&open, false).unwrap();
        thread["messages"][1]["end"] == "done"
    });
    assert!(asked);
    let mut off = share.clone();
    off["share"] = json!(false);
    assert_eq!(host.ask_command(&off, false), Ok(json!({})));
    assert!(host.ask_command(&share, false).is_err());
    assert_eq!(
        host.ask_command(&open, false).unwrap()["conversation"]["share"],
        false
    );
    assert_eq!(host.ask_command(&share, true), Ok(json!({})));
    assert_eq!(
        host.ask_command(&open, false).unwrap()["conversation"]["share"],
        true
    );
    let agents = host.ask_command(&list, false).unwrap()["agents"].clone();
    assert_eq!(agents, json!({"codex-cli":"found","claude":"notFound"}));
    assert_eq!(notes(&log, "pid").len(), 1);
    let pid = notes(&log, "pid")[0].as_i64().unwrap();
    // The service that starts next is told again, without another shell.
    fs::remove_file(root.join("fixture home/.zshrc")).unwrap();
    host.restart().unwrap();
    assert!(gone(pid));
    let thread = host.ask_command(&open, false).unwrap();
    assert_eq!(thread["messages"][1]["parts"][0]["text"], "hello");
    let mut again = hello.clone();
    again["window"] = host
        .window_access(Uuid::deserialize(&send["profileId"]).unwrap())
        .unwrap();
    again.as_object_mut().unwrap().remove("share");
    assert_eq!(host.ask_command(&again, true), Ok(json!({})));
    turn_until(&mut host, "no second reply", |host, _| {
        host.ask_command(&open, false).unwrap()["messages"][3]["end"] == "done"
    });
    let pid = notes(&log, "pid")[1].as_i64().unwrap();
    shutdown(host);
    assert!(gone(pid));
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn share_opens_only_the_chosen_copy_and_sends_only_the_primary_error() {
    let Chat {
        root,
        log,
        mut host,
        mut send,
    } = chat("good");
    share_schema(&mut host);
    let profile = serde_json::from_value(send["profileId"].clone()).unwrap();
    host.access
        .mark_ready((profile, host.profiles.edit_id(profile).unwrap()));
    send["window"] = host.window_access(profile).unwrap();
    send["share"] = json!(false);
    send["text"] = json!("select 1\nselect 2\nselect 3");
    host.ask_command(&send, true).unwrap();
    let open = json!({"action":"open","conversationId":send["conversationId"]});
    turn_until(&mut host, "three cards", |host, _| {
        host.reviews.waiting().len() == 3
            && host.ask_command(&open, false).unwrap()["messages"][1]["end"] == "done"
    });
    let mut ids = BTreeMap::new();
    for (reference, card, _) in host.reviews.waiting() {
        let sql = card["sql"].as_str().unwrap();
        ids.insert(sql.to_owned(), card["requestId"].clone());
        host.review_command(&json!({"action":"review","reference":reference,"decision":"approve"}))
            .unwrap();
        let (_, bound, _) = host
            .reviews
            .waiting()
            .into_iter()
            .find(|c| c.0 == reference)
            .unwrap();
        host.dispatch(reference, &bound).unwrap();
        let value = match sql {
            "select 3" => json!({"ok":false,"dispatched":true,"kind":"database","code":"23505",
                "databaseMessage":"only-in-the-private-error\nsecond line","databaseDetail":"only-in-the-detail"}),
            _ => {
                let row = if sql == "select 2" {
                    "only-in-the-private-row"
                } else {
                    "another-private-row"
                };
                json!({"ok":true,"dispatched":true,"fields":[{"name":"v","typeOid":25}],
                    "rows":[[row],["v".repeat(1024 * 1024)]],"truncated":false})
            }
        };
        host.reviews.mock_result(reference).send(value).unwrap();
    }
    host.update_reviews(true).unwrap();
    let mut input = json!({"action":"shareResult","conversationId":send["conversationId"],
        "profileId":profile,"destinationRevision":send["destinationRevision"],"requestId":ids["select 2"]});
    assert!(host.ask_command(&input, false).is_err());
    for field in [
        "conversationId",
        "profileId",
        "destinationRevision",
        "result",
    ] {
        let mut wrong = input.clone();
        wrong[field] = json!(Uuid::new_v4());
        assert!(host.ask_command(&wrong, true).is_err());
    }
    assert!(host.ask_command(&input, true).unwrap()["sharedAt"].is_number());
    turn_until(&mut host, "shared grid", |host, _| {
        host.ask_command(&open, false).unwrap()["messages"][2]["end"] == "done"
    });
    assert!(host.ask_command(&input, true).is_err());
    let text = notes(&log, "text");
    let delivered = text.last().unwrap().as_str().unwrap();
    assert!(
        delivered.contains("only-in-the-private-row") && delivered.contains("\"truncated\":true")
    );
    assert!(!json!(text).to_string().contains("another-private-row"));
    assert!(
        !json!(text)
            .to_string()
            .contains("only-in-the-private-error")
    );
    assert!(
        !json!(notes(&log, "prompt"))
            .to_string()
            .contains("only-in-the-private-row")
    );
    input["requestId"] = ids["select 3"].clone();
    host.ask_command(&input, true).unwrap();
    turn_until(&mut host, "shared failure", |host, _| {
        host.ask_command(&open, false).unwrap()["messages"][3]["end"] == "done"
    });
    let text = notes(&log, "text");
    let answer: Value = serde_json::from_str(text.last().unwrap().as_str().unwrap()).unwrap();
    assert_eq!(
        answer["terminal"],
        json!({"status":"failed","error":"only-in-the-private-error\nsecond line"})
    );
    assert!(!json!(text).to_string().contains("only-in-the-detail"));
    assert_eq!(
        host.ask_command(&open, false).unwrap()["conversation"]["share"],
        false
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn no_agent_outlives_a_service_that_crashes() {
    let Chat {
        root,
        log,
        mut host,
        mut send,
    } = chat("deaf");
    share_schema(&mut host);
    send["window"] = host
        .window_access(Uuid::deserialize(&send["profileId"]).unwrap())
        .unwrap();
    assert_eq!(host.ask_command(&send, true), Ok(json!({})));
    turn_until(&mut host, "no question", |_, _| {
        !notes(&log, "prompt").is_empty()
    });
    // It ignores the end of its input, and has a child that knows nothing of us.
    let pids = [
        notes(&log, "pid")[0].as_i64().unwrap(),
        notes(&log, "child")[0].as_i64().unwrap(),
    ];
    assert!(pids.iter().all(|&pid| !gone(pid)));
    let service = host.service.as_ref().unwrap().pid();
    unsafe { libc::kill(service, libc::SIGKILL) };
    let until = Instant::now() + Duration::from_secs(5);
    while !pids.iter().all(|&pid| gone(pid)) {
        assert!(Instant::now() < until, "an agent is left");
        std::thread::sleep(Duration::from_millis(10));
    }
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn the_key_of_the_conversations_is_kept_and_an_older_registry_gets_one() {
    let root = private_root();
    let host = start(&root);
    let key = host.profiles.registry().ask_key.unwrap();
    assert_ne!(key, host.profiles.registry().seed);
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.profiles.registry().ask_key, Some(key));
    let mut older = host.profiles.registry().clone();
    older.ask_key = None;
    host.profiles.save_registry(older).unwrap();
    shutdown(host);
    let host = start(&root);
    assert!(
        host.profiles
            .registry()
            .ask_key
            .is_some_and(|new| new != key)
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}
