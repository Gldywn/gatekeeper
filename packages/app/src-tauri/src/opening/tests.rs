use super::*;
use crate::{connection::Fields, profiles::Step};
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::UnixListener;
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

fn fixture_root() -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../.scratch/state")
        .join(format!("opening-fixture-{}", Uuid::new_v4()));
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
    path.canonicalize().unwrap()
}

pub(crate) fn fixture() -> (PathBuf, Connection) {
    let root = fixture_root();
    let port = fixture_port();
    fs::write(root.join("fixture home/port"), port.to_string()).unwrap();
    let conn = Connection {
        pinned: false,
        change_user: None,
        fields: Fields {
            name: "Billing".into(),
            host: "127.0.0.1".into(),
            port,
            server_name: "db.example.com".into(),
            user: "analyst".into(),
            database: "ledger".into(),
            tls: Tls::VerifyFull,
        },
        password: Uuid::new_v4().to_string(),
        ca: None,
    };
    (root, conn)
}

fn listener_address(file: PathBuf) -> SocketAddr {
    wait(|| file.exists());
    fs::read_to_string(file).unwrap().parse().unwrap()
}

#[test]
#[ignore = "group leader launched with a private lifetime socket"]
fn watch() {
    watch_group();
}

#[test]
fn losing_the_owner_socket_kills_even_a_silent_listener() {
    let root = fixture_root();
    let account = Account::resolve(&root).unwrap();
    let group = Group::spawn(&account, 1, "FIXTURE_KIND=first fixture", &root).unwrap();
    let addr = listener_address(account.home.join("first"));
    TcpStream::connect(addr).unwrap();
    group._lifetime.shutdown(std::net::Shutdown::Both).unwrap();
    wait(|| exited(group.leader) != Ok(None) && exited(group.pid) != Ok(None));
    wait(|| TcpStream::connect(addr).is_err());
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
    if kind == "socket" {
        let dir = PathBuf::from(std::env::var_os("TMPDIR").unwrap());
        let _socket = UnixListener::bind(dir.join("s".repeat(42))).unwrap();
        assert_eq!(std::env::current_dir().unwrap().parent(), home.parent());
        let meta = dir.symlink_metadata().unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.uid(), unsafe { libc::geteuid() });
        assert_eq!(meta.mode() & 0o777, 0o700);
        fs::write(home.join("tmpdir"), dir.as_os_str().as_encoded_bytes()).unwrap();
        return;
    }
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
    // Readers treat the file's existence as proof the entire address is available.
    let pending = home.join(format!("{kind}.tmp"));
    fs::write(&pending, listener.local_addr().unwrap().to_string()).unwrap();
    fs::rename(pending, home.join(&kind)).unwrap();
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
    let root = fixture_root();
    let account = Account::resolve(&root).unwrap();
    let group = Group::spawn(&account, 1, r#"FIXTURE_KIND=detached exec "$HOME/helper" --ignored --exact opening::tests::helper --nocapture"#, &root).unwrap();
    let addr = listener_address(account.home.join("detached"));
    assert_eq!(unsafe { libc::getpgid(group.pid) }, group.pid);
    TcpStream::connect(addr).unwrap();
    let started = Instant::now();
    drop(group);
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(TcpStream::connect(addr).is_err());
}

#[test]
fn lookup_without_running_the_account_shell() {
    assert!(Account::lookup().is_ok());
}

#[test]
fn shell_contract_preserves_a_leading_sign_and_does_not_inherit_startup_state() {
    let root = fixture_root();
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
    let root = fixture_root();
    let account = Account::resolve(&root).unwrap();
    let line = r#"FIXTURE_KIND=first fixture & while [[ ! -e "$HOME/exit" ]]; do sleep 0.02; done; exit 0"#;
    let group = Group::spawn(&account, 1, line, &root).unwrap();
    let addr = listener_address(account.home.join("first"));
    TcpStream::connect(addr).unwrap();
    fs::write(account.home.join("exit"), "").unwrap();
    wait(|| exited(group.pid) != Ok(None));
    assert_eq!(exited(group.pid), Ok(Some(true)));
    assert!(!supervised(group.pid, group.leader));
    TcpStream::connect(addr).unwrap();
    drop(group);
    wait(|| TcpStream::connect(addr).is_err());
}

#[test]
fn pinning_to_loopback_does_not_make_a_host_eligible_for_tls_retry() {
    let (root, mut conn) = fixture();
    // The system resolves this shorthand to loopback, but it isn't a literal IP in the form.
    conn.fields.host = "127.1".into();
    let list = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root, list, conn, |route| {
        assert!(route.fields.local());
        Err(Cause::NoTls)
    });
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(
        stage(&attempt),
        Stage::Failed(Failure::Probe(Cause::NoTls, false))
    );
}

#[test]
fn verification_failure_and_listener_loss_never_relaunch() {
    let (root, conn) = fixture();
    let list = setup(&[("FIXTURE_KIND=route fixture", true)]);
    let attempt = Attempt::start(root.clone(), list.clone(), conn.clone(), |_| {
        Err(Cause::Verification)
    });
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(
        stage(&attempt),
        Stage::Failed(Failure::Probe(Cause::Verification, true))
    );
    drop(attempt);
    let attempt = Attempt::start(root.clone(), list, conn, |_| Ok(()));
    wait(|| stage(&attempt) == Stage::Ready);
    fs::write(root.join("fixture home/finish"), "").unwrap();
    wait(|| matches!(stage(&attempt), Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Failed(Failure::Command(1)));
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
fn a_setup_command_can_bind_a_socket_under_tmpdir() {
    let (root, conn) = fixture();
    assert!(root.as_os_str().len() >= 66);
    let home = root.join("fixture home");
    let list = setup(&[
        ("FIXTURE_KIND=socket fixture", false),
        ("FIXTURE_KIND=route fixture", true),
    ]);
    let attempt = Attempt::start(root, list, conn, |_| Ok(()));
    wait(|| matches!(stage(&attempt), Stage::Ready | Stage::Failed(_)));
    assert_eq!(
        stage(&attempt),
        Stage::Ready,
        "{}",
        attempt.state.lock().unwrap().output()
    );
    let dir = fs::read_to_string(home.join("tmpdir")).unwrap();
    assert_eq!(dir.len(), 33);
    assert!(!Path::new(&dir).exists());
}

#[test]
fn a_command_never_reuses_a_directory_or_follows_a_link() {
    let root = fixture_root();
    let id = Uuid::new_v4().as_u64_pair().1;
    let temp = PathBuf::from(format!("/private/tmp/gkc-{id:016x}"));
    fs::DirBuilder::new().mode(0o700).create(&temp).unwrap();
    assert!(CommandDirs::create(&root, id).is_err());
    fs::remove_dir(&temp).unwrap();
    symlink(root.join("fixture home"), &temp).unwrap();
    assert!(CommandDirs::create(&root, id).is_err());
    let cwd = root.join(format!("command-{id:016x}"));
    fs::create_dir(&cwd).unwrap();
    clean_commands(&root);
    assert!(!cwd.exists() && temp.is_symlink() && root.join("fixture home/zsh").exists());
    fs::remove_file(temp).unwrap();
    let dirs = CommandDirs::create(&root, id).unwrap();
    fs::set_permissions(&dirs.temp, fs::Permissions::from_mode(0o755)).unwrap();
    let path = dirs.temp.clone();
    drop(dirs);
    assert!(!cwd.exists() && !path.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cleanup_waits_for_mounted_volumes_and_a_readable_mount_table() {
    let root = fixture_root();
    let dirs = CommandDirs::create(&root, Uuid::new_v4().as_u64_pair().1).unwrap();
    let file = dirs.temp.join("file");
    fs::write(&file, []).unwrap();
    dirs.remove_unmounted(&[]);
    for path in [
        &dirs.temp,
        &dirs.cwd,
        &dirs.temp.join("volume"),
        &dirs.cwd.join("volume"),
        &Path::new("/tmp")
            .join(dirs.temp.file_name().unwrap())
            .join("volume"),
        &Path::new("/System/Volumes/Data").join(dirs.cwd.strip_prefix("/").unwrap()),
    ] {
        let mut mount: libc::statfs = unsafe { std::mem::zeroed() };
        for (c, byte) in mount
            .f_mntonname
            .iter_mut()
            .zip(path.as_os_str().as_bytes())
        {
            *c = *byte as libc::c_char;
        }
        dirs.remove_unmounted(&[mount]);
        assert!(file.is_file() && dirs.cwd.is_dir());
    }
    drop(dirs);
    assert!(!file.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "killed by the restart test"]
fn running_command() {
    let root = PathBuf::from(std::env::var_os("OPENING_ROOT").unwrap());
    let _launch = crate::launch::Launch::acquire(&root).unwrap();
    let account = Account::resolve(&root).unwrap();
    let line = r#"touch "$TMPDIR/file" && ln -s "$HOME" "$TMPDIR/link" && echo "$TMPDIR" > "$HOME/dir" && sleep 15"#;
    let _group = Group::spawn(&account, 1, line, &root).unwrap();
    thread::sleep(Duration::from_secs(15));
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
        Ok(())
    });
    wait(|| matches!(stage(&attempt), Stage::Ready | Stage::Failed(_)));
    assert_eq!(stage(&attempt), Stage::Ready);
    assert!(attempt.state.lock().unwrap().ready());
    assert!(!attempt.state.lock().unwrap().has_output());
    assert_eq!(
        fs::read_to_string(home.join("quoted")).unwrap(),
        "a b $&\"c"
    );
    let first = listener_address(home.join("first"));
    TcpStream::connect(first).unwrap();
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
    let attempt = Attempt::start(root, list, conn, |_| Ok(()));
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
        Ok(())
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
    let addr = listener_address(root.join("fixture home/first"));
    drop(attempt);
    assert!(TcpStream::connect(addr).is_err());
}

#[test]
fn only_a_form_test_carries_a_check_and_hands_over_what_the_server_showed() {
    use crate::connection::Presented;
    use crate::trust::{Check, Refusal};
    let missing = || Box::new(Presented::Missing("Example Cloud Root CA".into()));
    for check in [
        None,
        Some(Check::Chosen),
        Some(Check::Read),
        Some(Check::Proof),
    ] {
        let (root, conn) = fixture();
        let server = TcpListener::bind(("127.0.0.1", conn.fields.port)).unwrap();
        let list = setup(&[("true", false)]);
        let attempt = Attempt::ask(root.clone(), list, conn, check, move |_, asked| {
            assert_eq!(asked, check);
            Err(Refusal {
                cause: Cause::Untrusted,
                certificate: Some(missing()),
            })
        });
        wait(|| attempt.finished());
        assert_eq!(
            attempt.state.lock().unwrap().stage,
            Stage::Failed(Failure::Probe(Cause::Untrusted, true))
        );
        assert_eq!(*attempt.certificate.lock().unwrap(), Some(missing()));
        drop(server);
        drop(attempt);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
#[ignore = "runs an agent for the service, see service/ask.rs"]
fn agent() {
    // The runner's own words went elsewhere. The agent speaks on the output it was given.
    unsafe {
        libc::dup2(4, 1);
        libc::close(4);
    }
    watch_agent(std::env::args_os().skip_while(|arg| arg != "--").skip(1));
}

#[test]
fn the_environment_is_the_one_the_persons_terminal_has() {
    let root = fixture_root();
    let home = root.join("fixture home");
    let stop = AtomicBool::new(false);
    fs::write(
        home.join(".zshrc"),
        "echo 'Welcome=back'; echo oops >&2\nexport TOKEN='a=b\nsecond line' EMPTY=\nPRIVATE=not-exported\n",
    )
    .unwrap();
    let env = environment(&root, &stop).unwrap();
    assert_eq!(env["TOKEN"], "a=b\nsecond line");
    assert_eq!(env["EMPTY"], "");
    assert_eq!(env["HOME"], home.to_str().unwrap());
    assert_eq!(env["FIXTURE_LOGIN"], "yes");
    assert!(env["PATH"].contains("/usr/bin"));
    for name in ["PRIVATE", "Welcome", "CARGO_MANIFEST_DIR"] {
        assert!(!env.contains_key(name), "{name}");
    }
    // A startup file that hangs, one that floods, and an app that quits.
    let at = Instant::now();
    fs::write(home.join(".zshrc"), "sleep 30\n").unwrap();
    assert!(environment(&root, &stop).is_err());
    fs::write(home.join(".zshrc"), "yes\n").unwrap();
    assert!(environment(&root, &stop).is_err());
    fs::write(home.join(".zshrc"), "sleep 30\n").unwrap();
    stop.store(true, Ordering::Release);
    assert!(environment(&root, &stop).is_err());
    assert!(at.elapsed() < Duration::from_secs(15));
    fs::write(home.join("unsupported"), "").unwrap();
    assert!(environment(&root, &AtomicBool::new(false)).is_err());
}

#[test]
fn only_a_failure_keeps_what_the_commands_printed() {
    let talks = "echo working; sleep 20";
    let up = ("echo ready", false);
    // Cancelled at the first command, at the second, before the address answers and at the check.
    for (steps, listens, at) in [
        (vec![(talks, false), up], false, Stage::Running(1)),
        (vec![up, (talks, false)], false, Stage::Running(2)),
        (vec![up], false, Stage::Waiting),
        (vec![up], true, Stage::Checking),
    ] {
        let (root, conn) = fixture();
        let _server = listens.then(|| TcpListener::bind(("127.0.0.1", conn.fields.port)).unwrap());
        let attempt = Attempt::start(root, setup(&steps), conn, |_| {
            thread::sleep(Duration::from_millis(500));
            Ok(())
        });
        wait(|| stage(&attempt) == at && attempt.state.lock().unwrap().has_output());
        attempt.cancel();
        wait(|| attempt.finished());
        assert_eq!(stage(&attempt), Stage::Cancelled);
        assert!(attempt.state.lock().unwrap().tail.is_none(), "{at:?}");
    }
    // It says something and stops, never ends, or leaves an address that never answers.
    for (line, failure) in [
        ("echo working; exit 4", Failure::Command(1)),
        (talks, Failure::Command(1)),
        ("echo working", Failure::Timeout),
    ] {
        let (root, conn) = fixture();
        let attempt = Attempt::start(root, setup(&[(line, false)]), conn, |_| panic!());
        wait(|| attempt.finished());
        assert_eq!(stage(&attempt), Stage::Failed(failure));
        assert_eq!(attempt.state.lock().unwrap().output(), "working\n");
    }
    let (root, conn) = fixture();
    let _server = TcpListener::bind(("127.0.0.1", conn.fields.port)).unwrap();
    let attempt = Attempt::start(root, setup(&[up]), conn, |_| Ok(()));
    wait(|| stage(&attempt) == Stage::Ready);
    assert!(attempt.state.lock().unwrap().tail.is_none());
}
