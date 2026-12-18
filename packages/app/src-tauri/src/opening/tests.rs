use super::*;
use crate::{connection::Fields, profiles::Step};
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::os::unix::fs::symlink;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU16, Ordering};

fn fixture_port() -> u16 {
    // Both vacancy checks need the port unbound until the child starts.
    // Give parallel fixtures distinct ports below macOS's ephemeral range.
    static NEXT: LazyLock<AtomicU16> =
        LazyLock::new(|| AtomicU16::new(20_000 + (Uuid::new_v4().as_u128() % 20_000) as u16));
    loop {
        let port = NEXT.fetch_add(1, Ordering::Relaxed);
        assert!(port < 49_152, "no free fixture port");
        match vacant((Ipv4Addr::LOCALHOST, port).into()) {
            Err(Failure::Taken) => continue,
            Err(e) => panic!("{e:?}"),
            Ok(()) => (),
        }
        if vacant((Ipv6Addr::LOCALHOST, port).into()) != Err(Failure::Taken) {
            return port;
        }
    }
}

pub(crate) fn fixture() -> (PathBuf, Connection) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../.orch/state")
        .join(Uuid::new_v4().to_string());
    let home = path.join("fixture home");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&home)
        .unwrap();
    symlink("/bin/zsh", home.join("zsh")).unwrap();
    symlink(std::env::current_exe().unwrap(), home.join("helper")).unwrap();
    fs::write(home.join(".zprofile"), "export FIXTURE_LOGIN=yes\n").unwrap();
    fs::write(
        home.join(".zshrc"),
        "alias fixture='\"$HOME/helper\" --ignored --exact opening::tests::helper --nocapture'\n",
    )
    .unwrap();
    let port = fixture_port();
    fs::write(home.join("port"), port.to_string()).unwrap();
    let conn = Connection {
        pinned: false,
        fields: Fields {
            name: "Billing".into(),
            host: "127.0.0.1".into(),
            port,
            server_name: "db.example.com".into(),
            user: "analyst".into(),
            database: "ledger".into(),
            role: "".into(),
            tls: Tls::VerifyFull,
        },
        password: Uuid::new_v4().to_string(),
        ca: None,
    };
    (path.canonicalize().unwrap(), conn)
}

#[test]
#[ignore = "group leader launched with a private lifetime socket"]
fn watch() {
    watch_group();
}

#[test]
fn losing_the_owner_socket_kills_even_a_silent_listener() {
    let (root, _) = fixture();
    let account = Account::resolve(&root).unwrap();
    let group = Group::spawn(&account, 1, "FIXTURE_KIND=route fixture", &root).unwrap();
    let file = root.join("fixture home/route");
    wait(|| file.exists());
    let addr = fs::read_to_string(file).unwrap();
    assert!(TcpStream::connect(&addr).is_ok());
    group._lifetime.shutdown(std::net::Shutdown::Both).unwrap();
    wait(|| exited(group.leader) != Ok(None) && exited(group.pid) != Ok(None));
    wait(|| TcpStream::connect(&addr).is_err());
}

#[test]
#[ignore = "synthetic child of the opening tests"]
fn helper() {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    assert_eq!(std::env::var("USER").unwrap(), "fixture");
    assert_eq!(std::env::var("FIXTURE_LOGIN").unwrap(), "yes");
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_none());
    assert_eq!(std::io::stdin().read(&mut [0]).unwrap(), 0);
    assert_eq!(
        std::env::current_dir().unwrap().read_dir().unwrap().count(),
        0
    );
    let kind = std::env::var("FIXTURE_KIND").unwrap();
    if kind == "detached" {
        assert_eq!(unsafe { libc::setsid() }, std::process::id() as i32);
    }
    if kind == "slow" {
        unsafe {
            libc::signal(libc::SIGTERM, libc::SIG_IGN);
        }
    }
    if kind == "loud" {
        for _ in 0..128 {
            println!("{}", "o".repeat(8192));
            eprintln!("{}", "e".repeat(8192));
        }
        println!("last stdout");
        eprintln!("\x1b[31mfailed\x1b[0m\x1b]8;;data:hidden\x07");
        std::process::exit(4);
    }
    let port = if kind == "route" {
        fs::read_to_string(home.join("port")).unwrap()
    } else {
        "0".into()
    };
    let listener = TcpListener::bind(format!("127.0.0.1:{port}")).unwrap();
    fs::write(home.join(&kind), listener.local_addr().unwrap().to_string()).unwrap();
    for _ in 0..if kind == "detached" { 225 } else { 500 } {
        if kind == "route" && home.join("finish").exists() {
            return;
        }
        thread::sleep(TICK);
    }
}

pub(crate) fn setup(steps: &[(&str, bool)]) -> Setup {
    Setup {
        steps: steps
            .iter()
            .map(|(line, keep)| Step {
                line: line.to_string(),
                keep: *keep,
            })
            .collect(),
    }
}

pub(crate) fn wait(mut check: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(8);
    while !check() {
        assert!(Instant::now() < until);
        thread::sleep(TICK);
    }
}

fn stage(attempt: &Attempt) -> Stage {
    attempt.state.lock().unwrap().stage
}

#[test]
fn a_row_that_changes_its_session_cannot_block_reaping() {
    let (root, _) = fixture();
    let account = Account::resolve(&root).unwrap();
    let group = Group::spawn(&account, 1, r#"FIXTURE_KIND=detached exec "$HOME/helper" --ignored --exact opening::tests::helper --nocapture"#, &root).unwrap();
    let file = root.join("fixture home/detached");
    wait(|| file.exists());
    let addr = fs::read_to_string(file).unwrap();
    assert_eq!(unsafe { libc::getpgid(group.pid) }, group.pid);
    assert!(TcpStream::connect(&addr).is_ok());
    let started = Instant::now();
    drop(group);
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(TcpStream::connect(&addr).is_err());
}

#[test]
fn lookup_without_running_the_account_shell() {
    assert!(Account::lookup().is_ok());
}

#[test]
fn shell_contract_preserves_a_leading_sign_and_does_not_inherit_startup_state() {
    let (root, _) = fixture();
    let home = root.join("fixture home");
    let mut account = Account::resolve(&root).unwrap();
    for shell in ["zsh", "bash"] {
        account.shell = home.join(shell);
        if shell == "bash" {
            symlink("/bin/bash", &account.shell).unwrap();
            fs::write(home.join(".bash_profile"), "alias -- -fixture='true'\n").unwrap();
        } else {
            fs::write(home.join(".zshrc"), "alias -- -fixture='true'\n").unwrap();
        }
        let group = Group::spawn(&account, 1, "-fixture", &root).unwrap();
        wait(|| exited(group.pid) != Ok(None));
        assert_eq!(exited(group.pid), Ok(Some(true)), "{shell}");
    }
}

#[test]
fn an_exited_leader_does_not_leave_its_listener_behind() {
    let (root, conn) = fixture();
    let addr = format!("127.0.0.1:{}", conn.fields.port);
    let list = setup(&[(
        r#"FIXTURE_KIND=route fixture & while [[ ! -e "$HOME/exit" ]]; do sleep 0.02; done; exit 0"#,
        true,
    )]);
    let attempt = Attempt::start(root.clone(), list, conn, |_| Ok("fixture".into()));
    let home = root.join("fixture home");
    wait(|| {
        if let Stage::Failed(failure) = stage(&attempt) {
            panic!("opening failed before the listener was ready ({failure:?})");
        }
        fs::read_to_string(home.join("route")).is_ok_and(|route| route == addr)
    });
    assert!(TcpStream::connect(&addr).is_ok());
    fs::write(home.join("exit"), "").unwrap();
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Command(1)));
    drop(attempt);
    wait(|| TcpStream::connect(&addr).is_err());
}

#[test]
fn verification_failure_and_listener_loss_never_relaunch() {
    let (root, conn) = fixture();
    let list = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |_| {
        Err(Failure::Verification)
    });
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Verification));
    drop(attempt);
    let attempt = Attempt::start(root.clone(), list, conn, |_| Ok("analyst".into()));
    wait(|| stage(&attempt) == Stage::Ready);
    fs::write(root.join("fixture home/finish"), "").unwrap();
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert!(!attempt.state.lock().unwrap().ready());
}

#[test]
fn startup_failure_hang_and_unanswered_address_have_terminal_outcomes() {
    let (root, conn) = fixture();
    let list = setup(&[("true", false)]);
    for (startup, failure) in [
        ("exit 4", Failure::Command(1)),
        ("", Failure::Timeout),
        ("sleep 20", Failure::Command(1)),
    ] {
        fs::write(root.join("fixture home/.zprofile"), startup).unwrap();
        let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |_| panic!());
        wait(|| matches!(stage(&attempt), Stage::Failed(_)));
        assert_eq!(stage(&attempt), Stage::Failed(failure));
    }
}

#[test]
fn ordered_rows_use_fresh_login_shells_and_keep_two_groups_until_disconnect() {
    let (root, conn) = fixture();
    let home = root.join("fixture home");
    let list = setup(&[
        (
            r#"  printf '%s' 'a b $&"c' > "$HOME/quoted" && export TEMPORARY=1 && touch "$TMPDIR/temporary"  "#,
            false,
        ),
        ("FIXTURE_KIND=first fixture", true),
        (r#"[[ -z "$TEMPORARY" && "$FIXTURE_LOGIN" = yes ]]"#, false),
        ("FIXTURE_KIND=route fixture", true),
    ]);
    let addr = format!("127.0.0.1:{}", conn.fields.port);
    let attempt = Attempt::start(root, list, conn, |route| {
        assert_eq!(route.fields.host, "127.0.0.1");
        assert_eq!(route.fields.verified_name(), "db.example.com");
        Ok("analyst".into())
    });
    wait(|| matches!(stage(&attempt), Stage::Ready | Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Ready);
    assert!(attempt.state.lock().unwrap().ready());
    assert!(!attempt.state.lock().unwrap().has_output());
    assert_eq!(
        fs::read_to_string(home.join("quoted")).unwrap(),
        "a b $&\"c"
    );
    wait(|| home.join("first").exists());
    let first = fs::read_to_string(home.join("first")).unwrap();
    assert!(TcpStream::connect(&first).is_ok());
    drop(attempt);
    assert_eq!(home.parent().unwrap().read_dir().unwrap().count(), 1);
    assert!(TcpStream::connect(first).is_err());
    assert!(TcpStream::connect(addr).is_err());
}

#[test]
fn failure_stops_the_list_and_only_retains_inert_bounded_output() {
    let (root, conn) = fixture();
    let list = setup(&[
        ("FIXTURE_KIND=loud fixture", false),
        ("FIXTURE_KIND=route fixture", true),
    ]);
    let attempt = Attempt::start(root.clone(), list, conn, |_| panic!());
    wait(|| attempt.finished());
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Command(1)));
    assert!(!root.join("fixture home/route").exists());
    let (len, tail) = {
        let state = attempt.state.lock().unwrap();
        (state.tail.as_ref().map(Vec::len), state.output())
    };
    assert_eq!(len, Some(LIMIT));
    assert!(tail.contains("last stdout\nfailed"));
    assert!(!tail.contains("hidden") && !tail.contains('\x1b'));
    attempt.clear_output();
    assert!(attempt.state.lock().unwrap().output().is_empty());
}

#[test]
fn poisoned_progress_still_stops_and_reaps_the_listener() {
    let (root, conn) = fixture();
    let addr = (conn.fields.host.clone(), conn.fields.port);
    let list = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root, list, conn, |_| Ok("fixture".into()));
    wait(|| stage(&attempt) == Stage::Ready);
    let state = attempt.state.clone();
    let (pid, leader) = state.lock().unwrap().pids[0];
    let panic = std::panic::catch_unwind(|| {
        let _guard = state.lock().unwrap();
        panic!("synthetic failure while reading progress");
    });
    assert!(panic.is_err());
    attempt.clear_output();
    drop(attempt);
    assert!(TcpStream::connect(addr).is_err());
    assert!(exited(pid).is_err() && exited(leader).is_err());
}

#[test]
fn a_clean_exit_while_another_row_waits_fails_the_whole_opening() {
    let (root, conn) = fixture();
    let list = setup(&[
        ("FIXTURE_KIND=route fixture", true),
        ("FIXTURE_KIND=later fixture", false),
    ]);
    let attempt = Attempt::start(root.clone(), list, conn, |_| panic!());
    let home = root.join("fixture home");
    wait(|| home.join("route").exists() && home.join("later").exists());
    fs::write(home.join("finish"), "").unwrap();
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Command(1)));
}

#[test]
fn localhost_pins_the_answering_family_and_checks_every_loopback_address() {
    let (root, mut conn) = fixture();
    conn.fields.host = "localhost".into();
    let list = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |driver| {
        assert_eq!(driver.fields.host, "127.0.0.1");
        assert_eq!(driver.fields.verified_name(), "db.example.com");
        Ok("analyst".into())
    });
    wait(|| stage(&attempt) == Stage::Ready);
    let collision = Attempt::start(root, list, conn, |_| panic!());
    wait(|| collision.finished());
    assert_eq!(stage(&collision), Stage::Failed(Failure::Taken));
    assert!(attempt.state.lock().unwrap().ready());
}

#[test]
fn conflict_unsupported_shell_and_cancel_never_reach_the_driver() {
    let (root, mut conn) = fixture();
    let port = TcpListener::bind("127.0.0.1:0").unwrap();
    conn.fields.port = port.local_addr().unwrap().port();
    let mut list = setup(&[("FIXTURE_KIND=first fixture", true)]);
    let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |_| panic!());
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Taken));
    assert!(!root.join("fixture home/first").exists());
    assert!(TcpStream::connect(port.local_addr().unwrap()).is_ok());
    drop(port);
    list.steps[0].keep = false;
    let unsupported = root.join("fixture home/unsupported");
    fs::write(&unsupported, "").unwrap();
    let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |_| panic!());
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Unsupported));
    fs::remove_file(unsupported).unwrap();
    let attempt = Attempt::start(root.clone(), list, conn, |_| panic!());
    let file = root.join("fixture home/first");
    wait(|| file.exists());
    let addr = fs::read_to_string(file).unwrap();
    drop(attempt);
    assert!(TcpStream::connect(addr).is_err());
}
