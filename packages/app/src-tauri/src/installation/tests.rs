use super::*;
use crate::local::Download;
use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf, process::Command, sync::mpsc};
use uuid::Uuid;

fn installed() -> (PathBuf, Arc<Installation>, Snapshot) {
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let kev = Arc::new(Installation::new(&root));
    let snapshot = Download::new().fetch(&kev.store, &KEV).unwrap();
    (root, kev, snapshot)
}

fn ask(kev: &Installation, id: u64, sql: &str) -> Value {
    let line = json!({"id":id,"score":true,"state":{"sql":sql},"questions":{"identity":{}}});
    let mut reply = Vec::new();
    kev.serve(format!("{line}\n").as_bytes(), &mut reply)
        .unwrap();
    let mut reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["id"], id);
    reply["value"].take()
}

fn wait_for(what: &str, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < until, "{what}");
        thread::sleep(Duration::from_millis(10));
    }
}

// The processes the fixture noted in one file, each from the moment it had its first request.
fn noted(root: &Path, name: &str) -> Vec<i32> {
    let text = fs::read_to_string(root.join(name)).unwrap_or_default();
    text.lines().map(|pid| pid.parse().unwrap()).collect()
}

fn load(kev: &Arc<Installation>) {
    wait_for("the load never settled", || kev.settled());
}

fn idle(kev: &Installation) {
    wait_for("work never ended", || kev.idle());
}

// Our child disappears from the process table only once it is reaped.
fn gone(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == -1 }
}

fn inspected(kev: &Arc<Installation>, snapshot: &Snapshot) -> Option<Status> {
    kev.inspect(snapshot.clone(), kev.asked());
    idle(kev);
    kev.status(snapshot)
}

#[test]
fn one_process_answers_until_it_is_idle_or_lost() {
    let (root, kev, snapshot) = installed();
    // Neither a read nor a look at the state starts the model.
    assert!(ask(&kev, 1, "SELECT 1").is_null());
    assert!(kev.status(&snapshot).is_none() && kev.pid().is_none());
    load(&kev);
    assert_eq!(ask(&kev, 1, "SELECT 1")["identity"], 0.25);
    let first = kev.pid().unwrap();
    load(&kev);
    assert!(!ask(&kev, 2, "SELECT 2").is_null());
    assert_eq!(kev.pid(), Some(first));

    kev.expire(Duration::from_secs(60));
    assert_eq!(kev.pid(), Some(first));
    kev.expire(Duration::ZERO);
    assert!(kev.pid().is_none());
    wait_for("an idle helper stayed", || gone(first));
    load(&kev);
    assert!(!ask(&kev, 3, "SELECT 3").is_null());

    let second = kev.pid().unwrap();
    assert!(ask(&kev, 4, "SELECT fixture_crash").is_null());
    assert!(gone(second) && kev.pid().is_none());
    // The next reads stay manual instead of loading the model again and again.
    load(&kev);
    assert!(ask(&kev, 5, "SELECT 5").is_null());
    assert!(kev.pid().is_none() && kev.intact());
    kev.set(snapshot, Status::Retry(Instant::now()));
    load(&kev);
    assert!(!ask(&kev, 6, "SELECT 6").is_null());
    let last = kev.pid().unwrap();
    assert!(kev.stop_now() && gone(last));
    assert_eq!(noted(&root, "starts"), [first, second, last]);
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn stopping_ends_an_answer_in_progress_without_waiting_for_it() {
    let (root, kev, snapshot) = installed();
    load(&kev);
    let pid = kev.pid().unwrap();
    let (sent, answer) = mpsc::channel();
    let busy = kev.clone();
    thread::spawn(move || sent.send(ask(&busy, 2, "SELECT fixture_hang")));
    wait_for("never asked", || noted(&root, "hangs") == [pid]);
    // An idle check must not wait for the answer either.
    kev.expire(Duration::ZERO);
    assert!(!gone(pid));
    let started = Instant::now();
    kev.stop();
    assert!(started.elapsed() < Duration::from_millis(100));
    let answer = answer.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(answer.is_null() && gone(pid));
    // A stop is no failure, so the next load need not wait.
    assert!(!matches!(kev.status(&snapshot), Some(Status::Retry(_))));
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_failed_start_can_be_retried_offline_but_changed_files_need_a_new_choice() {
    let (root, kev, snapshot) = installed();
    fs::write(root.join("fail-init"), []).unwrap();
    assert!(matches!(inspected(&kev, &snapshot), Some(Status::Retry(_))));
    load(&kev);
    assert!(ask(&kev, 1, "SELECT 1").is_null());
    fs::remove_file(root.join("fail-init")).unwrap();
    kev.set(snapshot.clone(), Status::Retry(Instant::now()));
    assert!(matches!(inspected(&kev, &snapshot), Some(Status::Ready)));
    let pid = kev.pid().unwrap();
    assert!(!ask(&kev, 2, "SELECT 2").is_null());

    let model = KEV.folders(&kev.store, snapshot.generation.id)[0].join("head.pt");
    fs::write(&model, b"abc").unwrap();
    assert!(ask(&kev, 3, "SELECT 3").is_null());
    assert!(gone(pid) && !kev.intact());
    kev.activate();
    load(&kev);
    assert!(!ask(&kev, 4, "SELECT 4").is_null());
    fs::write(&model, b"xyz").unwrap();
    for id in [5, 6] {
        kev.activate();
        load(&kev);
        assert!(ask(&kev, id, "SELECT 5").is_null());
    }
    let changed = KEV.current(&kev.store).unwrap();
    assert!(matches!(kev.status(&changed), Some(Status::Rejected)));
    assert!(kev.pid().is_none());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_stop_ends_only_the_process_that_was_running() {
    let (root, kev, _) = installed();
    for id in 0..20 {
        load(&kev);
        let old = kev.pid().unwrap();
        kev.stop();
        load(&kev);
        let new = kev.pid().unwrap();
        assert!(gone(old) && new != old);
        assert!(!ask(&kev, id, "SELECT 1").is_null());
        assert_eq!(kev.pid(), Some(new));
    }
    assert!(kev.stop_now() && kev.pid().is_none());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn work_asked_for_before_a_stop_starts_nothing_after_it() {
    let (root, kev, snapshot) = installed();
    // The check waits for the lock, so the stop always comes first.
    let slot = kev.helper.lock().unwrap();
    kev.inspect(snapshot.clone(), kev.asked());
    assert!(matches!(kev.status(&snapshot), Some(Status::Checking)));
    kev.stop();
    drop(slot);
    idle(&kev);
    assert!(kev.status(&snapshot).is_none() && kev.pid().is_none());
    // The last moment for a stop is just before the process starts.
    assert!(Helper::start(&kev, &snapshot, 0).is_err());
    assert!(noted(&root, "starts").is_empty());
    load(&kev);
    assert_eq!(noted(&root, "starts").len(), 1);
    // A removal does not touch the files while a process may use them.
    let other = Live::new(&kev.live);
    assert!(!kev.stop_now());
    drop(other);
    assert!(kev.stop_now());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_read_waiting_for_a_load_does_not_start_another_after_a_stop() {
    let (root, kev, _) = installed();
    fs::write(root.join("slow-init"), []).unwrap();
    kev.warm();
    wait_for("never started", || noted(&root, "starts").len() == 1);
    let waiting = kev.clone();
    let read = thread::spawn(move || ask(&waiting, 1, "SELECT 1"));
    kev.stop();
    wait_for("the read started another load", || read.is_finished());
    assert!(read.join().unwrap().is_null());
    idle(&kev);
    assert_eq!(noted(&root, "starts").len(), 1);
    assert!(kev.pid().is_none() && kev.stop_now());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_read_that_arrives_while_the_model_leaves_waits_for_its_next_load() {
    let (root, kev, _) = installed();
    load(&kev);
    let old = kev.pid().unwrap();
    fs::write(root.join("slow-exit"), []).unwrap();
    kev.expire(Duration::ZERO);
    // From here until the process is killed, its ending holds the lock.
    wait_for("never leaving", || kev.helper.try_lock().is_err());
    assert!(!kev.settled() && !gone(old));
    // The ending can also finish just after `warm` was turned away. The read still waits.
    let settled = kev.settled_after(|kev| {
        kev.warm();
        idle(kev);
    });
    assert!(!settled);
    load(&kev);
    assert!(gone(old));
    assert!(!ask(&kev, 1, "SELECT 1").is_null());
    fs::remove_file(root.join("slow-exit")).unwrap();
    assert!(kev.stop_now());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir_all(root).unwrap();
}

// The app of the next test: it loads the model, asks for an answer that never comes, and is
// killed meanwhile.
#[test]
#[ignore = "started by the next test"]
fn an_app_to_kill() {
    let root = PathBuf::from(std::env::var_os("KEV_APP_ROOT").unwrap());
    let kev = Arc::new(Installation::new(&root));
    load(&kev);
    ask(&kev, 1, "SELECT fixture_hang");
}

#[test]
fn the_helper_leaves_with_its_app_even_when_it_is_stuck() {
    for stuck in ["starts", "hangs"] {
        let (root, kev, _) = installed();
        if stuck == "starts" {
            fs::write(root.join("slow-init"), []).unwrap();
        }
        let mut app = Command::new(std::env::current_exe().unwrap())
            .args(["installation::tests::an_app_to_kill", "--exact"])
            .arg("--ignored")
            .env("KEV_APP_ROOT", &root)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        wait_for("never stuck", || noted(&root, stuck).len() == 1);
        let pid = noted(&root, stuck)[0];
        assert!(!gone(pid));
        app.kill().unwrap();
        app.wait().unwrap();
        wait_for("the helper outlived its app", || gone(pid));
        KEV.remove(&kev.store).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
