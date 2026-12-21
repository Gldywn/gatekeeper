use super::*;
use crate::local::Download;
use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf, sync::mpsc};
use uuid::Uuid;

fn installed() -> (PathBuf, Arc<Installation>, Snapshot) {
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let kev = Arc::new(Installation::new(&root));
    let snapshot = Download::new().fetch(&kev.store, &KEV).unwrap();
    (root, kev, snapshot)
}

fn ask(kev: &Installation, id: u64, sql: &str) -> Value {
    let line = json!({"id":id,"score":true,"state":{"sql":sql},"questions":{}});
    let mut reply = Vec::new();
    kev.serve(format!("{line}\n").as_bytes(), &mut reply)
        .unwrap();
    let mut reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["id"], id);
    reply["value"].take()
}

fn wait_for(what: &str, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < until, "{what}");
        thread::sleep(Duration::from_millis(10));
    }
}

// Our child disappears from the process table only once it is reaped.
fn gone(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == -1 }
}

fn inspected(kev: &Arc<Installation>, snapshot: &Snapshot) -> Status {
    wait_for("the check never ended", || {
        !matches!(kev.inspect(snapshot.clone()), Status::Checking)
    });
    kev.status(snapshot).unwrap()
}

#[test]
fn one_process_answers_until_it_is_idle_or_lost() {
    let (root, kev, snapshot) = installed();
    assert!(kev.pid().is_none());
    assert_eq!(ask(&kev, 1, "SELECT 1")["personal_disclosure"], 0.25);
    let first = kev.pid().unwrap();
    assert!(!ask(&kev, 2, "SELECT 2").is_null());
    assert_eq!(kev.pid(), Some(first));

    kev.expire(Duration::from_secs(60));
    assert_eq!(kev.pid(), Some(first));
    kev.expire(Duration::ZERO);
    assert!(kev.pid().is_none());
    wait_for("an idle helper stayed", || gone(first));
    assert!(!ask(&kev, 3, "SELECT 3").is_null());

    let second = kev.pid().unwrap();
    assert!(ask(&kev, 4, "SELECT fixture_crash").is_null());
    assert!(gone(second) && kev.pid().is_none());
    // The next reads stay manual instead of loading the model again and again.
    assert!(ask(&kev, 5, "SELECT 5").is_null());
    assert!(kev.pid().is_none() && kev.intact());
    kev.set(snapshot, Status::Retry(Instant::now()));
    assert!(!ask(&kev, 6, "SELECT 6").is_null());
    let last = kev.pid().unwrap();
    kev.stop_now();
    assert!(gone(last));
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn stopping_ends_an_answer_in_progress_without_waiting_for_it() {
    let (root, kev, _) = installed();
    ask(&kev, 1, "SELECT 1");
    let pid = kev.pid().unwrap();
    let (sent, answer) = mpsc::channel();
    let busy = kev.clone();
    thread::spawn(move || sent.send(ask(&busy, 2, "SELECT fixture_hang")));
    assert!(answer.recv_timeout(Duration::from_millis(300)).is_err());
    // An idle check must not wait for the answer either.
    kev.expire(Duration::ZERO);
    let started = Instant::now();
    kev.stop();
    assert!(started.elapsed() < Duration::from_millis(100));
    assert!(
        answer
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .is_null()
    );
    assert!(gone(pid));
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn a_failed_start_can_be_retried_offline_but_changed_files_need_a_new_choice() {
    let (root, kev, snapshot) = installed();
    fs::write(root.join("fail-init"), []).unwrap();
    assert!(matches!(inspected(&kev, &snapshot), Status::Retry(_)));
    assert!(ask(&kev, 1, "SELECT 1").is_null());
    fs::remove_file(root.join("fail-init")).unwrap();
    kev.set(snapshot.clone(), Status::Retry(Instant::now()));
    assert!(matches!(inspected(&kev, &snapshot), Status::Ready));
    let pid = kev.pid().unwrap();
    assert!(!ask(&kev, 2, "SELECT 2").is_null());

    let model = KEV.folders(&kev.store, snapshot.generation.id)[0].join("head.pt");
    fs::write(&model, b"abc").unwrap();
    assert!(ask(&kev, 3, "SELECT 3").is_null());
    assert!(gone(pid) && !kev.intact());
    kev.activate();
    assert!(!ask(&kev, 4, "SELECT 4").is_null());
    fs::write(&model, b"xyz").unwrap();
    kev.activate();
    assert!(ask(&kev, 5, "SELECT 5").is_null());
    kev.activate();
    assert!(ask(&kev, 6, "SELECT 6").is_null());
    let changed = KEV.current(&kev.store).unwrap();
    assert!(matches!(kev.status(&changed), Some(Status::Rejected)));
    assert!(kev.pid().is_none());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn a_stop_ends_only_the_process_that_was_running() {
    let (root, kev, snapshot) = installed();
    for id in 0..20 {
        assert!(!ask(&kev, id, "SELECT 1").is_null());
        let old = kev.pid().unwrap();
        let stopped = kev.stop();
        kev.warm();
        stopped.join().unwrap();
        wait_for("no process after the stop", || kev.pid().is_some());
        let new = kev.pid().unwrap();
        assert!(gone(old) && new != old);
        assert!(!ask(&kev, 100 + id, "SELECT 1").is_null());
        assert_eq!(kev.pid(), Some(new));
    }
    kev.stop_now();
    assert!(kev.pid().is_none());
    KEV.remove(&kev.store).unwrap();
    fs::remove_dir(root).unwrap();
}
