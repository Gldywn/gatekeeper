use super::*;
use std::{
    io::{BufRead, Write},
    os::unix::fs::{PermissionsExt, symlink},
};

fn temp() -> PathBuf {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    make_dir(&path).unwrap();
    path
}

// The app's own folder and the one it shares with the helper, apart as in a signed build.
fn split() -> (PathBuf, Store) {
    let dir = temp();
    let [root, models] = ["own", "shared"].map(|name| dir.join(name));
    make_dir(&root).unwrap();
    make_dir(&models).unwrap();
    (dir, Store { root, models })
}

fn count(dir: &Path) -> usize {
    fs::read_dir(dir).unwrap().count()
}

#[test]
fn models_and_signed_helper_commit_together() {
    let (root, store) = split();
    let dir = KEV.dir(&store);
    let shared = |mode| {
        fs::set_permissions(&store.models, fs::Permissions::from_mode(mode)).unwrap();
    };
    // A shared folder that refuses every change shows that all the checks come first.
    shared(0o500);
    for failure in ["archive", "code", "model", "size", "helper", "none"] {
        let mut bad = KEV.clone();
        let runtime = bad.runtime.as_mut().unwrap();
        match failure {
            "archive" => runtime.sha256 = "0".repeat(64),
            "code" => runtime.cdhash = "0".repeat(40),
            "model" => bad.files[0].sha256 = "0".repeat(64),
            "size" => bad.files[0].size += 1,
            "helper" => bad.runtime = None,
            _ => (),
        }
        let error = Download::new().fetch(&store, &bad).unwrap_err().kind();
        let expected = match failure {
            "helper" => io::ErrorKind::Unsupported,
            "none" => io::ErrorKind::PermissionDenied,
            _ => InvalidData,
        };
        assert_eq!(error, expected, "{failure}");
        assert!(!KEV.installed(&store).unwrap());
        assert_eq!(bad.supported(), failure != "helper");
        assert_eq!((count(&store.models), count(&dir)), (0, 0));
    }
    shared(0o700);
    assert!(Download::default().fetch(&store, &KEV).is_err());
    let first = Download::new().fetch(&store, &KEV).unwrap();
    let id = first.generation.id;
    assert_eq!(KEV.current(&store).unwrap(), first);
    assert_eq!((count(&store.models), count(&dir)), (1, 2));
    assert_eq!(
        KEV.bytes(),
        KEV.runtime.as_ref().unwrap().size + KEV.files.len() as u64 * 3
    );
    // Only a removal makes room for another download.
    assert!(Download::new().fetch(&store, &KEV).is_err());
    assert_eq!(KEV.current(&store).unwrap(), first);

    // Simulate process loss after both moves, then restart without fetching.
    let lost = KEV.folders(&store, Uuid::new_v4());
    for folder in &lost {
        make_dir(folder).unwrap();
    }
    make_dir(&dir.join("partial")).unwrap();
    fs::write(dir.join("active.new"), b"broken").unwrap();
    assert!(
        KEV.collect(&store, |_| Err(io::ErrorKind::StorageFull.into()))
            .is_err()
    );
    assert!(lost.iter().all(|d| d.exists()));
    assert!(KEV.folders(&store, id).iter().all(|d| d.exists()));
    // The app never made this one, whatever its name says.
    let [foreign, _] = KEV.folders(&store, Uuid::new_v4());
    make_dir(&foreign).unwrap();
    KEV.cleanup(&store).unwrap();
    assert!(!lost.iter().any(|d| d.exists()) && foreign.exists());
    assert_eq!((count(&store.models), count(&dir)), (2, 2));
    assert_eq!(KEV.current(&store).unwrap(), first);

    let mut moved = first.generation;
    moved.helper = 0;
    fs::write(dir.join("active"), serde_json::to_vec(&moved).unwrap()).unwrap();
    assert!(KEV.current(&store).is_err());
    KEV.remove(&store).unwrap();
    assert!(!dir.exists() && foreign.exists());
    assert_eq!(count(&store.models), 1);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_link_or_a_pipe_in_the_shared_folder_neither_leads_out_nor_waits() {
    let (root, store) = split();
    let (sent, done) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let outside = root.join("outside");
        let pipe = |path: &Path| {
            let path = c_path(path).unwrap();
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        };
        for trap in ["linked folder", "linked file", "pipe folder", "pipe file"] {
            let snapshot = Download::new().fetch(&store, &KEV).unwrap();
            let [folder, _] = KEV.folders(&store, snapshot.generation.id);
            let path = match trap {
                "linked folder" | "pipe folder" => folder,
                _ => folder.join(&KEV.files[0].path),
            };
            fs::rename(&path, &outside).unwrap();
            if trap.starts_with("linked") {
                symlink(&outside, &path).unwrap();
            } else {
                pipe(&path);
            }
            assert!(KEV.current(&store).is_err(), "accepted a {trap}");
            assert!(KEV.verify_models(&store, &snapshot).is_err());
            KEV.remove(&store).unwrap();
            assert_eq!(count(&store.models), 0);
            if outside.is_dir() {
                assert_eq!(count(&outside), KEV.files.len());
                fs::remove_dir_all(&outside).unwrap();
            } else {
                fs::remove_file(&outside).unwrap();
            }
        }
        fs::remove_dir_all(root).unwrap();
        sent.send(()).unwrap();
    });
    done.recv_timeout(Duration::from_secs(30))
        .expect("failed, or waited on a pipe");
}

#[test]
fn models_never_cross_volumes() {
    let (root, mut store) = split();
    store.models = "/dev".into();
    let error = Download::new().fetch(&store, &KEV).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::CrossesDevices);
    assert_eq!(count(&KEV.dir(&store)), 0);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn the_helper_must_be_the_pinned_code_and_nothing_else() {
    unsafe extern "C" {
        fn check_helper(path: *const c_char, id: *const c_char, team: *const c_char) -> i32;
    }
    const ERR_SEC_CS_REQ_FAILED: i32 = -67050;
    let root = temp();
    let store = Store::new(&root);
    let id = Download::new().fetch(&store, &KEV).unwrap().generation.id;
    let bundle = KEV.bundle(&store, id);
    KEV.verify_helper(&store, id).unwrap();
    // An ad hoc test host has no team. Exercise the full Developer ID rule too.
    let path = c_path(&bundle).unwrap();
    assert_eq!(
        unsafe {
            check_helper(
                path.as_ptr(),
                c"dev.trygatekeeper.fixture".as_ptr(),
                c"ABCDE12345".as_ptr(),
            )
        },
        ERR_SEC_CS_REQ_FAILED
    );
    for hash in ["", "\" or true", &"0".repeat(40)] {
        let mut other = KEV.clone();
        other.runtime.as_mut().unwrap().cdhash = hash.to_string();
        assert!(other.verify_helper(&store, id).is_err());
    }
    assert!(KEV.verify_process(std::process::id() as i32).is_err());

    let extra = bundle.join("Contents/Resources");
    fs::create_dir(&extra).unwrap();
    fs::write(extra.join("added.py"), b"x").unwrap();
    assert!(KEV.verify_helper(&store, id).is_err());
    fs::remove_dir_all(extra).unwrap();
    KEV.verify_helper(&store, id).unwrap();
    let plist = bundle.join("Contents/Info.plist");
    let mut text = fs::read(&plist).unwrap();
    text.push(b'\n');
    fs::write(&plist, text).unwrap();
    assert!(KEV.verify_helper(&store, id).is_err());
    let beside = bundle.with_file_name("Other.app");
    fs::create_dir(&beside).unwrap();
    assert!(KEV.current(&store).is_err());
    KEV.remove(&store).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn exact_inventory_and_hashes_are_required_again_on_load() {
    let root = temp();
    let store = Store::new(&root);
    let snapshot = Download::new().fetch(&store, &KEV).unwrap();
    let [dir, _] = KEV.folders(&store, snapshot.generation.id);
    let extra = dir.join(".hidden");
    fs::write(&extra, b"x").unwrap();
    assert!(KEV.current(&store).is_err());
    fs::remove_file(extra).unwrap();
    let file = dir.join(&KEV.files[1].path);
    fs::write(&file, b"xyz").unwrap();
    let changed = KEV.current(&store).unwrap();
    assert_ne!(changed, snapshot);
    assert!(KEV.verify_models(&store, &changed).is_err());
    fs::remove_file(&file).unwrap();
    let pin = &KEV.files[0];
    let other = dir.join(&pin.path);
    verify(&other, &pin.sha256, None).unwrap();
    assert!(verify(&other, &pin.sha256, Some(&Download::default())).is_err());
    symlink(&other, &file).unwrap();
    assert!(KEV.current(&store).is_err());
    fs::remove_file(&file).unwrap();
    fs::hard_link(&other, &file).unwrap();
    assert!(KEV.current(&store).is_err());
    KEV.remove(&store).unwrap();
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
    let store = Store::new(&root);
    let id = Download::new().fetch(&store, &KEV).unwrap().generation.id;
    let mut large = KEV.clone();
    large.files[0].size = size;
    let file = KEV.folders(&store, id)[0].join(&large.files[0].path);
    File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_len(size)
        .unwrap();
    assert!(KEV.current(&store).is_err());
    large.current(&store).unwrap();
    let download = Download::new();
    let progress = Progress {
        download: &download,
        offset: 1u64 << 32,
    };
    assert!(received(std::ptr::from_ref(&progress).cast(), 31));
    assert_eq!(*download.progress.lock().unwrap(), Some(size));
    *download.progress.lock().unwrap() = None;
    assert!(verify(&file, &large.files[0].sha256, Some(&download)).is_err());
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
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let pin = Pin {
        path: "bundle-file".into(),
        url: format!("http://{}/bundle-file", listener.local_addr().unwrap()),
        size: 3,
        sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into(),
    };
    let fetch = |download: &Download| {
        Progress {
            download,
            offset: 0,
        }
        .transfer(&pin, &root.join("file"), false)
        .and_then(|_| verify(&root.join("file"), &pin.sha256, Some(download)))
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

#[test]
fn a_mac_with_too_little_memory_is_not_offered_the_download() {
    assert!(!fits(16 << 30));
    assert!(fits(24 << 30));
    assert!(sysctl::<u64>(c"hw.memsize").unwrap() > 1 << 30);
    assert!(sysctl::<u64>(c"hw.missing").is_none());
    assert!(sysctl::<i32>(c"hw.memsize").is_none());
}
