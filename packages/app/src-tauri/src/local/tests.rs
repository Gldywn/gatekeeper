use super::*;
use std::io::BufRead;
use std::os::unix::fs::symlink;

fn temp() -> PathBuf {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    make_dir(&path).unwrap();
    path
}

#[test]
fn signed_archive_and_both_repositories_commit_together() {
    let root = temp();
    let m = &*FIXTURE;
    let dirs = m.dirs(&root);
    let old = Download::new().fetch(&root, m).unwrap();
    let model = m.path(&root, &old);
    let runtime = dirs[1].join(old.generation.id.to_string());
    let helper = m.helper.as_ref().unwrap();
    assert_eq!(m.bytes(), helper.archive.1 + 6);
    assert_eq!(m.current(&root).unwrap(), old);
    assert!(helper.validate(&runtime, false).is_err());
    // An ad hoc test host has no team. Exercise the full Developer ID rule too.
    unsafe extern "C" {
        fn check_helper(path: *const c_char, id: *const c_char, team: *const c_char) -> i32;
    }
    let path = CString::new(runtime.join(helper.bundle).as_os_str().as_encoded_bytes()).unwrap();
    let id = CString::new(helper.identity).unwrap();
    const ERR_SEC_CS_REQ_FAILED: i32 = -67050;
    assert_eq!(
        unsafe { check_helper(path.as_ptr(), id.as_ptr(), c"ABCDE12345".as_ptr()) },
        ERR_SEC_CS_REQ_FAILED
    );
    // Simulate process loss after the first rename, then restart without fetching.
    let orphan = dirs[0].join(Uuid::new_v4().to_string());
    make_dir(&orphan).unwrap();
    make_dir(&dirs[1].join("partial")).unwrap();
    fs::write(dirs[0].join("active.new"), b"broken").unwrap();
    assert!(
        m.collect(&root, |_| Err(io::ErrorKind::StorageFull.into()))
            .is_err()
    );
    assert!(orphan.exists() && model.exists() && runtime.exists());
    m.cleanup(&root).unwrap();
    assert!(!orphan.exists() && !dirs[1].join("partial").exists());
    assert_eq!(m.current(&root).unwrap(), old);
    for failure in ["hash", "identity", "layout", "extra", "body"] {
        let mut bad = m.clone();
        let h = bad.helper.as_mut().unwrap();
        match failure {
            "hash" => h.archive.2 = "wrong",
            "identity" => h.identity = "dev.trygatekeeper.other",
            "layout" => h.files[0].0 = "../escape",
            "extra" => {
                h.files.pop();
            }
            _ => h.files[0].2 = "wrong",
        }
        assert!(Download::new().fetch(&root, &bad).is_err());
        assert_eq!(m.current(&root).unwrap(), old);
        assert_eq!(fs::read_dir(&dirs[0]).unwrap().count(), 2);
        assert_eq!(fs::read_dir(&dirs[1]).unwrap().count(), 1);
    }
    assert!(Download::default().fetch(&root, m).is_err());
    assert_eq!(m.current(&root).unwrap(), old);
    let next = Download::new().fetch(&root, m).unwrap();
    assert_ne!(next, old);
    assert!(!model.exists() && !runtime.exists());
    assert_eq!(m.current(&root).unwrap(), next);
    let mut invalid = next.generation;
    invalid.helper = Some(0);
    fs::write(
        dirs[0].join("active"),
        serde_json::to_vec(&invalid).unwrap(),
    )
    .unwrap();
    assert!(m.current(&root).is_err());
    m.remove(&root).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn initialization_failure_retains_the_first_download_and_refuses_replacement() {
    use crate::installation::{Installation, Status};
    use std::{
        sync::Arc,
        thread,
        time::{Duration, Instant},
    };

    let root = temp();
    let failure = root.join("fail-init");
    fs::write(&failure, []).unwrap();
    let m = &*FIXTURE;
    let first = Download::new().fetch(&root, m).unwrap();
    let installation = Arc::new(Installation::default());
    let inspect = || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let status = installation.inspect(&root, m, first.clone());
            if !matches!(status, Status::Checking) {
                return status;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
    };
    assert!(matches!(inspect(), Status::Retry(_)));
    assert!(Download::new().fetch(&root, m).is_err());
    assert_eq!(m.current(&root).unwrap(), first);
    let dirs = m.dirs(&root);
    assert_eq!(fs::read_dir(&dirs[0]).unwrap().count(), 2);
    assert_eq!(fs::read_dir(&dirs[1]).unwrap().count(), 1);
    fs::remove_file(failure).unwrap();
    installation.set(first.clone(), Status::Retry(Instant::now()));
    assert!(matches!(inspect(), Status::Ready));
    assert_eq!(m.current(&root).unwrap(), first);
    m.remove(&root).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn exact_inventory_and_hashes_are_required_again_on_load() {
    let root = temp();
    let m = &*FIXTURE;
    let snapshot = Download::new().fetch(&root, m).unwrap();
    let dir = m.path(&root, &snapshot);
    let helper = m.dirs(&root)[1].join(snapshot.generation.id.to_string());
    for path in [&dir, &helper] {
        let extra = path.join(".hidden");
        fs::write(&extra, b"x").unwrap();
        assert!(m.current(&root).is_err());
        fs::remove_file(extra).unwrap();
    }
    let file = dir.join("adapter/head");
    fs::write(&file, b"xyz").unwrap();
    assert!(m.verify(&root, &m.current(&root).unwrap(), None).is_err());
    fs::remove_file(&file).unwrap();
    let other = dir.join("base/config.json");
    let pin = m.repositories[0].files[0];
    verify(&other, pin, None).unwrap();
    assert!(verify(&other, pin, Some(&Download::default())).is_err());
    symlink(&other, &file).unwrap();
    assert!(m.current(&root).is_err());
    fs::remove_file(&file).unwrap();
    fs::hard_link(&other, &file).unwrap();
    assert!(m.current(&root).is_err());
    m.remove(&root).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn space_sizes_and_cancellation_cross_four_gib() {
    let root = temp();
    assert_eq!(
        space(&root, u64::MAX).unwrap_err().kind(),
        io::ErrorKind::StorageFull
    );
    let size = (1_u64 << 32) + 31;
    let file = root.join("weights");
    create(&file, false).unwrap().set_len(size).unwrap();
    let pin = ("weights", size, "bad");
    inspect(&root, &[pin], &mut vec![]).unwrap();
    let download = Download::new();
    let progress = Progress {
        download: &download,
        offset: 1u64 << 32,
    };
    assert!(received(std::ptr::from_ref(&progress).cast(), 31));
    assert_eq!(*download.progress.lock().unwrap(), Some(size));
    *download.progress.lock().unwrap() = None;
    assert!(verify(&file, pin, Some(&download)).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn redirects_are_specific_to_the_artifact() {
    unsafe extern "C" {
        fn gatekeeper_redirect(url: *const c_char, release: bool) -> bool;
    }
    for (url, hub, release) in [
        ("https://huggingface.co/path", true, false),
        ("https://a.b.hf.co/path", true, false),
        (
            "https://release-assets.githubusercontent.com/path",
            false,
            true,
        ),
        ("https://github.com/path", false, false),
        ("https://hf.co/path", false, false),
        ("https://bad-hf.co/path", false, false),
        ("https://a.hf.co.invalid/path", false, false),
        ("http://a.hf.co/path", false, false),
        ("https://user@a.hf.co/path", false, false),
        ("https://a.hf.co:9443/path", false, false),
    ] {
        let url = CString::new(url).unwrap();
        assert_eq!(unsafe { gatekeeper_redirect(url.as_ptr(), false) }, hub);
        assert_eq!(unsafe { gatekeeper_redirect(url.as_ptr(), true) }, release);
    }
}

#[test]
fn accepts_only_a_complete_verified_download() {
    use std::{
        net::TcpListener,
        thread,
        time::{Duration, Instant},
    };
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&root).unwrap();
    let files = &[(
        "bundle/file",
        3,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )];
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let source = format!("http://{}", listener.local_addr().unwrap());
    let fetch = |download: &Download| {
        Progress {
            download,
            offset: 0,
        }
        .transfer(&source, &root.join("file"), files[0], false, false)
        .and_then(|_| verify(&root.join("file"), files[0], Some(download)))
    };
    // Both destinations stay on loopback even if the delegate regresses.
    for scheme in ["http", "https"] {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let location = format!("{scheme}://{}/next", target.local_addr().unwrap());
        let download = Download {
            progress: Mutex::new(Some(0)),
        };
        thread::scope(|scope| {
            let task = scope.spawn(|| fetch(&download));
            let (mut client, _) = listener.accept().unwrap();
            for line in io::BufReader::new(&client).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(client, "HTTP/1.1 302 Found\r\nConnection: close\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n").unwrap();
            drop(client);
            let deadline = Instant::now() + Duration::from_secs(2);
            while !task.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            *download.progress.lock().unwrap() = None;
            assert!(task.join().unwrap().is_err());
            assert_eq!(
                target.accept().unwrap_err().kind(),
                io::ErrorKind::WouldBlock
            );
            assert_eq!(root.join("file").metadata().unwrap().len(), 0);
            fs::remove_file(root.join("file")).unwrap();
        });
    }
    for (payload, cancel) in [("ab", false), ("ayz", false), ("abc", true), ("abc", false)] {
        let download = Download {
            progress: Mutex::new(Some(0)),
        };
        thread::scope(|scope| {
            let task = scope.spawn(|| fetch(&download));
            let (mut client, _) = listener.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let input = io::BufReader::new(&client);
            for line in input.lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(
                client,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 3\r\n\r\na"
            )
            .unwrap();
            if cancel {
                *download.progress.lock().unwrap() = None;
                let deadline = Instant::now() + Duration::from_secs(2);
                while !task.is_finished() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                // A short body alone would also fail verification. Cancellation
                // must finish while the server is still holding the response open.
                let interrupted = task.is_finished();
                let _ = client.write_all(&payload.as_bytes()[1..]);
                assert!(interrupted);
            } else {
                client.write_all(&payload.as_bytes()[1..]).unwrap();
            }
            drop(client);
            let accepted = payload == "abc" && !cancel;
            assert_eq!(task.join().unwrap().is_ok(), accepted);
            fs::remove_file(root.join("file")).unwrap();
        });
    }
    fs::remove_dir(root).unwrap();
}
