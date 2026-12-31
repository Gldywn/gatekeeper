use super::*;
mod ask;
mod measure;
use std::process::{Command, Stdio};

fn start(root: &Path) -> Host {
    start_with_service(root, "gatekeeper-service")
}

fn start_with_service(root: &Path, entry: &str) -> Host {
    let launch = Launch::acquire(root).unwrap();
    let profiles = Profiles::open(root, launch.installation_id).unwrap();
    let native = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/native");
    let relay = native.join(format!(
        "gatekeeper-relay-{}-apple-darwin",
        std::env::consts::ARCH
    ));
    Host::start(
        root.to_path_buf(),
        launch,
        profiles,
        relay,
        native.join(format!(
            "MacOS/{entry}-{}-apple-darwin",
            std::env::consts::ARCH
        )),
    )
    .expect("service startup")
}

fn shutdown(host: Host) {
    let sockets = host.sockets.clone();
    drop(host);
    assert!(!sockets.try_exists().unwrap());
}

#[test]
fn restarting_after_a_kill_removes_only_the_commands_folders() {
    let (root, _) = crate::opening::tests::fixture();
    let record = root.join("fixture home/dir");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "opening::tests::running_command"])
        .env("OPENING_ROOT", &root)
        .spawn()
        .unwrap();
    crate::opening::tests::wait(|| fs::read_to_string(&record).is_ok_and(|s| s.ends_with('\n')));
    child.kill().unwrap();
    child.wait().unwrap();
    let dir = PathBuf::from(fs::read_to_string(&record).unwrap().trim());
    assert!(dir.join("file").is_file());
    let host = start_with_service(&root, "missing");
    assert!(!dir.exists() && record.exists());
    assert!(
        !root
            .read_dir()
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("command-"))
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

fn attach(host: &mut Host, reference: &str, accept: bool) {
    attach_with_grant(host, reference, accept, &[])
}

fn attach_with_grant(host: &mut Host, reference: &str, accept: bool, grant: &[&str]) {
    submit_to("Billing (read-only)", host, reference, accept, grant);
}

// No database is behind the fixture. Answer the relay's real metadata wait as the host.
fn prepare_database(host: &mut Host) {
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        for grant in host.grants().unwrap() {
            if grant["allowed"] == 0 {
                assert_eq!(host.service().unwrap().call(json!({"command":"decide","generation":grant["generation"],"decision":"allow"})).unwrap(),json!({}));
            }
        }
        let mut batch = host
            .service()
            .unwrap()
            .call(json!({"command":"collect"}))
            .unwrap();
        if batch["batch"].is_string() {
            let id = Uuid::deserialize(&batch["profileId"]).unwrap();
            let revision = Uuid::deserialize(&batch["destinationRevision"]).unwrap();
            let conn = host.profiles.current(id, revision).unwrap();
            batch.as_object_mut().unwrap().remove("structure");
            batch["command"] = json!("collected");
            batch["result"] = json!({"databaseName":conn.fields.database,"schema":"public","capturedAt":crate::executor::now()});
            assert_eq!(host.service().unwrap().call(batch).unwrap(), json!({}));
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("missing database information request")
}
fn submit_to(target: &str, host: &mut Host, reference: &str, accept: bool, grant: &[&str]) {
    let mut relay = Command::new(&host.relay)
        .env_clear()
        .current_dir(&host.root)
        .arg("--access")
        .arg(reference)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = relay.stdin.take().unwrap();
    let until = Instant::now() + Duration::from_secs(8);
    while Instant::now() < until {
        if let Ok((stream, _)) = host.listener.as_ref().unwrap().socket.accept() {
            let allowed = host.provision(stream).is_ok();
            if allowed != accept {
                let _ = relay.kill();
                let _ = relay.wait();
                panic!("peer validation");
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if accept {
        writeln!(input,"{}",json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"example","version":"1"}}})).unwrap();
    }
    while relay.try_wait().unwrap().is_none() && Instant::now() < until {
        if accept {
            let mut fd = libc::pollfd {
                fd: relay.stdout.as_ref().unwrap().as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            if unsafe { libc::poll(&mut fd, 1, 100) } > 0 {
                break;
            }
        } else {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    if !grant.is_empty() {
        let mut output = BufReader::new(relay.stdout.as_mut().unwrap());
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .unwrap();
        // The closing label call makes each submission's reply checked before the relay closes.
        let label = ("set_session_label", json!({"label":"Local test"}));
        let submissions = grant
            .iter()
            .map(|sql| ("submit_query", json!({"target":target,"sql":sql})));
        let mut database_ref = Value::Null;
        let calls = std::iter::once(label.clone())
            .chain(std::iter::once((
                "get_connection_info",
                json!({"target":target}),
            )))
            .chain(submissions)
            .chain(std::iter::once(label));
        for (id, (name, mut arguments)) in (2..).zip(calls) {
            let mut poll = libc::pollfd {
                fd: output.get_ref().as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            if unsafe { libc::poll(&mut poll, 1, 2000) } <= 0 {
                break;
            }
            let mut frame = String::new();
            if output.read_line(&mut frame).unwrap() == 0 {
                break;
            }
            let response: Value = serde_json::from_str(&frame).unwrap();
            assert_eq!(response["id"], id - 1);
            assert_ne!(response["result"]["isError"], true);
            if id == 4 {
                let info: Value = serde_json::from_str(
                    response["result"]["content"][0]["text"].as_str().unwrap(),
                )
                .unwrap();
                database_ref = info["databaseRef"].clone();
                assert!(database_ref.is_string());
            }
            if name == "submit_query" {
                arguments["database_ref"] = database_ref.clone()
            }
            writeln!(input,"{}",json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}})).unwrap();
            if name == "get_connection_info" {
                prepare_database(host)
            }
        }
    }
    drop(input);
    if Instant::now() >= until {
        let _ = relay.kill();
    }
    let output = relay.wait_with_output().unwrap();
    if !grant.is_empty() {
        let grants = host.grants().unwrap();
        assert!(!grants.is_empty());
        assert!(grants.iter().all(|g| g["allowed"] == 1));
    } else if accept {
        let frame: Value = serde_json::from_slice(&output.stdout).expect("initialize reply");
        assert_eq!(frame["result"]["protocolVersion"], "2025-11-25");
    } else {
        assert!(!output.status.success());
    }
}

fn private_root() -> PathBuf {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    path.canonicalize().unwrap()
}

fn kev_entry(catalog: &Value) -> Value {
    catalog["available"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == KEV.id)
        .unwrap()
        .clone()
}

fn install_kev(host: &mut Host) -> Value {
    let list = json!({"action":"models"});
    assert_eq!(
        kev_entry(&host.model_command(&list).unwrap())["state"],
        "download"
    );
    host.model_command(&json!({"action":"downloadModel","model":KEV.id}))
        .unwrap();
    wait_for_kev(host)
}

// How many helpers have started here.
fn starts(root: &Path) -> usize {
    fs::read_to_string(root.join("starts")).map_or(0, |text| text.lines().count())
}

fn check_kev(host: &mut Host) -> Value {
    let catalog = host.model_command(&json!({"action":"models"})).unwrap();
    let mut request = json!({"action":"checkModel","model":KEV.id});
    if catalog["selected"]["model"] == KEV.id {
        request["revision"] = catalog["selected"]["revision"].clone();
    }
    host.model_command(&request).unwrap();
    wait_for_kev(host)
}

fn wait_for_kev(host: &mut Host) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let catalog = host.model_command(&json!({"action":"models"})).unwrap();
        let entry = kev_entry(&catalog);
        if entry["state"] == "available" && entry["checking"] != true {
            return catalog;
        }
        assert!(Instant::now() < deadline, "{catalog}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn kev_installs_only_on_request_and_judges_nothing_without_cutoffs() {
    let root = private_root();
    let list = json!({"action":"models"});
    // The service people get. Its Kev has no cutoffs until calibration sets them.
    let mut host = start(&root);
    let entry = kev_entry(&host.model_command(&list).unwrap());
    assert_eq!(entry["state"], "download");
    assert_eq!(entry["downloadBytes"], KEV.bytes());
    assert!(entry["defaults"].is_null());
    assert!(!KEV.installed(&host.kev.store).unwrap() && host.download.is_none());
    models::check_failed_download(&mut host);
    wait_for_kev(&mut host);
    for restart in [false, true] {
        if restart {
            shutdown(host);
            host = start(&root);
            assert!(host.download.is_none());
            // Listing the models, as the Queue does, is no reason to load one.
            for _ in 0..3 {
                wait_for_kev(&mut host);
                host.tick().unwrap();
            }
            assert!(host.kev.pid().is_none() && starts(&root) == 1);
            check_kev(&mut host);
            assert!(host.kev.pid().is_some() && starts(&root) == 2);
        }
        let catalog = wait_for_kev(&mut host);
        assert!(host.download.is_none());
        let all: BTreeMap<_, _> = ["identity", "company", "money", "secret", "unknown"]
            .into_iter()
            .map(|id| (id, 1.0))
            .collect();
        for thresholds in [Value::Null, json!(all)] {
            assert!(
                host.model_command(&json!({"action":"saveModel","activate":true,"model":KEV.id,
                    "policy":catalog["policy"],"thresholds":thresholds}))
                    .is_err()
            );
        }
        assert!(host.profiles.registry().selection.is_none() && host.armed.is_empty());
    }
    let snapshot = KEV.current(&host.kev.store).unwrap();
    let [models, _] = KEV.folders(&host.kev.store, snapshot.generation.id);
    fs::remove_file(models.join("head.pt")).unwrap();
    let damaged = kev_entry(&host.model_command(&list).unwrap());
    assert_eq!(damaged["state"], "unavailable");
    assert_eq!(damaged["failed"], true);
    assert!(host.download.is_none());
    fs::write(models.join("head.pt"), b"abc").unwrap();
    let pid = host.kev.pid().unwrap();
    let removed = host
        .model_command(&json!({"action":"removeModel","model":KEV.id}))
        .unwrap();
    assert_eq!(kev_entry(&removed)["state"], "download");
    assert!(host.kev.pid().is_none() && unsafe { libc::kill(pid, 0) } == -1);
    assert!(!models.exists());
    install_kev(&mut host);
    let pid = host.kev.pid().unwrap();
    shutdown(host);
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_download_that_outlasts_the_service_installs_without_starting_the_model() {
    for running in [true, false] {
        let root = private_root();
        let mut host = start(&root);
        host.model_command(&json!({"action":"models"})).unwrap();
        host.model_command(&json!({"action":"downloadModel","model":KEV.id}))
            .unwrap();
        // The transfer cannot pass its next check while the test holds this.
        let task = models::transfer(&host);
        let held = task.progress.lock().unwrap();
        if !running {
            host.service.take();
        }
        host.change_service("disable").unwrap();
        assert!(!KEV.installed(&host.kev.store).unwrap());
        drop(held);
        let deadline = Instant::now() + Duration::from_secs(10);
        while host.status()["downloading"] == true || !host.kev.idle() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(KEV.installed(&host.kev.store).unwrap());
        assert!(host.kev.pid().is_none() && starts(&root) == 0);
        // The files are good, so the next request starts the model.
        host.change_service("restart").unwrap();
        check_kev(&mut host);
        assert!(host.kev.pid().is_some() && starts(&root) == 1);
        shutdown(host);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_busy_model_never_delays_the_service() {
    let root = private_root();
    let mut host = start_with_service(&root, "test-service");
    install_kev(&mut host);
    let kev = host.kev.clone();
    let busy = std::thread::spawn(move || {
        let line = b"{\"id\":1,\"score\":true,\"state\":{\"sql\":\"SELECT fixture_hang\"}}\n";
        kev.serve(&line[..], std::io::sink()).unwrap();
    });
    std::thread::sleep(Duration::from_millis(200));
    assert!(!busy.is_finished());
    let started = Instant::now();
    host.tick().unwrap();
    assert!(
        host.service()
            .unwrap()
            .call(json!({"command":"roster"}))
            .is_ok()
    );
    host.model_command(&json!({"action":"models"})).unwrap();
    host.kev.expire(Duration::ZERO);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(!busy.is_finished());
    shutdown(host);
    busy.join().unwrap();
    fs::remove_dir_all(root).unwrap();
}

fn received(host: &mut Host, wanted: impl Fn(&Value) -> bool) -> Option<Value> {
    let list = json!({"action":"accesses"});
    let reply = host.handle(&list).unwrap().finish(|_| panic!());
    let rows = reply["reviews"].as_array().unwrap();
    rows.iter().find(|r| wanted(r)).cloned()
}

// One agent reads under Auto mode with Kev selected, installed and out of memory. The
// cutoffs let every canned score pass, so only the rules can hold a read.
#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_lost_switch_reply_is_resolved_before_reattachment() {
    let root = private_root();
    let mut host = start(&root);
    let saved = host
        .handle(
            &json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":1,"database":"billing","user":"analyst","tls":"disable"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false}),
        )
        .unwrap()
        .finish(|_| panic!());
    let id = Uuid::deserialize(&saved["profileId"]).unwrap();
    let original = host.profiles.revision(id).unwrap();
    let first = host.profiles.activation(id).unwrap();
    let reference = host.setup("codex-cli").unwrap()["reference"]
        .as_str()
        .unwrap()
        .to_owned();
    attach_with_grant(&mut host, &reference, true, &["SELECT total FROM invoices"]);
    let granted = host.grants().unwrap()[0]["generation"].clone();
    // An interrupted probe that never published the database must leave the directory alone.
    host.profiles.stage(id, "analytics".into()).unwrap();
    host.restart().unwrap();
    assert_eq!(host.profiles.activation(id), Some(first));
    assert_eq!(host.grants().unwrap()[0]["generation"], granted);

    let next = host.profiles.stage(id, "analytics".into()).unwrap();
    let switch = json!({"command":"switchDatabase","profile":next,"expected":first});
    assert_eq!(host.service().unwrap().call(switch).unwrap(), json!({}));
    // Do not run finish_switch. The committed receipt is all the next child has.
    host.restart().unwrap();
    let later = host.profiles.revision(id).unwrap();
    assert_ne!(original, later);
    assert_eq!(json!(host.profiles.activation(id)), next["activation"]);
    assert_eq!(
        host.profiles.current(id, later).unwrap().fields.database,
        "analytics"
    );
    assert!(host.grants().unwrap().is_empty());
    assert!(
        host.handle(&json!({"action":"disconnect","profileId":id,"destinationRevision":original}))
            .is_err()
    );

    host.handle(&json!({"action":"disconnect","profileId":id,"destinationRevision":later}))
        .unwrap();
    assert_eq!(host.profiles.revision(id), Some(original));
    assert_ne!(host.profiles.activation(id), Some(first));
    assert_eq!(host.grants().unwrap()[0]["generation"], granted);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

struct Cold {
    host: Host,
    root: PathBuf,
    reference: String,
    profile: Uuid,
    approvals: usize,
}

impl Cold {
    fn new() -> Self {
        let root = private_root();
        let mut host = start_with_service(&root, "test-service");
        let saved = host
            .handle(
                &json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
                "port":1,"database":"ledger","user":"analyst","tls":"disable"},
                "password":Uuid::new_v4(),"readOnly":true,"confirmed":false}),
            )
            .unwrap()
            .finish(|_| panic!());
        let profile: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
        let revision = host.profiles.revision(profile).unwrap();
        let access = host.setup("codex-cli").unwrap();
        let reference = access["reference"].as_str().unwrap().to_owned();
        attach_with_grant(&mut host, &reference, true, &["SELECT 0"]);
        host.access
            .mark_ready((profile, host.profiles.edit_id(profile).unwrap()));
        host.access.healthy(profile, revision);
        let catalog = install_kev(&mut host);
        let cutoffs: BTreeMap<_, _> = kev_entry(&catalog)["defaults"]
            .as_object()
            .unwrap()
            .keys()
            .map(|id| (id.clone(), 1.0))
            .collect();
        let active = host
            .model_command(&json!({"action":"saveModel","activate":true,"model":KEV.id,
                "policy":catalog["policy"],"thresholds":cutoffs}))
            .unwrap();
        let enabled = host.handle(
            &json!({"action":"autoMode","profileId":profile,"enabled":true,
            "destinationRevision":revision,"revision":active["selected"]["revision"]}),
        );
        assert!(enabled.is_ok());
        let mut cold = Self {
            host,
            root,
            reference,
            profile,
            approvals: 0,
        };
        // Submitted before Auto mode, so a person decides whatever the model says.
        let (first, _) = cold.claimed("SELECT 0");
        cold.decide(first, "reject").unwrap();
        cold.host.kev.stop_now();
        fs::write(cold.root.join("slow-init"), []).unwrap();
        cold
    }

    fn submit(&mut self, sql: &str) -> Uuid {
        attach_with_grant(&mut self.host, &self.reference.clone(), true, &[sql]);
        self.claimed(sql).0
    }

    fn step(&mut self) {
        let approved = |host: &Host| {
            let cards = host.reviews.snapshot();
            cards.iter().filter(|v| v["automatic"] == true).count()
        };
        let before = approved(&self.host);
        self.host.update_reviews(true).unwrap();
        self.approvals += approved(&self.host).saturating_sub(before);
        std::thread::sleep(Duration::from_millis(20));
    }

    fn view(&self, sql: &str) -> Option<Value> {
        let cards = self.host.reviews.snapshot();
        cards.into_iter().find(|v| v["sql"] == sql).cloned()
    }

    // What the page receives for this read, which never carries a check and its verdict at once.
    fn judging(&mut self, sql: &str) -> Value {
        let row = received(&mut self.host, |r| r["sql"] == sql).unwrap_or_default();
        assert!(row["judging"].is_null() || row["decision"].is_null());
        row["judging"].clone()
    }

    fn judge(automatic: bool) -> Value {
        json!({"model":KEV.id,"name":"Kev-4B","automatic":automatic})
    }

    fn until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done(self) {
            assert!(Instant::now() < deadline, "{what}");
            self.step();
        }
    }

    fn claimed(&mut self, sql: &str) -> (Uuid, Value) {
        self.until("never claimed", |c| c.view(sql).is_some());
        let view = self.view(sql).unwrap();
        let reference = serde_json::from_value(view["reference"].clone()).unwrap();
        (reference, view)
    }

    fn decide(&mut self, reference: Uuid, decision: &str) -> Result<Value, ()> {
        self.host
            .review_command(&json!({"action":"review","reference":reference,"decision":decision}))
    }

    fn permissions(&mut self, mut input: Value) -> Value {
        input["profileId"] = json!(self.profile);
        input["destinationRevision"] = json!(self.host.profiles.revision(self.profile));
        let call = json!({"command":"permissions","input":input});
        self.host.service().unwrap().call(call).unwrap()
    }

    // Saves a choice as the window does. Only the catalog check, which needs a database, is left out.
    fn choose(&mut self, change: &Value) {
        let revision = self.permissions(json!({"kind":"get"}))["revision"].clone();
        let changes = std::slice::from_ref(change);
        let rules = self.permissions(json!({"kind":"save","revision":revision,"changes":changes}));
        assert!(rules["revision"].is_string(), "{rules}");
        let reviews = &mut self.host.reviews;
        let ended = reviews.refresh_permissions(self.profile, &rules, changes, None);
        self.host.clear_evaluations(Some(ended));
    }

    fn pass(&mut self, time: Duration) {
        let end = Instant::now() + time;
        while Instant::now() < end {
            self.step();
        }
    }

    fn release(&self) {
        fs::remove_file(self.root.join("slow-init")).unwrap();
    }

    fn end(self) {
        shutdown(self.host);
        fs::remove_dir_all(self.root).unwrap();
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_saved_mark_holds_a_read_before_any_model_is_asked() {
    let mut cold = Cold::new();
    let column = json!({"schema":"public","table":"members","column":"company_left"});
    let mut hit = column.clone();
    hit["property"] = json!("client_data");
    let mut mark = hit.clone();
    mark["value"] = json!(true);
    cold.choose(&mark);
    let check = json!({"unresolved":false,"hits":[hit],"columns":[column]});
    let sql = "SELECT company_left FROM members";
    let read = cold.submit(sql);
    assert_eq!(cold.judging(sql), Cold::judge(true));
    cold.host.service.as_mut().unwrap().calls.clear();
    cold.host.reviews.mock_check(read, check.clone());
    // The model still loads. The mark does not wait for it.
    cold.step();
    assert!(cold.judging(sql).is_null());
    cold.release();
    cold.pass(Duration::from_secs(1));
    let view = cold.view(sql).unwrap();
    assert!(view["decision"].is_null() && view["startedAt"].is_null());
    assert_eq!(view["permissions"]["hits"], json!([hit]));
    assert_eq!(cold.approvals, 0);
    let calls = &cold.host.service.as_ref().unwrap().calls;
    assert_eq!(calls.iter().filter(|c| *c == "hold").count(), 1);
    assert!(!calls.iter().any(|c| c == "evaluate"));
    // Auto mode covered this read, so the approval counts for Remember mode.
    cold.decide(read, "approve").unwrap();
    let memory = cold.permissions(json!({"kind":"memory"}));
    assert_eq!(memory[0]["count"], 1);
    assert_eq!(memory[0]["change"]["value"], false);
    // Without Auto mode such an approval teaches nothing.
    let revision = cold.host.profiles.revision(cold.profile).unwrap();
    let selection = cold.host.profiles.registry().selection.as_ref();
    let model = selection.unwrap().revision;
    let off = json!({"action":"autoMode","profileId":cold.profile,"enabled":false,
        "destinationRevision":revision,"revision":model});
    cold.host.handle(&off).unwrap();
    let hold = |cold: &mut Cold, sql: &str| {
        let read = cold.submit(sql);
        assert_eq!(cold.judging(sql), Cold::judge(false));
        cold.host.reviews.mock_check(read, check.clone());
        cold.step();
        assert!(cold.judging(sql).is_null());
        read
    };
    let second = hold(&mut cold, "SELECT company_left FROM members LIMIT 2");
    cold.decide(second, "approve").unwrap();
    assert_eq!(cold.permissions(json!({"kind":"memory"})), memory);
    // The mark spared this read its check. Its warning stays once the mark is gone.
    let sql = "SELECT company_left FROM members LIMIT 3";
    let third = hold(&mut cold, sql);
    mark["value"] = json!(false);
    cold.choose(&mark);
    let clear = json!({"unresolved":false,"hits":[],"columns":[column]});
    cold.host.reviews.mock_check(third, clear);
    let view = cold.view(sql).unwrap();
    assert!(view["decision"].is_null());
    assert_eq!(view["permissions"]["hits"], json!([hit]));
    let calls = &cold.host.service.as_ref().unwrap().calls;
    assert!(!calls.iter().any(|c| c == "evaluate"));
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn an_excluded_column_lets_auto_mode_go_on_until_the_choice_changes() {
    let mut cold = Cold::new();
    cold.release();
    cold.until("model not ready", |c| c.host.kev.settled());
    let column = json!({"schema":"public","table":"members","column":"company_left"});
    let mut choice = column.clone();
    choice["property"] = json!("client_data");
    choice["value"] = json!(false);
    let mut no = choice.clone();
    no["excluded"] = json!(true);
    cold.choose(&no);
    let check = json!({"unresolved":false,"hits":[],"columns":[column],
        "exempt":[{"at":7,"property":"client_data"}]});
    let first = cold.submit("SELECT company_left FROM members");
    cold.host.reviews.mock_check(first, check.clone());
    cold.until("never approved", |c| c.approvals == 1);
    let sql = "SELECT company_left FROM members LIMIT 2";
    let second = cold.submit(sql);
    cold.host.reviews.mock_check(second, check);
    cold.host.service.as_mut().unwrap().calls.clear();
    cold.step();
    let calls = &cold.host.service.as_ref().unwrap().calls;
    assert!(calls.iter().any(|c| c == "evaluate"));
    // The model is answering fewer questions than the new choice needs.
    cold.choose(&choice);
    assert!(cold.judging(sql).is_null());
    cold.pass(Duration::from_secs(1));
    assert!(cold.view(sql).unwrap()["decision"].is_null());
    assert_eq!(cold.approvals, 1);
    cold.decide(second, "reject").unwrap();
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_read_survives_saving_another_key_during_load_then_auto_mode_approves_it_once() {
    let mut cold = Cold::new();
    cold.submit("SELECT 1");
    cold.pass(Duration::from_secs(1));
    let view = cold.view("SELECT 1").unwrap();
    assert!(view["decision"].is_null() && view["startedAt"].is_null());
    assert_eq!(cold.approvals, 0);
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    let catalog = cold
        .host
        .model_command(&json!({"action":"models"}))
        .unwrap();
    cold.host
        .model_command(&json!({"action":"saveModel","activate":false,
        "model":catalog["available"][0]["id"],"key":Uuid::new_v4(),"policy":catalog["policy"]}))
        .unwrap();
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    cold.release();
    let deadline = Instant::now() + Duration::from_secs(10);
    while cold.approvals == 0 {
        assert!(Instant::now() < deadline, "never approved");
        cold.step();
        // The check shows until the very snapshot that brings its verdict.
        let verdict = !cold.view("SELECT 1").unwrap()["decision"].is_null();
        let shown = if verdict {
            Value::Null
        } else {
            Cold::judge(true)
        };
        assert_eq!(cold.judging("SELECT 1"), shown);
    }
    // No database answers. The unsent read returns to the person with its finding, once.
    cold.until("never returned", |c| {
        c.view("SELECT 1").is_none_or(|v| v["automatic"].is_null())
    });
    cold.pass(Duration::from_millis(500));
    assert_eq!(cold.approvals, 1);
    assert!(cold.judging("SELECT 1").is_null());
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_failed_load_leaves_the_waiting_read_to_a_person() {
    let mut cold = Cold::new();
    fs::write(cold.root.join("fail-init"), []).unwrap();
    let read = cold.submit("SELECT 1");
    cold.pass(Duration::from_millis(300));
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    cold.release();
    cold.until("no outcome", |c| {
        !c.view("SELECT 1").unwrap()["decision"].is_null()
    });
    let decision = &cold.view("SELECT 1").unwrap()["decision"];
    assert!(decision["concerns"].is_null());
    assert_eq!(decision["reason"], "provider");
    assert!(cold.judging("SELECT 1").is_null());
    // The next read does not wait for another attempt.
    cold.submit("SELECT 2");
    cold.until("no outcome", |c| {
        !c.view("SELECT 2").unwrap()["decision"].is_null()
    });
    assert_eq!(cold.approvals, 0);
    cold.decide(read, "reject").unwrap();
    assert!(cold.view("SELECT 1").is_none());
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_person_can_reject_but_not_approve_during_an_automatic_check() {
    let mut cold = Cold::new();
    let rejected = cold.submit("SELECT 1");
    let held = cold.submit("SELECT 2");
    cold.pass(Duration::from_millis(300));
    assert_eq!(cold.judging("SELECT 2"), Cold::judge(true));
    cold.decide(rejected, "reject").unwrap();
    assert_eq!(cold.decide(held, "approve").unwrap(), "waiting");
    assert_eq!(cold.host.review_command(&json!({"action":"review","decision":"approve","reference":held,"withoutAutoStop":true})).unwrap(), "waiting");
    assert_eq!(cold.judging("SELECT 2"), Cold::judge(true));
    cold.release();
    cold.until("never approved", |c| c.approvals == 1);
    assert!(cold.view("SELECT 1").is_none());
    assert_eq!(cold.view("SELECT 2").unwrap()["automatic"], true);
    assert_eq!(cold.view("SELECT 2").unwrap()["limitMs"], 300_000);
    cold.until("never returned", |c| {
        c.view("SELECT 2").is_none_or(|v| v["automatic"].is_null())
    });
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn requesting_changes_keeps_the_finding_and_only_withdraws_that_read() {
    let mut cold = Cold::new();
    let first = cold.submit("SELECT 1");
    let second = cold.submit("SELECT 2");
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    assert_eq!(cold.decide(first, "takeOver").unwrap(), true);
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(false));
    assert_eq!(cold.judging("SELECT 2"), Cold::judge(true));
    cold.release();
    cold.until("other read never ran", |c| c.approvals == 1);
    // The supervisor reserved the second read before the click reached the host.
    assert_eq!(cold.decide(second, "takeOver").unwrap(), false);
    assert_eq!(cold.view("SELECT 2").unwrap()["automatic"], true);
    cold.until("missing verdict", |c| {
        c.view("SELECT 1").unwrap()["decision"]["concerns"] == json!([])
    });
    assert!(cold.view("SELECT 1").unwrap()["startedAt"].is_null());
    cold.decide(first, "approve").unwrap();
    let reply = cold.host.reviews.mock_result(first);
    let cards = cold.host.reviews.waiting();
    let (_, bound, _) = cards.iter().find(|(r, _, _)| *r == first).unwrap();
    assert_eq!(bound["source"], "human");
    cold.host.dispatch(first, bound).unwrap();
    reply
        .send(json!({"ok":true,"fields":[],"rows":[],"truncated":false}))
        .unwrap();
    cold.step();
    let page = cold
        .host
        .review_command(&json!({"action":"history","id":cold.profile}))
        .unwrap();
    let entry = page["page"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["sql"] == "SELECT 1")
        .unwrap();
    assert_eq!(entry["approval"], json!({"source":"human"}));
    assert!(entry["autoHold"].is_null() && entry["evaluation"].is_null());
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_verdict_in_flight_at_takeover_remains_advisory() {
    let mut cold = Cold::new();
    cold.release();
    cold.until("model not ready", |c| c.host.kev.settled());
    let reference = cold.submit("SELECT 1");
    // The service has the result but the supervisor cannot collect it while
    // the host handles the request. Exercise that ordering without a sleep race.
    let bound = cold.host.reviews.waiting().pop().unwrap().1;
    let lease = json!({"requestId":bound["requestId"],"leaseId":bound["leaseId"],"attemptId":null});
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        let reply = cold
            .host
            .service()
            .unwrap()
            .call(json!({
                "command":"maintain","leases":[lease]
            }))
            .unwrap();
        if reply["reviews"][0]["concerns"] == json!([]) {
            break;
        }
        assert!(Instant::now() < until, "no service verdict");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    assert_eq!(cold.decide(reference, "takeOver").unwrap(), true);
    cold.step();
    assert_eq!(
        cold.view("SELECT 1").unwrap()["decision"]["concerns"],
        json!([])
    );
    assert_eq!(cold.approvals, 0);
    cold.decide(reference, "reject").unwrap();
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_connection_lost_during_the_load_ends_the_delegation() {
    let mut cold = Cold::new();
    cold.submit("SELECT 1");
    cold.pass(Duration::from_millis(300));
    for _ in 0..4 {
        cold.host.finish_probe(cold.profile, Err(()));
    }
    assert!(!cold.host.access.ready().any(|id| id == cold.profile));
    // The model goes on, for the person alone.
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(false));
    cold.release();
    cold.pass(Duration::from_secs(2));
    assert_eq!(cold.approvals, 0);
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_load_past_the_wait_never_approves_by_itself() {
    let mut cold = Cold::new();
    cold.submit("SELECT 1");
    cold.pass(review::LOAD_WAIT + Duration::from_millis(500));
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(false));
    cold.release();
    cold.until("no outcome", |c| {
        !c.view("SELECT 1").unwrap()["decision"].is_null()
    });
    let decision = &cold.view("SELECT 1").unwrap()["decision"];
    assert_eq!(decision["concerns"], json!([]));
    cold.pass(Duration::from_millis(500));
    assert_eq!(cold.approvals, 0);
    // The model is loaded now, so the next read passes at once.
    cold.submit("SELECT 2");
    cold.until("never approved", |c| c.approvals == 1);
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_read_left_by_a_slow_load_restarts_nothing_after_a_switch_or_a_removal() {
    for action in ["switch", "remove"] {
        let mut cold = Cold::new();
        let before = starts(&cold.root);
        cold.submit("SELECT 1");
        // The review has begun by now, and its first question waits for the model.
        cold.pass(review::LOAD_WAIT + Duration::from_millis(500));
        assert_eq!(starts(&cold.root), before + 1);
        assert_eq!(cold.judging("SELECT 1"), Cold::judge(false));
        let list = json!({"action":"models"});
        let catalog = cold.host.model_command(&list).unwrap();
        let request = if action == "switch" {
            json!({"action":"saveModel","activate":true,"model":catalog["available"][0]["id"],
                "key":Uuid::new_v4(),"policy":catalog["policy"]})
        } else {
            json!({"action":"removeModel","model":KEV.id,
                "revision":catalog["selected"]["revision"]})
        };
        cold.host.model_command(&request).unwrap();
        assert!(cold.host.armed.is_empty(), "{action}");
        assert!(cold.judging("SELECT 1").is_null(), "{action}");
        cold.release();
        cold.pass(Duration::from_secs(3));
        assert_eq!(starts(&cold.root), before + 1, "{action}");
        assert!(cold.host.kev.pid().is_none());
        assert_eq!(cold.approvals, 0);
        assert!(cold.judging("SELECT 1").is_null(), "{action}");
        cold.end();
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn whatever_ends_a_check_during_the_load_ends_what_the_page_shows() {
    for end in ["edit", "withdraw", "revoke", "expiry", "sleep", "restart"] {
        let mut cold = Cold::new();
        cold.submit("SELECT 1");
        assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
        match end {
            "edit" => {
                let edit = cold.host.profiles.edit_id(cold.profile);
                let body = json!({"action":"save","editId":edit,"fields":{"name":"Billing",
                    "host":"127.0.0.1","port":1,"database":"other","user":"analyst","tls":"disable"},
                    "password":Uuid::new_v4(),"readOnly":true,"confirmed":true});
                let saved = cold.host.handle(&body).unwrap().finish(|_| panic!());
                assert!(saved["warning"].is_null(), "{saved}");
            }
            "withdraw" => {
                let id = cold.host.grants().unwrap()[0]["generation"].clone();
                let reply = cold.host.handle(&json!({"action":"withdraw","id":id}));
                // The reply to the withdrawal is itself a snapshot.
                let reply = reply.unwrap().finish(|_| panic!());
                let rows = reply["reviews"].as_array().unwrap();
                assert!(rows.iter().all(|r| r["judging"].is_null()));
            }
            "revoke" => {
                let id = cold.host.profiles.registry().registrations[&cold.reference].id;
                cold.host
                    .handle(&json!({"action":"revoke","id":id}))
                    .unwrap();
            }
            "expiry" => cold.host.reviews.lapse(false),
            "sleep" => cold.host.reviews.lapse(true),
            _ => cold.host.restart().unwrap(),
        }
        assert!(cold.judging("SELECT 1").is_null(), "{end}");
        cold.release();
        cold.end();
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn turning_auto_mode_off_and_on_never_covers_a_read_already_waiting() {
    let mut cold = Cold::new();
    cold.submit("SELECT 1");
    assert_eq!(cold.judging("SELECT 1"), Cold::judge(true));
    let revision = cold.host.profiles.revision(cold.profile).unwrap();
    for enabled in [false, true] {
        let model = cold.host.profiles.registry().selection.as_ref();
        let model = model.unwrap().revision;
        let change = json!({"action":"autoMode","profileId":cold.profile,"enabled":enabled,
            "destinationRevision":revision,"revision":model});
        cold.host.handle(&change).unwrap();
        // The check itself does not depend on Auto mode.
        assert_eq!(cold.judging("SELECT 1"), Cold::judge(false));
    }
    cold.submit("SELECT 2");
    assert_eq!(cold.judging("SELECT 2"), Cold::judge(true));
    cold.release();
    cold.until("no outcome", |c| {
        !c.view("SELECT 1").unwrap()["decision"].is_null()
    });
    cold.until("never approved", |c| c.approvals == 1);
    assert!(
        cold.view("SELECT 1").unwrap()["automatic"].is_null(),
        "only the later read runs by itself"
    );
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_run_names_auto_mode_until_it_ends_or_returns_with_its_reason() {
    let mut cold = Cold::new();
    disable_auto_stop(&mut cold.host);
    cold.release();
    let failed = |kind: &str| json!({"ok":false,"dispatched":false,"kind":kind});
    let mut permissions = failed("permissions");
    let hit =
        json!({"schema":"public","table":"contacts","column":"email","property":"personal_data"});
    permissions["permissions"] = json!({"unresolved":false,"columns":[],"hits":[hit]});
    let mut routines = failed("routines");
    routines["name"] = json!("public.total");
    routines["custom"] = json!(true);
    let mut views = failed("views");
    views["name"] = json!("public.monthly");
    // The reason each hold gives, and what the person then decides.
    let returns = [
        (permissions, Some("/permissions/hits/0"), "approve"),
        (routines, Some("custom"), "reject"),
        (views, Some("view"), "reject"),
        (failed("connection"), None, "reject"),
    ];
    let row = |c: &mut Cold, sql: &str| received(&mut c.host, |r| r["sql"] == sql);
    // Approves the read by itself, then stands in for the execution connection.
    let run = |c: &mut Cold, sql: &str| {
        let reference = c.submit(sql);
        let approvals = c.approvals + 1;
        c.until("never approved", |c| c.approvals == approvals);
        let reply = c.host.reviews.mock_result(reference);
        let running = row(c, sql).unwrap();
        assert_eq!(running["automatic"], true);
        assert_eq!(running["limitMs"], 0);
        assert!(running["startedAt"].is_u64() && running["judging"].is_null());
        assert_eq!(running["decision"]["concerns"], json!([]));
        (reference, reply)
    };
    let recorded = |c: &mut Cold, sql: &str| {
        let history = json!({"action":"history","id":c.profile});
        let page = c.host.review_command(&history).unwrap()["page"].take();
        let entry = page.as_array().unwrap().iter().find(|e| e["sql"] == sql);
        let entry = entry.unwrap();
        assert!(entry["approval"].get("withoutAutoStop").is_none());
        (entry["state"].clone(), entry["approval"]["source"].clone())
    };
    let done = json!({"ok":true,"fields":[],"rows":[],"truncated":false});
    let dispatch = |c: &mut Cold, reference: Uuid| {
        let cards = c.host.reviews.waiting();
        let (_, bound, _) = cards.iter().find(|(r, _, _)| *r == reference).unwrap();
        c.host.dispatch(reference, bound).unwrap();
    };
    let (reference, reply) = run(&mut cold, "SELECT 10");
    dispatch(&mut cold, reference);
    reply.send(done.clone()).unwrap();
    cold.step();
    // The first snapshot without the card already finds its record.
    assert!(row(&mut cold, "SELECT 10").is_none());
    assert_eq!(
        recorded(&mut cold, "SELECT 10"),
        (json!("approved"), json!("automatic"))
    );
    for (i, (held, reason, decision)) in returns.into_iter().enumerate() {
        let sql = format!("SELECT {}", i + 20);
        let (reference, reply) = run(&mut cold, &sql);
        let expected = held["name"].clone();
        reply.send(held).unwrap();
        cold.step();
        let back = row(&mut cold, &sql).unwrap();
        assert!(back["automatic"].is_null() && back["startedAt"].is_null());
        assert!(back["judging"].is_null());
        assert_eq!(back["decision"]["concerns"], json!([]));
        match reason {
            Some("/permissions/hits/0") => {
                assert_eq!(back["permissions"]["hits"], json!([hit]));
            }
            Some(kind) => assert_eq!(back["hold"], json!({"kind":kind,"name":expected})),
            None => assert!(back["hold"].is_null()),
        }
        cold.decide(reference, decision).unwrap();
        if decision == "approve" {
            let reply = cold.host.reviews.mock_result(reference);
            let clicked = row(&mut cold, &sql).unwrap();
            assert!(clicked["startedAt"].is_u64() && clicked["automatic"].is_null());
            dispatch(&mut cold, reference);
            reply.send(done.clone()).unwrap();
            cold.step();
            let human = (json!("approved"), json!("human"));
            assert_eq!(recorded(&mut cold, &sql), human);
        } else {
            let declined = (json!("rejected"), Value::Null);
            assert_eq!(recorded(&mut cold, &sql), declined);
        }
    }
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_failed_start_hides_neither_the_choice_nor_its_cutoffs() {
    let mut cold = Cold::new();
    cold.release();
    let snapshot = KEV.current(&cold.host.kev.store).unwrap();
    let list = json!({"action":"models"});
    let before = cold.host.model_command(&list).unwrap();
    assert_eq!(before["selected"]["inUse"], true);
    let later = Instant::now() + Duration::from_secs(30);
    let retry = |until| crate::installation::Status::Retry(until);
    cold.host.kev.set(snapshot.clone(), retry(later));
    let failed = cold.host.model_command(&list).unwrap();
    assert_eq!(kev_entry(&failed)["failed"], true);
    assert_eq!(kev_entry(&failed)["state"], "available");
    assert_eq!(failed["selected"], before["selected"]);
    assert_eq!(failed["automatic"], before["automatic"]);
    cold.host.kev.set(snapshot, retry(Instant::now()));
    assert_eq!(cold.host.model_command(&list).unwrap(), before);
    // New cutoffs for the model in use need no process.
    let started = starts(&cold.root);
    let saved = cold
        .host
        .model_command(&json!({"action":"saveModel","activate":true,"model":KEV.id,
            "policy":before["policy"],"revision":before["selected"]["revision"]}))
        .unwrap();
    assert_eq!(saved["selected"]["inUse"], true);
    assert_eq!(starts(&cold.root), started);
    cold.end();
}

// A connection nothing answers on, with its own waiting reads. Only a claim is missing.
fn connection(host: &mut Host, reference: &str, name: &str, count: usize) -> Uuid {
    let saved = host
        .handle(
            &json!({"action":"save","fields":{"name":name,"host":"127.0.0.1",
            "port":1,"database":name,"user":"analyst","tls":"disable"},
            "password":Uuid::new_v4(),"readOnly":false,"confirmed":false}),
        )
        .unwrap()
        .finish(|_| panic!());
    let profile: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let revision = host.profiles.revision(profile).unwrap();
    let reads: Vec<_> = (0..count).map(|i| format!("SELECT {i}")).collect();
    let reads: Vec<_> = reads.iter().map(String::as_str).collect();
    submit_to(name, host, reference, true, &reads);
    host.access
        .mark_ready((profile, host.profiles.edit_id(profile).unwrap()));
    host.access.healthy(profile, revision);
    profile
}

fn two_connections(entry: &str, reads: [usize; 2]) -> (PathBuf, Host, [Uuid; 2]) {
    let root = private_root();
    let mut host = start_with_service(&root, entry);
    let reference = host.setup("codex-cli").unwrap()["reference"].clone();
    let reference = reference.as_str().unwrap();
    let ids = [("Billing", reads[0]), ("Stock", reads[1])]
        .map(|(name, count)| connection(&mut host, reference, name, count));
    (root, host, ids)
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn the_sidebar_remembers_only_a_saved_connection_across_launches() {
    let (root, mut host, [first, second]) = two_connections("gatekeeper-service", [0, 0]);
    let request = |host: &mut Host, body| host.handle(&body).unwrap().finish(|_| panic!());
    let selected =
        |host: &mut Host| request(host, json!({"action":"service"}))["lastConnection"].clone();
    let select = |id| json!({"action":"setLastConnection","profileId":id});
    host.service.as_mut().unwrap().calls.clear();
    assert!(selected(&mut host).is_null());
    assert!(request(&mut host, select(first)).is_null());
    let targets = host.profiles.targets();
    assert!(request(&mut host, select(second)).is_null());
    assert!(host.handle(&select(Uuid::new_v4())).is_err());
    let mut extra = select(first);
    extra["name"] = json!("Billing");
    assert!(host.handle(&extra).is_err());
    assert_eq!(selected(&mut host), json!(second));
    assert_eq!(host.profiles.targets(), targets);
    assert!(host.service.as_ref().unwrap().calls.is_empty());
    request(
        &mut host,
        json!({"action":"orderConnections","profileIds":[second,first]}),
    );
    let edit = host.profiles.edit_id(second).unwrap();
    let revision = host.profiles.revision(second).unwrap();
    let mut fields = host.profiles.current(second, revision).unwrap().fields;
    fields.name = "Warehouse".into();
    request(
        &mut host,
        json!({"action":"save","editId":edit,"fields":fields,"readOnly":false,"confirmed":false}),
    );
    shutdown(host);

    let mut host = start(&root);
    let rows = request(&mut host, json!({"action":"profiles"}));
    assert_eq!(rows[0]["profileId"], json!(first));
    assert_eq!(rows[1]["name"], "Warehouse");
    assert_eq!(rows[1]["railPosition"], 0);
    assert_eq!(selected(&mut host), rows[1]["profileId"]);
    assert!(host.access.ready().next().is_none());
    request(
        &mut host,
        json!({"action":"remove","editId":rows[1]["editId"]}),
    );
    assert!(selected(&mut host).is_null());
    let mut registry = host.profiles.registry().clone();
    registry.last_connection = json!({"invalid":first});
    host.profiles.save_registry(registry).unwrap();
    shutdown(host);
    let mut host = start(&root);
    assert!(selected(&mut host).is_null());
    assert_eq!(host.profiles.targets()[0]["profileId"], json!(first));
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

// The statements each connection has in the window, oldest first.
fn shown(host: &Host, ids: [Uuid; 2]) -> [Vec<String>; 2] {
    ids.map(|id| {
        let mut cards = host.reviews.snapshot();
        cards.retain(|v| v["profileId"] == json!(id));
        cards.sort_by_key(|v| v["createdAt"].as_u64());
        cards
            .iter()
            .map(|v| v["sql"].as_str().unwrap().into())
            .collect()
    })
}

// Ends when no request waits for a turn, or the window is full.
fn take_all(host: &mut Host) {
    host.update_reviews(true).unwrap();
    take_rest(host);
}

// Even a claim that finds nothing can use up a turn. The supervisor then starts the next at once.
fn take_rest(host: &mut Host) {
    while host.claimable() {
        host.update_reviews(false).unwrap();
    }
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn requests_sent_together_come_a_few_at_a_time_and_in_turn() {
    let (root, mut host, ids) = two_connections("gatekeeper-service", [9, 1]);
    let turn = host.update_reviews(true).unwrap();
    // The lock is free again after a few calls.
    assert!(turn.changed && host.claimable());
    assert!(host.reviews.waiting().len() <= 4);
    while shown(&host, ids)[0].len() < 2 {
        assert!(host.claimable());
        host.update_reviews(false).unwrap();
    }
    // One request of each connection comes before a second one of the first.
    let [billing, stock] = shown(&host, ids);
    assert_eq!(stock, ["SELECT 0"]);
    assert_eq!(billing[..2], ["SELECT 0", "SELECT 1"]);
    // A Stop, a click or a withdrawal takes the lock here.
    let stocked = host.reviews.waiting();
    let (reference, ..) = stocked
        .iter()
        .find(|(_, bound, _)| bound["profileId"] == json!(ids[1]))
        .unwrap();
    host.review_command(&json!({"action":"review","reference":reference,"decision":"reject"}))
        .unwrap();
    take_all(&mut host);
    let [billing, stock] = shown(&host, ids);
    assert_eq!(billing.len(), 9);
    assert!(stock.is_empty());
    // A look that finds nothing ends too.
    take_all(&mut host);
    assert_eq!(shown(&host, ids), [billing, stock]);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_withdrawal_between_two_turns_leaves_the_rest_unclaimed() {
    let (root, mut host, ids) = two_connections("gatekeeper-service", [9, 0]);
    host.update_reviews(true).unwrap();
    assert!(host.claimable());
    let grant = host.grants().unwrap()[0]["generation"].clone();
    host.access_command(&json!({"action":"withdraw","id":grant}))
        .unwrap()
        .unwrap();
    take_all(&mut host);
    assert!(shown(&host, ids)[0].is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_full_window_gives_its_free_places_in_turn() {
    let (root, mut host, ids) = two_connections("gatekeeper-service", [12, 12]);
    take_all(&mut host);
    assert_eq!(shown(&host, ids).map(|sql| sql.len()), [10, 10]);
    // Both free places come from the same connection, and each connection gets one.
    for _ in 0..2 {
        let waiting = host.reviews.waiting();
        let (reference, ..) = waiting
            .iter()
            .find(|(_, bound, _)| bound["profileId"] == json!(ids[0]))
            .unwrap();
        host.review_command(&json!({"action":"review","reference":reference,"decision":"reject"}))
            .unwrap();
        take_all(&mut host);
    }
    assert_eq!(shown(&host, ids).map(|sql| sql.len()), [9, 11]);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn sixteen_checks_start_together_and_the_next_ones_one_at_a_time() {
    let mut cold = Cold::new();
    let ids = ["Stock", "Archive"].map(|name| connection(&mut cold.host, &cold.reference, name, 9));
    let total = |host: &Host| shown(host, ids).iter().map(Vec::len).sum::<usize>();
    let pace = Duration::from_millis(450);
    // The read that `Cold` starts with is a check too.
    std::thread::sleep(pace);
    let start = Instant::now();
    let late = || (start.elapsed().as_millis() / pace.as_millis()) as usize;
    take_all(&mut cold.host);
    let first = total(&cold.host);
    assert!((16..=16 + late()).contains(&first));
    // Refusing them all ends their checks, and gives no place back before its time.
    for (reference, ..) in cold.host.reviews.waiting() {
        cold.host
            .review_command(&json!({"action":"review","reference":reference,"decision":"reject"}))
            .unwrap();
    }
    take_all(&mut cold.host);
    assert!(first + total(&cold.host) <= 16 + late());
    while first + total(&cold.host) < 18 {
        assert!(start.elapsed() < Duration::from_secs(5));
        // Nothing else brings the host back to the ones that wait.
        cold.host.look = Instant::now() + Duration::from_secs(3600);
        assert!(cold.host.pause() <= pace);
        cold.host.turn();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(start.elapsed() >= 2 * pace);
    cold.end();
}

// The turn that follows what the service said, without waiting for the host's own clock.
fn told(host: &mut Host) -> Turn {
    let until = Instant::now() + Duration::from_secs(1);
    loop {
        host.bell
            .wait(&host.sources(), host.pause().min(Duration::from_secs(1)));
        let turn = host.turn();
        if turn.changed {
            return turn;
        }
        assert!(Instant::now() < until, "nobody told the host");
    }
}

// Until the host has nothing left to do. It then looks by itself in an hour.
fn settle(host: &mut Host) {
    let until = Instant::now() + Duration::from_secs(5);
    while host.turn().changed || host.pause() < NET / 2 {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    host.look = Instant::now() + Duration::from_secs(3600);
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_request_wakes_the_host_and_a_lost_notice_only_delays_it() {
    let (root, mut host, ids) = two_connections("gatekeeper-service", [0, 0]);
    settle(&mut host);
    let reference = host.profiles.registry().registrations.keys().next();
    let reference = reference.unwrap().clone();
    submit_to("Billing", &mut host, &reference, true, &["SELECT 1"]);
    let turn = told(&mut host);
    assert!(turn.changed && turn.attention.unwrap()["count"] == 1);
    take_rest(&mut host);
    assert_eq!(shown(&host, ids)[0], ["SELECT 1"]);
    // The next notice is read and thrown away, as if it never came.
    settle(&mut host);
    submit_to("Billing", &mut host, &reference, true, &["SELECT 2"]);
    host.bell.wait(&host.sources(), Duration::from_secs(5));
    assert!(host.service.as_mut().unwrap().noticed().unwrap());
    host.bell.clear();
    host.look = Instant::now() + Duration::from_secs(3600);
    host.turn();
    assert_eq!(shown(&host, ids)[0].len(), 1);
    // Its own clock finds the request.
    host.look = Instant::now();
    host.turn();
    take_rest(&mut host);
    assert_eq!(shown(&host, ids)[0].len(), 2);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn the_host_never_wakes_itself_through_what_it_writes() {
    let (root, mut host, _) = two_connections("gatekeeper-service", [3, 0]);
    settle(&mut host);
    for _ in 0..5 {
        // A look renews the leases, and the window reads the state. Both write or read rows.
        host.look = Instant::now();
        assert!(!host.turn().changed);
        received(&mut host, |_| true).unwrap();
    }
    host.bell.clear();
    let at = Instant::now();
    host.bell.wait(&host.sources(), Duration::from_millis(300));
    assert!(at.elapsed() >= Duration::from_millis(300));
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_change_waits_for_a_new_check_after_a_pause() {
    let (root, mut host, [id, _]) = two_connections("gatekeeper-service", [0, 0]);
    let revision = host.profiles.revision(id).unwrap();
    received(&mut host, |_| true);
    assert!(host.can_write(id, revision));
    // The window is gone, and nothing on this connection can run alone.
    host.access.unwatch();
    host.refresh().unwrap();
    assert!(!host.can_write(id, revision));
    host.bell.clear();
    // A hidden window that reads for itself is still gone.
    let hidden = json!({"action":"accesses","hidden":true});
    host.handle(&hidden).unwrap();
    assert!(!host.bell.clear());
    assert!(!host.can_write(id, revision));
    let state = json!({"action":"accesses"});
    let shown = host.handle(&state).unwrap().finish(|_| panic!());
    let modes = shown["modes"].as_array().unwrap();
    let mode = modes.iter().find(|m| m["profileId"] == json!(id)).unwrap();
    assert!(mode["checking"] == true && mode["databaseReadOnly"].is_null());
    // Someone looks again, so the host checks at once. A failure proves nothing.
    assert!(host.bell.clear());
    host.finish_probe(id, Err(()));
    assert!(!host.can_write(id, revision));
    host.finish_probe(id, Ok(json!({"readOnly":false})));
    assert!(host.can_write(id, revision));
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_change_waits_for_a_new_check_after_the_host_lapsed() {
    let (root, mut host, [id, _]) = two_connections("gatekeeper-service", [0, 0]);
    let revision = host.profiles.revision(id).unwrap();
    received(&mut host, |_| true);
    assert!(host.can_write(id, revision));
    let live = host.service.as_mut().unwrap().lapse();
    host.maintain().unwrap();
    assert!(!host.can_write(id, revision));
    host.finish_probe(id, Ok(json!({"readOnly":false})));
    assert!(host.can_write(id, revision));
    drop(live);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn an_agent_that_never_pauses_leaves_the_host_time_for_a_person() {
    let (root, mut host, _) = two_connections("gatekeeper-service", [0, 0]);
    settle(&mut host);
    std::thread::sleep(GAP);
    host.heard = true;
    assert!(host.turn().looked);
    // Told again at once, it waits, and comes back by itself.
    host.look = Instant::now() + Duration::from_secs(3600);
    host.heard = true;
    host.looked = Instant::now();
    let turn = host.turn();
    assert!(!turn.looked && !turn.changed);
    assert!(host.pause() <= GAP);
    // A person does not wait.
    host.wake();
    host.looked = Instant::now();
    let turn = host.turn();
    assert!(turn.looked && turn.changed);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

// Everything after the claim, the load of the model apart, comes from a ring.
#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn auto_mode_approves_a_read_without_waiting_for_a_clock() {
    let mut cold = Cold::new();
    cold.submit("SELECT 1");
    cold.release();
    let until = Instant::now() + Duration::from_secs(10);
    while cold.view("SELECT 1").unwrap()["automatic"].is_null() {
        assert!(Instant::now() < until, "never approved");
        cold.host.look = Instant::now() + Duration::from_secs(3600);
        let pause = cold.host.pause().min(Duration::from_secs(1));
        cold.host.bell.wait(&cold.host.sources(), pause);
        cold.host.turn();
    }
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_cloud_review_starts_at_its_own_claim() {
    let (root, mut host, _) = two_connections("test-service", [1, 1]);
    let catalog = host.model_command(&json!({"action":"models"})).unwrap();
    host.model_command(&json!({"action":"saveModel","activate":true,
        "model":catalog["available"][0]["id"],"key":Uuid::new_v4(),"policy":catalog["policy"]}))
        .unwrap();
    // A renewal brings verdicts too, so none may fall due before each check has been seen.
    host.maintain().unwrap();
    host.service.as_mut().unwrap().calls.clear();
    // Each connection has its own check, and a change to one ends only that one.
    let ids: Vec<_> = host.profiles.targets().as_array().unwrap().to_vec();
    let row =
        |host: &mut Host, target: &Value| received(host, |r| r["profileId"] == target["profileId"]);
    let cloud = &catalog["available"][0];
    let judge = json!({"model":cloud["id"],"name":cloud["name"],"automatic":false});
    // A check shows until its verdict, which any look can bring. The turn that claims a read
    // cannot bring it, so each check shows at least once.
    let judged = |row: &Value| {
        let done = !row["decision"].is_null();
        let shown = if done { Value::Null } else { judge.clone() };
        assert_eq!(row["judging"], shown);
        done
    };
    let mut checking = [false; 2];
    let mut look = true;
    while look || host.claimable() {
        host.update_reviews(look).unwrap();
        look = false;
        for (seen, target) in checking.iter_mut().zip(&ids) {
            *seen |= row(&mut host, target).is_some_and(|row| !judged(&row));
        }
    }
    assert_eq!(checking, [true; 2]);
    let edit = serde_json::from_value(ids[0]["profileId"].clone()).unwrap();
    let edit = host.profiles.edit_id(edit);
    let body = json!({"action":"save","editId":edit,"fields":{"name":ids[0]["name"],
        "host":"127.0.0.1","port":1,"database":"other","user":"analyst","tls":"disable"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":true});
    host.handle(&body).unwrap();
    let changed = row(&mut host, &ids[0]).unwrap();
    assert!(changed["judging"].is_null() && changed["decision"].is_null());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !judged(&row(&mut host, &ids[1]).unwrap()) {
        assert!(Instant::now() < deadline, "no outcome");
        host.update_reviews(true).unwrap();
        std::thread::sleep(Duration::from_millis(20));
    }
    // Each review was asked for once, by its own claim. Later looks add claims that find nothing,
    // and how many depends on when the inspections end.
    let mut calls = host.service.as_ref().unwrap().calls.clone();
    calls.retain(|call| call == "claim" || call == "evaluate");
    while calls.last().is_some_and(|call| call == "claim") {
        calls.pop();
    }
    assert_eq!(calls, ["claim", "evaluate", "claim", "evaluate"]);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn an_agent_covered_by_auto_mode_wakes_the_model_before_it_reads() {
    let mut cold = Cold::new();
    cold.release();
    cold.host.attention(vec![]);
    std::thread::sleep(Duration::from_millis(200));
    assert!(cold.host.kev.pid().is_none());
    let mut relay = Command::new(&cold.host.relay)
        .env_clear()
        .current_dir(&cold.root)
        .args(["--access", &cold.reference])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let input = relay.stdin.as_mut().unwrap();
    let start = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2025-11-25","capabilities":{},
        "clientInfo":{"name":"example","version":"1"}}});
    writeln!(input, "{start}").unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut reply = libc::pollfd {
        fd: relay.stdout.as_ref().unwrap().as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // The host hands over the access on a tick, so the reply needs a few of them.
    while unsafe { libc::poll(&mut reply, 1, 20) } <= 0 {
        assert!(Instant::now() < deadline);
        cold.host.tick().unwrap();
    }
    let ready = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    writeln!(input, "{ready}").unwrap();
    while cold.host.kev.pid().is_none() {
        assert!(Instant::now() < deadline);
        cold.host.tick().unwrap();
        cold.host.attention(vec![]);
        std::thread::sleep(Duration::from_millis(20));
    }
    // Nothing new happened since, so the model may leave after its idle time.
    cold.host.kev.stop_now();
    cold.host.attention(vec![]);
    std::thread::sleep(Duration::from_millis(200));
    assert!(cold.host.kev.pid().is_none());
    drop(relay.stdin.take());
    relay.wait().unwrap();
    cold.end();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn replacing_a_missing_or_rejected_installation_requires_new_consent() {
    let root = private_root();
    let mut host = start_with_service(&root, "test-service");
    let list = json!({"action":"models"});
    let catalog = host.model_command(&list).unwrap();
    assert!(
        kev_entry(&catalog)["defaults"]
            .as_object()
            .unwrap()
            .values()
            .all(|cutoff| *cutoff == 0)
    );
    let revision = Uuid::new_v4();
    let mut restored = host.profiles.registry().clone();
    restored.selection = Some(
        serde_json::from_value(json!({"model":KEV.id,
        "revision":revision,"policy":catalog["policy"],"no_credential":true,"key":""}))
        .unwrap(),
    );
    host.profiles.save_registry(restored).unwrap();
    let missing = host.model_command(&list).unwrap();
    assert_eq!(kev_entry(&missing)["state"], "download");
    assert!(host.profiles.registry().selection.is_none());
    assert_ne!(missing["selected"]["revision"], json!(revision));

    host.model_command(&json!({"action":"downloadModel","model":KEV.id,
        "revision":missing["selected"]["revision"]}))
        .unwrap();
    let ready = wait_for_kev(&mut host);
    assert_eq!(ready["selected"]["inUse"], false);
    let mut activate = json!({"action":"saveModel","activate":true,"model":KEV.id,
        "policy":catalog["policy"],"revision":revision});
    assert!(host.model_command(&activate).is_err());
    activate["revision"] = ready["selected"]["revision"].clone();
    let snapshot = KEV.current(&host.kev.store).unwrap();
    let [folder, _] = KEV.folders(&host.kev.store, snapshot.generation.id);
    let moved = root.join("moved");
    let question = b"{\"id\":1,\"score\":true,\"state\":{\"sql\":\"SELECT 1\"}}\n";
    enum Restore {
        AfterTick,
        BeforeTick,
        BeforeQuit,
        AfterQuit,
    }
    use Restore::*;
    for restore in [AfterTick, BeforeTick, BeforeQuit, AfterQuit] {
        check_kev(&mut host);
        let active = host.model_command(&activate).unwrap();
        assert_eq!(active["selected"]["inUse"], true);
        let model = serde_json::from_value(active["selected"]["revision"].clone()).unwrap();
        host.armed.insert(
            Uuid::new_v4(),
            automatic::Activation {
                destination: Uuid::new_v4(),
                token: Uuid::new_v4(),
                model,
            },
        );
        assert!(host.kev.intact());
        fs::rename(&folder, &moved).unwrap();
        if matches!(restore, AfterTick) {
            host.tick().unwrap();
        } else {
            let mut answer = Vec::new();
            host.kev.serve(&question[..], &mut answer).unwrap();
            assert_eq!(answer, b"{\"id\":1,\"value\":null}\n");
        }
        if !matches!(restore, AfterQuit) {
            fs::rename(&moved, &folder).unwrap();
        }
        if matches!(restore, BeforeQuit | AfterQuit) {
            shutdown(host);
            if matches!(restore, AfterQuit) {
                fs::rename(&moved, &folder).unwrap();
            }
            host = start_with_service(&root, "test-service");
        } else {
            host.tick().unwrap();
        }
        assert!(host.armed.is_empty());
        assert!(host.profiles.registry().selection.is_none());
        assert!(
            host.model_command(&json!({"action":"saveModel","activate":true,
            "model":KEV.id,"policy":catalog["policy"],"revision":model}))
                .is_err()
        );
        activate["revision"] = host.model_command(&list).unwrap()["selected"]["revision"].clone();
    }
    // Damaged weights are found by the first load, never used and never downloaded again.
    check_kev(&mut host);
    host.model_command(&activate).unwrap();
    shutdown(host);
    fs::write(folder.join("head.pt"), b"xyz").unwrap();
    let mut host = start_with_service(&root, "test-service");
    host.kev.warm();
    let deadline = Instant::now() + Duration::from_secs(5);
    while host.profiles.registry().selection.is_some() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(20));
        host.tick().unwrap();
    }
    let failed = host.model_command(&list).unwrap();
    assert_eq!(kev_entry(&failed)["state"], "unavailable");
    assert_eq!(kev_entry(&failed)["failed"], true);
    assert_eq!(failed["selected"]["inUse"], false);
    assert!(host.download.is_none() && host.kev.pid().is_none());
    host.model_command(&json!({"action":"removeModel","model":KEV.id,
        "revision":failed["selected"]["revision"]}))
        .unwrap();
    assert!(!folder.exists());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn switching_models_keeps_keys_private_and_never_activates_a_missing_file() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let list = json!({"action":"models"});
    let catalog = host.model_command(&list).unwrap();
    let cloud = &catalog["available"][0]["id"];
    let second = &catalog["available"][1]["id"];
    let policy = &catalog["policy"];
    let key = Uuid::new_v4().to_string();
    let other = Uuid::new_v4().to_string();
    let first = host
        .model_command(&json!({"action":"saveModel","activate":true,
        "model":cloud,"key":key,"policy":policy}))
        .unwrap();
    let saved = host
        .model_command(&json!({"action":"saveModel","activate":false,
        "model":second,"key":other,"policy":policy}))
        .unwrap();
    assert_eq!(saved["selected"], first["selected"]);
    assert_eq!(saved["saved"][0]["inUse"], false);
    assert!(
        host.model_command(&json!({"action":"saveModel","activate":true,
        "model":second,"policy":policy,"revision":first["selected"]["revision"]}))
            .is_err()
    );
    let active = host
        .model_command(&json!({"action":"saveModel","activate":true,
        "model":second,"policy":policy,"revision":saved["saved"][0]["revision"]}))
        .unwrap();
    assert_eq!(active["selected"]["model"], *second);
    assert_eq!(active["saved"][0]["model"], *cloud);
    assert!(!active.to_string().contains(&key));
    assert!(!active.to_string().contains(&other));
    assert!(
        host.model_command(&json!({"action":"saveModel","activate":true,
        "model":KEV.id,"policy":policy}))
            .is_err()
    );
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.model_command(&list).unwrap(), active);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn credentials_stay_in_the_vault_and_auto_mode_tracks_the_destination() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let load = json!({"action":"models"});
    let models = host.model_command(&load).unwrap();
    let model = &models["available"][0]["id"];
    assert!(model.is_string());
    let key = Uuid::new_v4().to_string();
    let mut request = json!({"action":"saveModel","activate":false,"model":model,"key":key,"policy":models["policy"]});
    for (field, bad) in [
        ("model", json!("unknown")),
        ("policy", json!("old")),
        ("thresholds", json!({})),
        ("key", json!("\r\n")),
        ("endpoint", json!("other")),
    ] {
        let mut invalid = request.clone();
        invalid[field] = bad;
        assert!(host.model_command(&invalid).is_err());
    }
    let pending = host.model_command(&request).unwrap();
    assert_eq!(pending["selected"]["inUse"], false);
    assert_eq!(pending["selected"]["hasKey"], true);
    assert!(host.profiles.registry().selection.is_none());
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.model_command(&load).unwrap(), pending);
    assert!(host.profiles.registry().selection.is_none());
    request["revision"] = pending["selected"]["revision"].clone();
    request["activate"] = json!(true);
    request.as_object_mut().unwrap().remove("key");
    let saved = host.model_command(&request).unwrap();
    assert_eq!(saved["selected"]["inUse"], true);
    assert_eq!(saved["selected"]["hasKey"], true);
    assert!(!saved.to_string().contains(&key));
    assert!(host.model_command(&request).is_err());
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.model_command(&load).unwrap(), saved);
    let mut draft = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":5432,"database":"ledger","user":"analyst","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let first = host.handle(&draft).unwrap().finish(|_| panic!());
    let profile = &first["profiles"][0];
    let id = serde_json::from_value(profile["profileId"].clone()).unwrap();
    assert!(profile["settings"].get("suggestions").is_none());
    let mut arm = json!({"action":"autoMode","profileId":id,"destinationRevision":profile["destinationRevision"],"revision":saved["selected"]["revision"],"enabled":true});
    let original = host.profiles.registry().clone();
    for (field, invalid) in [
        ("policy", json!("old")),
        ("thresholds", json!({})),
        ("model", json!("removed")),
    ] {
        let mut stale = original.clone();
        let mut selection = serde_json::to_value(&stale.selection).unwrap();
        selection[field] = invalid;
        stale.selection = serde_json::from_value(selection).unwrap();
        host.profiles.save_registry(stale).unwrap();
        let description = host.model_command(&load).unwrap();
        assert_eq!(description["selected"]["needsUpdate"], true);
        assert!(description["selected"]["thresholds"].is_null());
        assert!(host.handle(&arm).is_err());
        assert!(host.armed.is_empty());
    }
    host.profiles.save_registry(original).unwrap();
    host.handle(&arm).unwrap();
    let token = host.armed[&id].token;
    let mut other = json!({"action":"saveModel","activate":false,
        "model":models["available"][1]["id"],"policy":models["policy"]});
    for key in [
        Uuid::new_v4().to_string(),
        Uuid::new_v4().to_string(),
        String::new(),
    ] {
        other["key"] = json!(key);
        let result = host.model_command(&other).unwrap();
        assert_eq!(result["selected"], saved["selected"]);
        assert_eq!(result["saved"][0]["hasKey"], !key.is_empty());
        assert_eq!(host.armed[&id].token, token);
        other["revision"] = result["saved"][0]["revision"].clone();
    }
    host.restart().unwrap();
    assert_eq!(host.armed[&id].token, token);
    process::check_interruptions(&mut host);
    arm["enabled"] = json!(false);
    assert_eq!(host.handle(&arm).unwrap().finish(|_| panic!()), false);
    host.restart().unwrap();
    assert!(host.armed.is_empty());
    arm["enabled"] = json!(true);
    host.handle(&arm).unwrap();
    request["revision"] = saved["selected"]["revision"].clone();
    request["thresholds"] = models["available"][0]["defaults"].clone();
    request.as_object_mut().unwrap().remove("key");
    let updated = host.model_command(&request).unwrap();
    assert_eq!(updated["selected"]["hasKey"], true);
    assert!(host.armed.is_empty());
    assert!(host.handle(&arm).is_err());
    arm["revision"] = updated["selected"]["revision"].clone();
    host.handle(&arm).unwrap();
    shutdown(host);
    let mut host = start(&root);
    assert!(host.armed.is_empty());
    host.handle(&arm).unwrap();
    draft["editId"] = profile["editId"].clone();
    draft["fields"]["database"] = json!("changed");
    host.handle(&draft).unwrap();
    assert!(host.armed.is_empty());
    assert!(host.handle(&arm).is_err());
    arm["destinationRevision"] = json!(host.profiles.revision(id).unwrap());
    host.handle(&arm).unwrap();
    request["revision"] = updated["selected"]["revision"].clone();
    request["key"] = json!(Uuid::new_v4());
    let replaced = host.model_command(&request).unwrap();
    assert!(host.armed.is_empty());
    assert!(host.handle(&arm).is_err());
    arm["revision"] = replaced["selected"]["revision"].clone();
    host.handle(&arm).unwrap();
    request["revision"] = arm["revision"].clone();
    request["key"] = json!("");
    assert!(host.model_command(&request).is_err());
    request["activate"] = json!(false);
    assert_eq!(
        host.model_command(&request).unwrap()["selected"]["hasKey"],
        false
    );
    assert!(host.armed.is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses Unix sockets"]
fn waits_for_a_reference_written_after_accept() {
    let path = std::env::temp_dir().join(format!("{}.sock", Uuid::new_v4().simple()));
    let listener = UnixListener::bind(&path).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut relay = UnixStream::connect(&path).unwrap();
    let (stream, _) = listener.accept().unwrap();
    let late = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        writeln!(relay, "reference").unwrap();
        relay
    });
    assert_eq!(read_reference(&stream), Ok("reference".to_owned()));
    drop(late.join());
    fs::remove_file(path).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn ask_grants_follow_native_sends_and_never_provision_a_relay() {
    let (root, mut host, [profile, other]) = two_connections("gatekeeper-service", [0, 0]);
    let revision = host.profiles.revision(profile).unwrap();
    let conversation = Uuid::new_v4();
    let agent = "codex-cli";
    assert!(
        host.grant_ask(agent, profile, Uuid::new_v4(), conversation, Some(true))
            .is_err()
    );
    assert!(
        host.handle(&json!({"action":"grantAsk","profileId":profile}))
            .is_err()
    );
    let (id, generation) = host
        .grant_ask(agent, profile, revision, conversation, Some(true))
        .unwrap();
    assert_eq!(host.grants().unwrap().len(), 1);
    let access = &host.profiles.registry().registrations["ask:codex-cli"];
    assert!(access.ask && access.secret.is_none());
    assert!(
        serde_json::to_value(access)
            .unwrap()
            .get("secret")
            .is_none()
    );
    assert_eq!(access.name(), "Codex CLI in Ask");
    let relay = host
        .profiles
        .registry()
        .registrations
        .values()
        .find(|r| !r.ask)
        .unwrap();
    assert_eq!(relay.name(), "Codex CLI");
    assert_ne!(relay.id, id);
    let other_revision = host.profiles.revision(other).unwrap();
    assert!(
        host.grant_ask(agent, other, other_revision, conversation, Some(true))
            .is_err()
    );
    assert_eq!(host.grants().unwrap().len(), 1);
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(
        host.grant_ask(agent, profile, revision, conversation, Some(true))
            .unwrap(),
        (id, generation)
    );
    host.handle(&json!({"action":"withdraw","id":generation}))
        .unwrap();
    assert!(host.grants().unwrap().is_empty());
    let (again, next) = host
        .grant_ask(agent, profile, revision, conversation, Some(true))
        .unwrap();
    assert_eq!(again, id);
    assert_ne!(next, generation);
    host.handle(&json!({"action":"revoke","id":id})).unwrap();
    assert!(host.grants().unwrap().is_empty());
    assert_ne!(
        host.grant_ask(agent, profile, revision, conversation, Some(true))
            .unwrap()
            .0,
        id
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn relay_setup_and_relaunch() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let stale = host.setup("claude-code").unwrap();
    let settings = host.setup("codex-cli").unwrap();
    assert!(host.profiles.registry().registrations.is_empty());
    let reference = settings["reference"].as_str().unwrap();
    let mut wrong = UnixStream::connect(host.sockets.join("access.sock")).unwrap();
    writeln!(wrong, "{reference}").unwrap();
    let (stream, _) = host.listener.as_ref().unwrap().socket.accept().unwrap();
    assert!(host.provision(stream).is_err());
    attach(&mut host, stale["reference"].as_str().unwrap(), false);
    attach(&mut host, reference, true);
    let registry = host.profiles.registry().clone();
    assert_eq!(registry.registrations.len(), 1);
    let id = registry.registrations[reference].id;
    process::check_interruptions(&mut host);
    shutdown(host);
    let mut host = start(&root);
    attach(&mut host, reference, true);
    assert_eq!(host.profiles.registry().registrations[reference].id, id);
    assert!(host.profiles.registry().public == registry.public);
    let other = host.setup("other").unwrap();
    attach(&mut host, other["reference"].as_str().unwrap(), true);
    assert_eq!(host.profiles.registry().numbers["other"], 1);
    let next = host.setup("codex-cli").unwrap();
    attach(&mut host, next["reference"].as_str().unwrap(), true);
    let mut registry = host.profiles.registry().clone();
    assert_eq!(registry.numbers["codex-cli"], 2);
    registry.revoking.insert(id);
    host.profiles.save_registry(registry.clone()).unwrap();
    host.restart().unwrap();
    attach(&mut host, reference, false);
    registry.public = Some([0; 32]);
    host.profiles.save_registry(registry).unwrap();
    assert!(host.restart().is_err());
    assert_eq!(host.status()["state"], "unavailable");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn shutdown_removes_only_its_own_sockets_even_with_duplicate_descriptors() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let host = start(&root);
    let sockets = host.sockets.clone();
    let _duplicate = host.reopen.as_ref().unwrap().socket.try_clone().unwrap();
    let access = sockets.join("access.sock");
    fs::remove_file(&access).unwrap();
    let replacement = UnixListener::bind(&access).unwrap();
    fs::set_permissions(&access, fs::Permissions::from_mode(0o600)).unwrap();
    drop(host);
    assert!(!sockets.join("show.sock").exists());
    assert!(UnixStream::connect(&access).is_ok());
    drop(replacement);
    fs::remove_file(access).unwrap();
    fs::remove_dir(sockets).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn updates_and_destination_changes_wait_for_a_running_read() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let body = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":5432,"database":"ledger","user":"analyst","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let saved = host.handle(&body).unwrap().finish(|_| panic!());
    let profile = serde_json::from_value(saved["profileId"].clone()).unwrap();
    host.reviews = review::Reviews::with_read(profile);
    let edit = &saved["profiles"][0]["editId"];
    let mut change = body.clone();
    change["editId"] = edit.clone();
    change["fields"]["database"] = json!("elsewhere");
    let session = Uuid::new_v4();
    host.editor_steps(
        Some(session),
        Some(serde_json::from_value(edit.clone()).unwrap()),
    )
    .unwrap();
    let busy = |reply: Result<Response, ()>| {
        assert_eq!(reply.unwrap().finish(|_| panic!()), json!({"running":true}));
    };
    busy(host.handle(&change));
    busy(host.local_edit(session, &change, &json!([]), None));
    busy(host.handle(&json!({"action":"remove","editId":edit})));
    change["fields"] = body["fields"].clone();
    busy(host.local_edit(
        session,
        &change,
        &json!([{"line":"other","keep":false}]),
        None,
    ));
    let reply = host
        .handle(&json!({"action":"saveTag","color":"Sky","name":"Dev"}))
        .unwrap()
        .finish(|_| panic!());
    change["tagId"] = reply["id"].clone();
    let updated = host.handle(&change).unwrap().finish(|_| panic!());
    assert_eq!(
        updated["profiles"][0]["destinationRevision"],
        saved["profiles"][0]["destinationRevision"]
    );
    assert_eq!(
        host.stop_for_update(false).unwrap(),
        Some(json!({"running":"Billing","tag":reply["tags"][0],"readOnly":true}))
    );
    assert!(host.service.is_some() && !host.failed);
    assert_eq!(host.status()["state"], "running");
    host.reviews = Default::default();
    // Without consent the service holds waiting requests; with none waiting it drains.
    assert_eq!(host.stop_for_update(false).unwrap(), None);
    assert!(host.service.is_none() && host.failed);
    assert!(!host.resume_after_update());
    assert_eq!(host.status()["state"], "running");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn quit_waits_for_the_installer_and_shuts_down_once() {
    use crate::update::{Replaced, replace};
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    // An installer that waits for the test, then succeeds or fails as told.
    let barrier = |host: Arc<Mutex<Host>>, outcome: Result<(), ()>| {
        let (entered, inside) = std::sync::mpsc::channel();
        let (release, finish) = std::sync::mpsc::channel::<()>();
        let installer = std::thread::spawn(move || {
            replace(
                &host,
                false,
                || true,
                || {
                    entered.send(()).unwrap();
                    finish.recv().unwrap();
                    outcome
                },
            )
        });
        inside.recv().unwrap();
        (installer, release)
    };
    let host = Arc::new(Mutex::new(start(&root)));
    let sockets = host.lock().unwrap().sockets.clone();
    let (installer, release) = barrier(host.clone(), Ok(()));
    {
        let mut host = host.lock().unwrap();
        assert_eq!(host.exit_requested(Some(0)), Exit::Wait);
        assert_eq!(host.exit_requested(None), Exit::Wait);
        assert!(!host.quit_now());
        assert!(host.stop_for_update(true).is_err());
        assert!(host.change_service("restart").is_err());
        assert!(!host.stopped && sockets.exists());
    }
    release.send(()).unwrap();
    assert_eq!(
        installer.join().unwrap(),
        Ok(Replaced::Installed { quit: true })
    );
    let mut host = Arc::into_inner(host).unwrap().into_inner().unwrap();
    assert_eq!(host.exit_requested(Some(0)), Exit::Proceed);
    assert!(host.stopped && !sockets.exists());
    drop(host);
    // A failed install with a quit waiting leaves without starting the service again.
    let host = Arc::new(Mutex::new(start(&root)));
    let (installer, release) = barrier(host.clone(), Err(()));
    assert_eq!(host.lock().unwrap().exit_requested(Some(0)), Exit::Wait);
    release.send(()).unwrap();
    assert_eq!(
        installer.join().unwrap(),
        Ok(Replaced::Failed { quit: true })
    );
    let mut host = Arc::into_inner(host).unwrap().into_inner().unwrap();
    assert!(host.service.is_none());
    assert_eq!(host.exit_requested(Some(0)), Exit::Proceed);
    drop(host);
    // Without a quit, a failed install brings the service back and quitting goes through.
    let host = Mutex::new(start(&root));
    assert_eq!(
        replace(&host, true, || true, || Err(())),
        Ok(Replaced::Failed { quit: false })
    );
    let mut host = host.into_inner().unwrap();
    assert_eq!(host.status()["state"], "running");
    assert_eq!(host.exit_requested(Some(i32::MAX)), Exit::Proceed);
    assert!(host.stopped);
    drop(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_release_withdrawn_before_the_drain_installs_nothing() {
    use crate::update::tests::{Release, archive, same_identifier};
    use crate::update::{Replaced, Updates, replace};
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    let updates = Updates::new(true, false);
    let started = updates.started();
    assert_eq!(
        crate::update::check(&updates, started, Ok(server.updater(&installed))),
        Ok(true)
    );
    let update = updates.begin().unwrap().unwrap();
    let staged = server.stage(update, &installed, same_identifier).unwrap();
    let staged = updates.stage(staged).unwrap();
    let host = Mutex::new(start(&root));
    let installed_called = std::sync::atomic::AtomicBool::new(false);
    let held = host.lock().unwrap();
    std::thread::scope(|scope| {
        let installer = scope.spawn(|| {
            replace(
                &host,
                true,
                || updates.commit(&staged),
                || {
                    installed_called.store(true, std::sync::atomic::Ordering::Release);
                    Ok(())
                },
            )
        });
        // While the host is busy, the release is pointed back and a check withdraws it.
        server.publish("1.4.0", &next, &server.sign(&next, "1.4.0"));
        let started = updates.started();
        let updater = Ok(server.updater(&installed));
        assert_eq!(crate::update::check(&updates, started, updater), Ok(false));
        drop(held);
        assert_eq!(installer.join().unwrap(), Ok(Replaced::Withdrawn));
    });
    assert!(!installed_called.load(std::sync::atomic::Ordering::Acquire));
    let mut host = host.into_inner().unwrap();
    assert!(host.service.is_some() && !host.failed);
    assert_eq!(host.status()["state"], "running");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_check_during_the_drain_decides_the_next_attempt() {
    use crate::update::tests::{Release, archive, same_identifier};
    use crate::update::{Replaced, Updates, check, replace};
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    let (signed, back, newer) = (
        server.sign(&next, "1.4.1"),
        server.sign(&next, "1.4.0"),
        server.sign(&next, "1.4.2"),
    );
    let updates = Updates::new(true, false);
    let host = Mutex::new(start(&root));
    let manifests = || {
        let requests = server.requests.lock().unwrap();
        requests.iter().filter(|p| *p == "/latest.json").count()
    };
    let stage = || {
        let updater = Ok(server.updater(&installed));
        assert_eq!(check(&updates, updates.started(), updater), Ok(true));
        assert!(updates.take_offer());
        let update = updates.begin().unwrap().unwrap();
        let staged = server.stage(update, &installed, same_identifier).unwrap();
        updates.stage(staged).unwrap()
    };
    server.publish("1.4.1", &next, &signed);
    let staged = stage();
    // A scheduled check is in flight, held at the endpoint, when the installer commits.
    server.gate.close();
    let started = updates.started();
    std::thread::scope(|scope| {
        let scheduled = scope.spawn(|| check(&updates, started, Ok(server.updater(&installed))));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while manifests() < 2 {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        let outcome = replace(
            &host,
            true,
            || updates.commit(&staged),
            || {
                // The release is pointed back during the drain, then the installer fails.
                server.publish("1.4.0", &next, &back);
                server.gate.open();
                assert_eq!(scheduled.join().unwrap(), Ok(false));
                Err(())
            },
        );
        assert_eq!(outcome, Ok(Replaced::Failed { quit: false }));
    });
    updates.end();
    // Try again or the confirmation cannot install the withdrawn bytes.
    assert!(!updates.take_offer());
    assert!(updates.begin().is_err());
    server.publish("1.4.1", &next, &signed);
    let staged = stage();
    let asked = manifests();
    let outcome = replace(
        &host,
        true,
        || updates.commit(&staged),
        || {
            // A check asked for during the drain fetches, and finds a newer release.
            server.publish("1.4.2", &next, &newer);
            let updater = Ok(server.updater(&installed));
            assert_eq!(check(&updates, updates.started(), updater), Ok(true));
            Err(())
        },
    );
    assert_eq!(outcome, Ok(Replaced::Failed { quit: false }));
    assert_eq!(manifests(), asked + 1);
    updates.end();
    // The retry offers and downloads the newer release, not the bytes staged before it.
    assert!(updates.take_offer());
    assert_eq!(updates.begin().unwrap().unwrap().version, "1.4.2");
    updates.end();
    let mut host = host.into_inner().unwrap();
    assert_eq!(host.status()["state"], "running");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_failed_install_can_be_tried_again() {
    use crate::update::tests::{Release, archive};
    use crate::update::{Updates, install};
    use tauri::Manager;
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    let app = server.app();
    app.manage(Updates::new(true, false));
    let updates = app.state::<Updates>();
    let updater = Ok(server.updater(&installed));
    assert_eq!(
        crate::update::check(&updates, updates.started(), updater),
        Ok(true)
    );
    let host = Mutex::new(start(&root));
    // The loopback archive is not one of this repository's releases, so each try fails
    // before the download, and the next try is let through.
    for _ in 0..2 {
        assert_eq!(
            install(app.handle(), &host, false),
            Ok(json!({"failed": "download"}))
        );
    }
    assert!(
        server
            .requests
            .lock()
            .unwrap()
            .iter()
            .all(|p| p == "/latest.json")
    );
    shutdown(host.into_inner().unwrap());
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_store_from_another_version_stays_unchanged_and_unavailable() {
    use std::os::unix::fs::OpenOptionsExt;
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    // A database header at version 99 with an empty schema: the service reads no further.
    let mut page = vec![0u8; 4096];
    page[..16].copy_from_slice(b"SQLite format 3\0");
    page[16..18].copy_from_slice(&4096u16.to_be_bytes());
    page[18..20].copy_from_slice(&[1, 1]);
    page[60..64].copy_from_slice(&99u32.to_be_bytes());
    page[100] = 0x0d;
    let store = root.join("app.sqlite");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&store)
        .unwrap()
        .write_all(&page)
        .unwrap();
    let mut host = start(&root);
    assert_eq!(host.status()["state"], "unavailable");
    assert_eq!(fs::read(&store).unwrap(), page);
    for side in ["-wal", "-shm", "-journal"] {
        assert!(!root.join(format!("app.sqlite{side}")).exists());
    }
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn service_lifecycle() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    assert_eq!(host.status()["state"], "running");
    host.exercise_login(2);
    assert_eq!(host.status()["state"], "permission");
    assert_eq!(
        host.change_service("permission").unwrap()["state"],
        "permission"
    );
    host.exercise_login(1);
    assert!(host.change_service("permission").is_err());
    let owner = host.service.as_ref().unwrap().authority();
    assert_eq!(host.change_service("retry").unwrap()["state"], "running");
    assert_eq!(host.service.as_ref().unwrap().authority(), owner);
    host.check_busy().unwrap();
    assert_eq!(host.status()["state"], "busy");
    let entry = std::mem::replace(&mut host.entry, root.join("missing"));
    assert!(host.change_service("restart").is_err());
    assert_eq!(host.status()["state"], "unavailable");
    host.entry = entry;
    assert_eq!(host.change_service("restart").unwrap()["state"], "running");
    let mut body = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":5432,"database":"ledger","user":"analyst","tls":"verify-full"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let saved = host.handle(&body).unwrap().finish(|_| panic!());
    let profile = Uuid::deserialize(&saved["profileId"]).unwrap();
    let revision = host.profiles.revision(profile).unwrap();
    host.activate(profile, revision, "analytics".into(), Some(false))
        .unwrap();
    let access = host.setup("claude-code").unwrap();
    attach_with_grant(
        &mut host,
        access["reference"].as_str().unwrap(),
        true,
        &["SELECT 1"],
    );
    let alternate = host.profiles.revision(profile).unwrap();
    host.activate(profile, alternate, "ledger".into(), None)
        .unwrap();
    assert!(host.grants().unwrap().is_empty());
    let edit = host.profiles.edit_id(profile).unwrap();
    body["editId"] = json!(edit);
    let editor = Uuid::new_v4();
    host.editor_steps(Some(editor), Some(edit)).unwrap();
    let warning = host
        .local_edit(
            editor,
            &body,
            &json!([{"line":"fixture","keep":false}]),
            None,
        )
        .unwrap()
        .finish(|_| panic!());
    assert_eq!(warning["warning"]["access"], true);
    host.exercise_login(-1);
    assert!(host.change_service("disable").is_err());
    assert!(host.service.is_none() && host.profiles.registry().disabled);
    models::check_offline_download(&mut host);
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.status()["askFirst"], false);
    assert!(host.status()["tabOrder"].is_null());
    for bad in [
        json!(false),
        json!(["Ask", "Ask", "Queue"]),
        json!(["Queue", "Ask", "Audit"]),
    ] {
        assert!(
            host.handle(&json!({"action":"setTabOrder","order":bad}))
                .is_err()
        );
    }
    let order = json!(["Schema", "Queue", "Ask"]);
    host.handle(&json!({"action":"setTabOrder","order":order}))
        .unwrap();
    assert_eq!(host.status()["askFirst"], false);
    host.handle(&json!({"action":"setFirstTab","ask":true}))
        .unwrap();
    assert!(host.service.is_none() && host.listener.is_none());
    assert!(Launch::acquire(&root).is_err());
    assert!(Host::show_existing(&root));
    host.reopen.as_ref().unwrap().socket.accept().unwrap();
    assert_eq!(host.status()["state"], "stopped");
    assert_eq!(host.status()["askFirst"], true);
    assert_eq!(host.status()["tabOrder"], order);
    let edit = host.profiles.edit_id(profile).unwrap();
    body["editId"] = json!(edit);
    let session = Uuid::new_v4();
    assert_eq!(
        host.editor_steps(Some(session), Some(edit)).unwrap(),
        json!([])
    );
    let rows = json!([{"line":"fixture","keep":false}]);
    assert!(host.local_edit(Uuid::new_v4(), &body, &rows, None).is_err());
    let mut registry = host.profiles.registry().clone();
    let known = registry.offline_grants.take();
    assert!(known.as_ref().unwrap().contains(&alternate));
    assert!(!known.as_ref().unwrap().contains(&revision));
    host.profiles.save_registry(registry.clone()).unwrap();
    assert!(host.local_edit(session, &body, &rows, None).is_err());
    registry.offline_grants = known;
    host.profiles.save_registry(registry).unwrap();
    let warning = host
        .local_edit(session, &body, &rows, None)
        .unwrap()
        .finish(|_| panic!());
    assert_eq!(
        warning["warning"],
        json!({"access":true,"pending":false,"name":"Billing (read-only)"})
    );
    let changed = host
        .local_edit(session, &body, &rows, Some(&warning["warning"]))
        .unwrap()
        .finish(|_| panic!());
    assert_ne!(
        saved["profiles"][0]["destinationRevision"],
        changed["profiles"][0]["destinationRevision"]
    );
    assert!(host.service.is_none() && host.access.draft.is_none());
    host.exercise_login(-1);
    assert_eq!(host.change_service("restart").unwrap()["state"], "login");
    assert!(host.service.is_some());
    host.grants().unwrap();
    host.exercise_login(0);
    host.restart().unwrap();
    assert_eq!(host.status()["state"], "login");
    let access = host.setup("codex-cli").unwrap();
    let reference = access["reference"].as_str().unwrap();
    attach(&mut host, reference, true);
    let registration = host.profiles.registry().registrations[reference].id;
    host.handle(&json!({"action":"revoke","id":registration}))
        .unwrap();
    attach(&mut host, reference, false);
    assert_eq!(host.change_service("retry").unwrap()["state"], "running");
    let path = root.join(format!("synthetic-{}", host.launch.installation_id));
    fs::rename(&path, root.join("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(host.change_service("disable").is_err());
    assert!(host.service.is_none() && host.failed);
    fs::remove_dir(&path).unwrap();
    host.change_service("disable").unwrap();
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.status()["state"], "stopped");
    host.change_service("restart").unwrap();
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.status()["state"], "running");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn connect_retries_a_failed_setup_once_it_has_settled() {
    use crate::opening::tests::{fixture, wait};
    let (root, conn) = fixture();
    let mut host = start(&root);
    let session = Uuid::new_v4();
    host.editor_steps(Some(session), None).unwrap();
    let draft = json!({"action":"save","fields":conn.fields,"password":conn.password,
        "readOnly":true,"confirmed":false});
    let rows = json!([{"line":"false","keep":false}]);
    let saved = host
        .local_edit(session, &draft, &rows, None)
        .unwrap()
        .finish(|_| panic!());
    let profile = &saved["profiles"][0];
    let mut connect = json!({"action":"connect","profileId":profile["profileId"],
        "destinationRevision":profile["destinationRevision"]});
    let snapshot = |h: &mut Host| {
        h.handle(&json!({"action":"accesses"}))
            .unwrap()
            .finish(|_| panic!())
    };
    let mut previous = Value::Null;
    for _ in 0..2 {
        connect["window"] = snapshot(&mut host)["modes"][0]["window"].clone();
        assert_eq!(connect["window"]["needs"], "connect");
        host.handle(&connect).unwrap();
        assert!(host.handle(&connect).is_err());
        wait(|| {
            host.refresh().unwrap();
            snapshot(&mut host)["routes"][0]["phase"]["state"] == "command"
        });
        let state = snapshot(&mut host);
        assert_eq!(state["modes"][0]["mode"], "read");
        let attempt = &state["routes"][0]["attempt"];
        assert!(attempt.is_string());
        assert_ne!(*attempt, previous);
        previous = attempt.clone();
    }
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

// The value the host gets for an entry of the real command behavior menu.
fn behavior_choice(entry: usize) -> Value {
    unsafe extern "C" {
        fn behavior_choice(entry: usize, text: *mut libc::c_char, size: usize) -> bool;
    }
    let mut text = [0; 16];
    assert!(unsafe { behavior_choice(entry, text.as_mut_ptr(), text.len()) });
    let text = unsafe { std::ffi::CStr::from_ptr(text.as_ptr()) };
    serde_json::from_slice::<Value>(text.to_bytes()).unwrap()[0].take()
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn both_command_behaviors_can_be_tested_and_saved_from_the_menu() {
    let choices = [0, 1].map(behavior_choice);
    let (root, conn) = crate::opening::tests::fixture();
    let mut host = start(&root);
    let results = choices.map(|keep| {
        let rows = json!([{"line":"true","keep":keep}]);
        let session = Uuid::new_v4();
        host.editor_steps(Some(session), None).unwrap();
        let mut draft = json!({"action":"test","fields":conn.fields,"password":conn.password,
            "readOnly":true,"confirmed":false});
        draft["fields"]["name"] = json!(format!("Billing {keep}"));
        let tested = host.local_edit(session, &draft, &rows, None).is_ok();
        assert_eq!(host.access.draft.is_some(), tested);
        host.access.stop_test();
        draft["action"] = json!("save");
        let saved = host.local_edit(session, &draft, &rows, None).ok();
        let stored = saved.map(|reply| {
            let id = reply.finish(|_| panic!())["profileId"].take();
            let id = serde_json::from_value(id).unwrap();
            host.profiles.setup(id).unwrap().steps[0].keep
        });
        (keep, tested, stored)
    });
    assert_eq!(
        results,
        [
            (json!(false), true, Some(false)),
            (json!(true), true, Some(true))
        ]
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_command_longer_than_its_field_is_edited_from_end_to_end_and_saved_as_typed() {
    // Two spaces, a tab, quotes and a last space: what a trim, a mark or a substitution would change.
    let command = "access  forward\t--note \"a  b\" --profile example-company --region somewhere-far --target db.example.com:5432 --local 6432 ";
    let added = r#"-- "it's" "#;
    let (root, conn) = crate::opening::tests::fixture();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let tool = root.join("editor-test");
    let built = Command::new("xcrun")
        .args(["clang", "-w", "-fobjc-arc"])
        .args(["AppKit", "WebKit", "CoreText", "QuartzCore"].map(|f| format!("-Wl,-framework,{f}")))
        .arg(dir.join("editor-test.m"))
        .arg("-o")
        .arg(&tool)
        .status()
        .unwrap();
    assert!(built.success());
    let used = Command::new(&tool)
        .arg(dir.join("../../ui/src/assets/fonts/geist-mono-latin-wght-normal.woff2"))
        .args([command, added])
        // A key scrolls with an animation, which needs a screen.
        .args(["-NSScrollAnimationEnabled", "NO"])
        .output()
        .unwrap();
    assert!(
        used.status.success(),
        "{}",
        String::from_utf8_lossy(&used.stderr)
    );
    let rows: Value = serde_json::from_slice(&used.stdout).unwrap();

    let mut host = start(&root);
    let session = Uuid::new_v4();
    host.editor_steps(Some(session), None).unwrap();
    let draft = json!({"action":"save","fields":conn.fields,"password":conn.password,
        "readOnly":true,"confirmed":false});
    let saved = host
        .local_edit(session, &draft, &rows, None)
        .unwrap()
        .finish(|_| panic!());
    shutdown(host);
    let host = start(&root);
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let kept = &host.profiles.setup(id).unwrap().steps;
    assert_eq!(
        json!(kept),
        json!([{"line":format!("{command}{added}"),"keep":false}])
    );
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_test_behind_commands_offers_an_authority_and_keeps_it_after_one_proof() {
    for discover in [false, true] {
        trust_behind_commands(discover);
    }
}

fn trust_behind_commands(discover: bool) {
    use crate::connection::{Cause, Presented, Signer};
    use crate::{
        opening::Attempt,
        profiles::Setup,
        trust::{Check, Refusal},
    };
    let (root, mut conn) = crate::opening::tests::fixture();
    let server = std::net::TcpListener::bind(("127.0.0.1", conn.fields.port)).unwrap();
    conn.fields.name = "Books".into();
    if discover {
        conn.fields.server_name.clear();
    }
    let mut host = start(&root);
    let rows = json!([{"line":"true","keep":false}]);
    let setup = Setup {
        steps: serde_json::from_value(rows.clone()).unwrap(),
    };
    let session = Uuid::new_v4();
    host.editor_steps(Some(session), None).unwrap();
    let mut body = json!({"action":"test","fields":conn.fields,"password":conn.password,
        "readOnly":true,"confirmed":false});
    // The commands and the wait for the address run. Only the server's answer is played.
    let play = |host: &mut Host, answer: Result<Option<String>, Refusal>| {
        let trial = host.access.trial.as_ref().unwrap();
        let (asked, wanted) = (trial.check, trial.connection.clone());
        let attempt = Attempt::ask(
            root.clone(),
            setup.clone(),
            wanted,
            Some(asked),
            move |route, check| {
                assert_eq!(check, Some(asked));
                assert_eq!(
                    route.fields.server_name,
                    if asked == Check::Names {
                        "127.0.0.1"
                    } else {
                        "db.example.com"
                    }
                );
                answer
            },
        );
        let id = attempt.id;
        host.access.draft = Some(attempt);
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let reply = host.test_progress(id).unwrap();
            if reply["connected"] == true || !reply["phase"]["cause"].is_null() {
                host.access.stop_test();
                return reply;
            }
            assert!(Instant::now() < until, "{reply}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let signer = Signer {
        name: "Example Cloud Root CA".into(),
        organization: None,
        from: 0,
        until: 1,
        digest: "2E 4B".into(),
        self_signed: false,
    };
    let offered = if discover {
        Presented::Names {
            names: vec!["db.example.com".into()],
            choices: vec!["db.example.com".into()],
            signer,
            pem: Some("presented".into()),
        }
    } else {
        Presented::Offered {
            signer,
            pem: "presented".into(),
        }
    };
    host.local_edit(session, &body, &rows, None).unwrap();
    assert_eq!(
        host.access.trial.as_ref().unwrap().check,
        if discover { Check::Names } else { Check::Read }
    );
    let refusal = Refusal {
        cause: Cause::Untrusted,
        certificate: Some(Box::new(offered)),
    };
    let refused = play(&mut host, Err(refusal));
    assert_eq!(refused["phase"]["cause"], "untrusted");
    let offer = if discover {
        body["proposed"] = json!("db.example.com");
        refused["certificate"]["names"][0]["offer"].clone()
    } else {
        refused["certificate"]["offer"].clone()
    };
    assert!(offer.is_string() && !refused.to_string().contains("presented"));

    body["action"] = json!("trust");
    body["offer"] = offer;
    host.local_edit(session, &body, &rows, None).unwrap();
    let trial = host.access.trial.as_ref().unwrap();
    assert_eq!(trial.check, Check::Proof);
    assert_eq!(trial.connection.ca.as_ref().unwrap().pem, "presented");
    let proven = play(&mut host, Ok(Some("lino".into())));
    assert_eq!(proven["changeUser"], "lino");
    // The same click cannot be used again.
    assert!(host.local_edit(session, &body, &rows, None).is_err());

    let mut save = body.clone();
    save["action"] = json!("save");
    save.as_object_mut().unwrap().remove("offer");
    if discover {
        save.as_object_mut().unwrap().remove("proposed");
        assert_eq!(proven["serverName"], "db.example.com");
        save["fields"]["serverName"] = proven["serverName"].clone();
    }
    save["trusted"] = proven["trusted"]["id"].clone();
    save["testId"] = proven["testId"].clone();
    let saved = host
        .local_edit(session, &save, &rows, None)
        .unwrap()
        .finish(|_| panic!());
    assert_eq!(
        saved["profiles"][0]["trusted"]["name"],
        "Example Cloud Root CA"
    );
    let id = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let rev = host.profiles.revision(id).unwrap();
    assert_eq!(
        host.profiles
            .current(id, rev)
            .unwrap()
            .change_user
            .as_deref(),
        Some("lino")
    );
    drop(server);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

fn with_statements(statements: &[&str]) -> (PathBuf, Host, Uuid) {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    // Nothing listens on this port, so no inspection or run can reach a database.
    let body = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":1,"database":"ledger","user":"analyst","tls":"disable"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let saved = host.handle(&body).unwrap().finish(|_| panic!());
    let profile: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let access = host.setup("codex-cli").unwrap();
    attach_with_grant(
        &mut host,
        access["reference"].as_str().unwrap(),
        true,
        statements,
    );
    let revision = host.profiles.revision(profile).unwrap();
    host.access.mark_ready((profile, revision));
    for _ in statements {
        host.update_reviews(true).unwrap();
    }
    (root, host, profile)
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_verified_switch_keeps_access_separate_and_waits_for_dispatch() {
    let (root, mut host, id) = with_statements(&["SELECT total FROM invoices"]);
    let reference = host
        .profiles
        .registry()
        .registrations
        .keys()
        .next()
        .unwrap()
        .clone();
    let revision = host.profiles.revision(id).unwrap();
    let edit = host.profiles.edit_id(id).unwrap();
    let activation = host.profiles.activation(id).unwrap();
    let original = host.grants().unwrap()[0]["generation"].clone();
    let prior = host.reviews.waiting()[0].0;
    let history = json!({"action":"history","id":id,"activation":activation});
    assert!(host.handle(&history).is_ok());
    let window = host.window_access(id).unwrap();
    let locked = Mutex::new(host);
    let list = json!({"action":"databases","profileId":id,"editId":edit,"window":window});
    let action = |name: &str| json!({"action":"switchDatabase","profileId":id,"editId":edit,"database":name,"window":window});
    let probe = |body: &Value, healthy: bool| {
        Host::check_database(&locked, body, |_, conn, kind| {
            assert!(locked.try_lock().is_ok());
            assert_eq!(conn.fields.port, 1);
            assert_eq!(conn.fields.user, "analyst");
            if kind == "databases" {
                assert_eq!(conn.fields.database, "ledger");
                return Ok(json!(["analytics", "ledger"]));
            }
            assert_eq!(conn.fields.database, "analytics");
            assert_eq!(kind, "health");
            healthy.then(|| json!({"readOnly":false})).ok_or(())
        })
    };
    assert_eq!(
        probe(&list, true),
        Ok(json!({"databases":["ledger","analytics"]}))
    );
    assert!(probe(&action("unlisted"), true).is_err());
    assert!(probe(&action("analytics"), false).is_err());
    {
        let mut host = locked.lock().unwrap();
        assert_eq!(host.profiles.activation(id), Some(activation));
        assert_eq!(host.reviews.waiting()[0].0, prior);
        assert_eq!(host.grants().unwrap()[0]["generation"], original);
    }
    assert_eq!(probe(&action("analytics"), true), Ok(json!({"ok":true})));
    assert!(probe(&list, true).is_err());
    let mut host = locked.into_inner().unwrap();
    let next = host.profiles.revision(id).unwrap();
    assert_ne!(revision, next);
    assert!(host.handle(&history).is_err());
    assert!(
        host.ask_command(
            &json!({"action":"list","profileId":id,"activation":activation}),
            false
        )
        .is_err()
    );
    assert!(host.reviews.waiting().is_empty());
    assert!(host.grants().unwrap().is_empty());
    assert!(!host.armed.contains_key(&id));
    attach_with_grant(&mut host, &reference, true, &["SELECT total FROM invoices"]);
    host.update_reviews(true).unwrap();
    let active = host.grants().unwrap()[0]["generation"].clone();
    let card = host.reviews.waiting()[0].0;
    let state = host
        .handle(&json!({"action":"accesses","hidden":true}))
        .unwrap()
        .finish(|_| panic!());
    assert_eq!(state["modes"][0]["mode"], "read");
    let agent = &state["agents"][0];
    assert_eq!(agent["allowed"].as_array().unwrap().len(), 1);
    assert_eq!(agent["allowed"][0]["generation"], active);
    assert_eq!(agent["inactive"][0]["generation"], original);
    assert_eq!(agent["inactive"][0]["database"], "ledger");
    let withdraw = json!({"action":"withdraw","id":original});
    let after = host.handle(&withdraw).unwrap().finish(|_| panic!());
    assert_eq!(after["agents"][0]["inactive"], json!([]));
    assert_eq!(after["agents"][0]["allowed"], agent["allowed"]);
    assert_eq!(host.reviews.waiting()[0].0, card);
    assert!(host.handle(&withdraw).is_err());

    host.review_command(&json!({"action":"review","decision":"approve","reference":card}))
        .unwrap();
    let bound = host.reviews.waiting()[0].1.clone();
    host.dispatch(card, &bound).unwrap();
    let done = host.reviews.mock_result(card);
    assert_eq!(
        host.activate(id, next, "ledger".into(), Some(false)),
        Ok(json!({"busy":true}))
    );
    host.handle(&json!({"action":"disconnect","profileId":id,"destinationRevision":next}))
        .unwrap();
    assert_eq!(host.profiles.revision(id), Some(next));
    assert_eq!(host.window_access(id).unwrap()["needs"], "closing");
    done.send(json!({"ok":true,"fields":[],"rows":[],"truncated":false}))
        .unwrap();
    host.update_reviews(true).unwrap();
    host.refresh().unwrap();
    assert_eq!(host.profiles.revision(id), Some(revision));
    assert_eq!(host.window_access(id).unwrap()["needs"], "connect");
    assert!(host.handle(&history).is_err());
    assert!(host.grants().unwrap().is_empty());
    assert_eq!(host.retained_grants().unwrap()[0]["generation"], active);
    attach_with_grant(&mut host, &reference, true, &["SELECT total FROM invoices"]);
    assert_ne!(host.grants().unwrap()[0]["generation"], original);
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn reopening_the_same_destination_requires_a_new_approval() {
    let (root, mut host, id) = with_statements(&["SELECT 1", "SELEKT 1"]);
    let revision = host.profiles.revision(id).unwrap();
    let cards = host.reviews.waiting();
    let read = cards.iter().find(|c| c.1["sql"] == "SELECT 1").unwrap().0;
    let other = cards.iter().find(|c| c.0 != read).unwrap().0;
    let token = host
        .review_command(&json!({"action":"review","reference":other,"decision":"confirm"}))
        .unwrap();
    host.review_command(&json!({"action":"review","reference":read,"decision":"approve"}))
        .unwrap();
    let bound = host
        .reviews
        .waiting()
        .into_iter()
        .find(|c| c.0 == read)
        .unwrap()
        .1;
    host.ended_connection(id, revision).unwrap();
    assert!(host.dispatch(read, &bound).is_err());
    assert!(
        host.review_command(
            &json!({"action":"review","reference":other,"decision":"run","token":token})
        )
        .is_err()
    );
    let again = host.reviews.waiting();
    assert_eq!(again.len(), 2);
    assert!(
        again
            .iter()
            .all(|(r, _, running)| *r != read && *r != other && !running)
    );
    let unknown = again.iter().find(|c| c.1["sql"] == "SELEKT 1").unwrap().0;
    let token = host
        .review_command(&json!({"action":"review","reference":unknown,"decision":"confirm"}))
        .unwrap();
    host.review_command(
        &json!({"action":"review","reference":unknown,"decision":"run","token":token}),
    )
    .unwrap();
    host.ended_connection(id, revision).unwrap();
    let returned = host.reviews.waiting();
    let decline = returned
        .iter()
        .find(|c| c.1["sql"] == "SELEKT 1")
        .unwrap()
        .0;
    assert_ne!(decline, unknown);
    host.review_command(
        &json!({"action":"review","reference":decline,"decision":"reject","reason":"Check the spelling."}),
    )
    .unwrap();
    let history = host
        .review_command(&json!({"action":"history","id":id}))
        .unwrap();
    assert_eq!(history["page"][0]["sql"], "SELEKT 1");
    assert_eq!(history["page"][0]["state"], "rejected");
    assert_eq!(history["page"][0]["reason"], "Check the spelling.");
    let fresh = returned
        .iter()
        .find(|c| c.1["sql"] == "SELECT 1")
        .unwrap()
        .0;
    host.review_command(&json!({"action":"review","reference":fresh,"decision":"approve"}))
        .unwrap();
    host.handle(&json!({"action":"disconnect","profileId":id,"destinationRevision":revision}))
        .unwrap();
    assert!(host.reviews.waiting().is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

fn disable_auto_stop(host: &mut Host) {
    let mut profiles = host
        .handle(&json!({"action":"profiles"}))
        .unwrap()
        .finish(|_| panic!());
    profiles[0]["settings"]["autoStopMinutes"] = json!(0);
    host.handle(&json!({"action":"settings","editId":profiles[0]["editId"],"settings":profiles[0]["settings"]})).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn only_the_selected_manual_approval_waives_the_connection_limit() {
    let (root, mut host, profile) = with_statements(&["SELECT 1", "SELECT 2", "SELECT 3"]);
    let mut replies = Vec::new();
    for (i, (reference, _, _)) in host.reviews.waiting().into_iter().enumerate() {
        let mut approve = json!({"action":"review","reference":reference,"decision":"approve"});
        let mut exempt = approve.clone();
        exempt["withoutAutoStop"] = json!(true);
        if i == 0 {
            for invalid in [json!(false), json!("true"), json!(null)] {
                approve["withoutAutoStop"] = invalid;
                assert!(host.review_command(&approve).is_err());
            }
            for decision in ["stop", "takeOver", "reject"] {
                let mut wrong = exempt.clone();
                wrong["decision"] = json!(decision);
                assert!(host.review_command(&wrong).is_err());
            }
            approve = exempt;
        } else if i == 2 {
            disable_auto_stop(&mut host);
            assert!(host.review_command(&exempt).is_err());
        }
        host.review_command(&approve).unwrap();
        assert!(host.review_command(&approve).is_err());
        let (_, bound, running) = host
            .reviews
            .waiting()
            .into_iter()
            .find(|c| c.0 == reference)
            .unwrap();
        assert!(running);
        assert!(bound.get("withoutAutoStop").is_none());
        let card = host
            .reviews
            .snapshot()
            .into_iter()
            .find(|v| v["sql"] == bound["sql"])
            .unwrap();
        assert_eq!(card["limitMs"], if i == 1 { 300_000 } else { 0 });
        host.dispatch(reference, &bound).unwrap();
        replies.push((
            bound["requestId"].clone(),
            host.reviews.mock_result(reference),
        ));
    }
    for (_, reply) in &replies {
        reply
            .send(json!({"ok":true,"fields":[],"rows":[],"truncated":false}))
            .unwrap();
    }
    host.update_reviews(true).unwrap();
    let request = json!({"action":"history","id":profile});
    let history = host.review_command(&request).unwrap();
    let revision = host.profiles.revision(profile).unwrap();
    shutdown(host);
    let mut host = start(&root);
    assert_eq!(host.profiles.revision(profile), Some(revision));
    assert_eq!(
        host.review_command(&request).unwrap()["page"],
        history["page"]
    );
    for (i, (id, _)) in replies.iter().enumerate() {
        let entry = history["page"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == *id)
            .unwrap();
        assert_eq!(
            entry["approval"]["withoutAutoStop"],
            if i == 0 { json!(true) } else { Value::Null }
        );
    }
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_refused_outcome_does_not_cancel_other_queries() {
    let (root, mut host, profile) = with_statements(&["SELECT 1", "SELECT 2", "SELECT 3"]);
    for (reference, _, _) in host.reviews.waiting() {
        host.review_command(&json!({"action":"review","reference":reference,"decision":"approve"}))
            .unwrap();
    }
    let cards = host.reviews.waiting();
    assert_eq!(cards.len(), 3);
    let mut replies = Vec::new();
    for (reference, bound, running) in &cards {
        assert!(running);
        host.dispatch(*reference, bound).unwrap();
        replies.push(host.reviews.mock_result(*reference));
    }
    // The first attempt has already settled when its late receipt arrives.
    let mut action = cards[0].1.clone();
    action["kind"] = json!("resolve");
    action["outcome"] = json!({"status":"failed","error":"execution_unknown"});
    assert_eq!(
        host.service()
            .unwrap()
            .call(json!({"command":"review","action":action}))
            .unwrap(),
        json!({})
    );
    let result = json!({"ok":true,"fields":[],"rows":[],"truncated":false});
    for reply in &replies[..2] {
        reply.send(result.clone()).unwrap();
    }
    assert!(host.update_reviews(true).unwrap().changed);
    assert_eq!(host.reviews.waiting(), vec![cards[2].clone()]);
    let history = host
        .review_command(&json!({"action":"history","id":profile}))
        .unwrap();
    let page = history["page"].as_array().unwrap();
    assert!(
        page.iter()
            .any(|e| e["id"] == cards[0].1["requestId"] && e["error"] == "execution_unknown")
    );
    assert!(
        page.iter()
            .any(|e| e["id"] == cards[1].1["requestId"] && e["state"] == "approved")
    );
    replies[2].send(result).unwrap();
    host.update_reviews(true).unwrap();
    assert!(host.reviews.waiting().is_empty());
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn a_refused_change_or_unknown_stays_reviewable_until_rejected() {
    let (root, mut host, profile) =
        with_statements(&["UPDATE invoices SET paid = true", "SELEKT 1", "SELECT 1"]);
    let update = |host: &mut Host| {
        host.update_reviews(true).unwrap();
    };
    let cards = host.reviews.waiting();
    assert_eq!(cards.len(), 3);
    let decide = |host: &mut Host, reference: Uuid, decision: &str| {
        host.review_command(&json!({"action":"review","reference":reference,"decision":decision}))
    };
    let refused: Vec<_> = cards
        .iter()
        .filter(|(_, bound, _)| bound["sql"] != "SELECT 1")
        .map(|(reference, _, _)| *reference)
        .collect();
    assert_eq!(refused.len(), 2);
    // A protected change and a single click on an unknown cannot run.
    for &reference in &refused {
        assert!(decide(&mut host, reference, "approve").is_err());
    }
    update(&mut host);
    let after = host.reviews.waiting();
    for &reference in &refused {
        let (_, bound, running) = after.iter().find(|(r, _, _)| *r == reference).unwrap();
        assert!(bound.get("attemptId").is_none() && bound.get("access").is_none() && !running);
    }
    // A read still reserves under the verdict its card was claimed with.
    let (read, _, _) = cards
        .iter()
        .find(|(_, b, _)| b["sql"] == "SELECT 1")
        .unwrap();
    let slots = host.reviews.executor.hold_slots();
    assert_eq!(
        decide(&mut host, *read, "approve").unwrap(),
        json!("waiting")
    );
    update(&mut host);
    assert!(
        host.reviews
            .waiting()
            .iter()
            .any(|(r, bound, running)| r == read && bound.get("attemptId").is_none() && !running)
    );
    drop(slots);
    host.reviews.executor = Default::default();
    assert_eq!(decide(&mut host, *read, "approve").unwrap(), Value::Null);
    assert!(
        host.reviews
            .waiting()
            .iter()
            .any(|(r, _, running)| r == read && *running)
    );
    for &reference in &refused {
        assert_eq!(decide(&mut host, reference, "reject").unwrap(), Value::Null);
    }
    let left = host.reviews.waiting();
    assert!(left.iter().all(|(r, _, _)| !refused.contains(r)));
    let history = host
        .review_command(&json!({"action":"history","id":profile}))
        .unwrap();
    let rejected: Vec<_> = history["page"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["state"] == "rejected")
        .map(|e| (e["verdict"].clone(), e["access"].clone()))
        .collect();
    assert_eq!(rejected.len(), 2);
    assert!(rejected.contains(&(json!("write"), Value::Null)));
    assert!(rejected.contains(&(json!("unknown"), Value::Null)));
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn an_unknown_in_read_requires_a_current_second_action() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let draft = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":1,"database":"ledger","user":"analyst","tls":"disable"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let saved = host.handle(&draft).unwrap().finish(|_| panic!());
    let id: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let access = host.setup("codex-cli").unwrap();
    attach_with_grant(
        &mut host,
        access["reference"].as_str().unwrap(),
        true,
        &["SELEKT 1"],
    );
    host.access
        .mark_ready((id, host.profiles.edit_id(id).unwrap()));
    host.update_reviews(true).unwrap();
    let reference = host.reviews.waiting()[0].0;
    let confirm = json!({"action":"review","reference":reference,"decision":"confirm"});
    let first = host.review_command(&confirm).unwrap();
    let dismiss =
        json!({"action":"review","reference":reference,"decision":"dismiss","token":first});
    host.review_command(&dismiss).unwrap();
    let mut run = json!({"action":"review","reference":reference,"decision":"run","token":first});
    assert!(host.review_command(&run).is_err());
    let mut exempt = confirm.clone();
    exempt["withoutAutoStop"] = json!(true);
    run["token"] = host.review_command(&exempt).unwrap();
    assert!(host.review_command(&run).is_err());
    run["token"] = host.review_command(&confirm).unwrap();
    let mut changed = run.clone();
    changed["withoutAutoStop"] = json!(true);
    assert!(host.review_command(&changed).is_err());
    run["token"] = host.review_command(&confirm).unwrap();
    assert!(host.review_command(&dismiss).is_err());
    host.review_command(&run).unwrap();
    assert!(host.review_command(&run).is_err());
    let (_, bound, running) = host.reviews.waiting().pop().unwrap();
    assert!(running);
    assert_eq!(bound["access"], "read");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "uses the bundled service and Unix sockets"]
fn mode_changes_fence_confirmations_and_unsent_approvals() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let root = path.canonicalize().unwrap();
    let mut host = start(&root);
    let mut draft = json!({"action":"save","fields":{"name":"Billing","host":"127.0.0.1",
        "port":1,"database":"ledger","user":"analyst","tls":"disable"},
        "password":Uuid::new_v4(),"readOnly":true,"confirmed":false});
    let saved = host.handle(&draft).unwrap().finish(|_| panic!());
    let id: Uuid = serde_json::from_value(saved["profileId"].clone()).unwrap();
    let revision = host.profiles.revision(id).unwrap();
    let access = host.setup("codex-cli").unwrap();
    let statements = [
        "UPDATE invoices SET paid=true",
        "SELEKT 1",
        "UPDATE invoices SET paid=false",
    ];
    attach_with_grant(
        &mut host,
        access["reference"].as_str().unwrap(),
        true,
        &statements,
    );
    host.access
        .mark_ready((id, host.profiles.edit_id(id).unwrap()));
    host.access.healthy(id, revision);
    for _ in statements {
        host.update_reviews(true).unwrap();
    }
    let snapshot = |h: &mut Host| {
        h.handle(&json!({"action":"accesses"}))
            .unwrap()
            .finish(|_| panic!())
    };
    let arm = |h: &mut Host, mode: &str| {
        let expected = snapshot(h)["modes"][0]["generation"].clone();
        h.handle(&json!({"action":"mode","profileId":id,"destinationRevision":revision,"mode":mode,"expected":expected}))
    };
    let reference = |h: &Host, sql: &str| {
        h.reviews
            .waiting()
            .into_iter()
            .find(|(_, b, _)| b["sql"] == sql)
            .unwrap()
            .0
    };
    let unknown = reference(&host, statements[1]);
    let token = host
        .review_command(&json!({"action":"review","reference":unknown,"decision":"confirm"}))
        .unwrap();
    assert!(arm(&mut host, "write").is_err());
    draft["password"] = Value::Null;
    for locked in [false, true, false] {
        draft["readOnly"] = json!(locked);
        let edit = host.profiles.edit_id(id).unwrap();
        assert_eq!(host.protected_edit(edit), Ok(!locked));
        draft["editId"] = json!(edit);
        host.handle(&draft).unwrap();
        assert!(host.protected_edit(edit).is_err());
        assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
        assert_ne!(reference(&host, statements[1]), unknown);
        if locked {
            assert!(arm(&mut host, "write").is_err());
        }
    }
    arm(&mut host, "write").unwrap();
    let before_loss = reference(&host, statements[0]);
    for failures in 1..=3 {
        host.finish_probe(id, Err(()));
        assert!(host.can_write(id, revision));
        assert_eq!(reference(&host, statements[0]), before_loss);
        let mode = &snapshot(&mut host)["modes"][0];
        assert_eq!(mode["failures"], failures);
        assert_eq!(mode["mode"], "write");
    }
    host.finish_probe(id, Err(()));
    assert!(!host.can_write(id, revision));
    assert_ne!(reference(&host, statements[0]), before_loss);
    assert!(host.review_command(&json!({"action":"review","decision":"approve","reference":before_loss,"withoutAutoStop":true})).is_err());
    assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
    host.finish_probe(id, Ok(json!({"readOnly":false})));
    assert!(host.can_write(id, revision));
    assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
    arm(&mut host, "write").unwrap();
    let before_recovery = reference(&host, statements[0]);
    host.finish_probe(id, Ok(json!({"readOnly":true})));
    assert!(!host.can_write(id, revision));
    assert_ne!(reference(&host, statements[0]), before_recovery);
    assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
    host.finish_probe(id, Ok(json!({"readOnly":false})));
    arm(&mut host, "write").unwrap();
    assert!(
        host.review_command(
            &json!({"action":"review","reference":unknown,"decision":"run","token":token})
        )
        .is_err()
    );
    for sql in statements {
        let r = reference(&host, sql);
        let mut action = json!({"action":"review","reference":r,"decision":"approve"});
        if sql == "SELEKT 1" {
            action["withoutAutoStop"] = json!(true);
            action["decision"] = json!("confirm");
            let token = host.review_command(&action).unwrap();
            action["decision"] = json!("run");
            action["token"] = token;
        }
        host.review_command(&action).unwrap();
        assert!(host.review_command(&action).is_err());
        let (_, bound, running) = host
            .reviews
            .waiting()
            .into_iter()
            .find(|(k, _, _)| k == &r)
            .unwrap();
        assert!(running);
        assert_eq!(bound["access"], "write");
        let view = host
            .reviews
            .snapshot()
            .into_iter()
            .find(|v| v["sql"] == sql)
            .unwrap();
        assert_eq!(view["limitMs"], if sql == "SELEKT 1" { 0 } else { 300_000 });
        assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "write");
    }
    host.handle(
        &json!({"action":"mode","profileId":id,"destinationRevision":revision,"mode":"read"}),
    )
    .unwrap();
    assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
    arm(&mut host, "write").unwrap();
    for (r, bound, _) in host.reviews.waiting() {
        assert!(host.dispatch(r, &bound).is_err());
    }
    host.handle(&json!({"action":"disconnect","profileId":id,"destinationRevision":revision}))
        .unwrap();
    assert_eq!(snapshot(&mut host)["modes"][0]["mode"], "read");
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}
