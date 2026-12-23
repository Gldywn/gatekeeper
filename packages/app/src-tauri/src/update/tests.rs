use super::*;
use std::collections::HashMap;
use std::ffi::{CStr, c_char};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use tauri_plugin_updater::Updater;

const ID: &CStr = c"dev.trygatekeeper.test";
const ERR_SEC_CS_REQ_FAILED: i32 = -67050;
const ARCHIVE: &str = "/releases/download/v1.4.1/Gatekeeper.app.tar.gz";
const STALLED: &str = ".stall";
const PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>gatekeeper-app</string>
<key>CFBundleIdentifier</key><string>dev.trygatekeeper.test</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
"#;

unsafe extern "C" {
    fn check_helper(path: *const c_char, id: *const c_char, team: *const c_char) -> i32;
    fn requirement_text(
        id: *const c_char,
        team: *const c_char,
        text: *mut c_char,
        size: usize,
    ) -> bool;
}

// An ad hoc test host has no team: a null team checks the identifier alone.
fn status(bundle: &Path, team: *const c_char) -> i32 {
    let path = CString::new(bundle.as_os_str().as_encoded_bytes()).unwrap();
    unsafe { check_helper(path.as_ptr(), ID.as_ptr(), team) }
}

pub(crate) fn same_identifier(bundle: &Path) -> bool {
    status(bundle, std::ptr::null()) == 0
}

fn cli() -> Command {
    let mut command =
        Command::new(Path::new(env!("CARGO_MANIFEST_DIR")).join("../node_modules/.bin/tauri"));
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .env_remove("TAURI_SIGNING_PRIVATE_KEY")
        .env_remove("TAURI_SIGNING_PRIVATE_KEY_PATH")
        .env_remove("TAURI_SIGNING_PRIVATE_KEY_PASSWORD");
    command
}

pub(crate) fn temp() -> PathBuf {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    dir.canonicalize().unwrap()
}

// Each CLI call starts Node: one release at a time keeps the timed opening tests on time.
static TURN: Mutex<()> = Mutex::new(());

// Holds manifest answers until opened, so a test controls when a check finishes.
#[derive(Default)]
pub(crate) struct Gate {
    closed: Mutex<bool>,
    opened: std::sync::Condvar,
}

impl Gate {
    pub(crate) fn close(&self) {
        *self.closed.lock().unwrap() = true;
    }

    pub(crate) fn open(&self) {
        *self.closed.lock().unwrap() = false;
        self.opened.notify_all();
    }

    fn pass(&self) {
        let closed = self.closed.lock().unwrap();
        drop(self.opened.wait_while(closed, |closed| *closed).unwrap());
    }
}

pub(crate) struct Release {
    _turn: std::sync::MutexGuard<'static, ()>,
    dir: PathBuf,
    key: PathBuf,
    pubkey: String,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    pub(crate) requests: Arc<Mutex<Vec<String>>>,
    pub(crate) gate: Arc<Gate>,
    // Takes the connection of the next manifest request, for a test that watches it close.
    watch: Arc<Mutex<Option<mpsc::Sender<TcpStream>>>>,
    trickle: Arc<std::sync::atomic::AtomicBool>,
    url: String,
}

impl Drop for Release {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl Release {
    pub(crate) fn new() -> Self {
        let turn = TURN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = temp();
        let key = dir.join("updater.key");
        let generated = cli()
            .args(["signer", "generate", "--ci", "-w"])
            .arg(&key)
            .status();
        assert!(generated.unwrap().success());
        let pubkey = fs::read_to_string(key.with_extension("key.pub")).unwrap();
        let files = Arc::<Mutex<HashMap<String, Vec<u8>>>>::default();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::<Mutex<Vec<String>>>::default();
        let gate = Arc::<Gate>::default();
        let watch = Arc::<Mutex<Option<mpsc::Sender<TcpStream>>>>::default();
        let trickle = Arc::<std::sync::atomic::AtomicBool>::default();
        let server = (
            files.clone(),
            requests.clone(),
            gate.clone(),
            watch.clone(),
            trickle.clone(),
        );
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let (served, asked, gate, watch, trickle) = server.clone();
                std::thread::spawn(move || {
                    let mut request = Vec::new();
                    let mut byte = [0];
                    while !request.ends_with(b"\r\n\r\n")
                        && stream.read(&mut byte).is_ok_and(|n| n == 1)
                    {
                        request.push(byte[0]);
                    }
                    let path = String::from_utf8_lossy(&request)
                        .split(' ')
                        .nth(1)
                        .unwrap_or_default()
                        .to_owned();
                    let manifest = path == "/latest.json";
                    if manifest && let Some(watch) = watch.lock().unwrap().take() {
                        let _ = watch.send(stream.try_clone().unwrap());
                    }
                    asked.lock().unwrap().push(path.clone());
                    if manifest {
                        gate.pass();
                    }
                    let body = served.lock().unwrap().get(&path).cloned();
                    let (status, body) =
                        body.map_or(("404 Not Found", Vec::new()), |b| ("200 OK", b));
                    // A trickle sends one byte, then nothing for longer than any test.
                    let stalled = path.ends_with(STALLED)
                        || manifest && trickle.load(std::sync::atomic::Ordering::Acquire);
                    let length = if stalled { body.len() * 2 } else { body.len() };
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
                    );
                    if stalled {
                        let _ = stream.write_all(&body[..1]);
                        std::thread::sleep(Duration::from_secs(10));
                    }
                    let _ = stream.write_all(&body);
                });
            }
        });
        Self {
            _turn: turn,
            dir,
            key,
            pubkey,
            files,
            requests,
            gate,
            watch,
            trickle,
            url,
        }
    }

    pub(crate) fn sign(&self, archive: &[u8], version: &str) -> String {
        self.sign_with(archive, &["--app-version", version])
    }

    // The trusted comment then names no version, as with releases signed before the CLI did.
    fn sign_unversioned(&self, archive: &[u8]) -> String {
        self.sign_with(archive, &[])
    }

    fn sign_with(&self, archive: &[u8], args: &[&str]) -> String {
        let file = self
            .dir
            .join(format!("{}.tar.gz", uuid::Uuid::new_v4().simple()));
        fs::write(&file, archive).unwrap();
        let signed = cli()
            .args(["signer", "sign", "-f"])
            .arg(&self.key)
            .args(["-p", ""])
            .args(args)
            .arg(&file)
            .status();
        assert!(signed.unwrap().success());
        fs::read_to_string(file.with_extension("gz.sig")).unwrap()
    }

    pub(crate) fn publish(&self, version: &str, archive: &[u8], signature: &str) {
        self.announce(version, ARCHIVE, archive, signature);
    }

    fn announce(&self, version: &str, path: &str, archive: &[u8], signature: &str) {
        let manifest = json!({"version": version, "platforms": {"darwin-aarch64": {
            "url": format!("{}{path}", self.url), "signature": signature}}});
        let mut files = self.files.lock().unwrap();
        files.insert("/latest.json".into(), manifest.to_string().into_bytes());
        files.insert(path.into(), archive.to_vec());
    }

    pub(crate) fn stage(
        &self,
        update: Update,
        app: &Path,
        accept: impl Fn(&Path) -> bool,
    ) -> Result<Staged, Cause> {
        self.stage_within(update, app, DOWNLOAD, accept)
    }

    // The loopback server stands in for this repository's releases.
    fn stage_within(
        &self,
        update: Update,
        app: &Path,
        limit: Duration,
        accept: impl Fn(&Path) -> bool,
    ) -> Result<Staged, Cause> {
        let source = format!("{}/releases/download/", self.url);
        let path = app.to_path_buf();
        tauri::async_runtime::block_on(Staged::download(update, path, &source, limit, accept))
    }

    // The app's own updater settings, with the throwaway key and the loopback endpoint.
    pub(crate) fn app(&self) -> tauri::App<tauri::test::MockRuntime> {
        let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let mut settings = config["plugins"]["updater"].clone();
        settings["pubkey"] = json!(self.pubkey);
        settings["endpoints"] = json!([format!("{}/latest.json", self.url)]);
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), settings);
        context.package_info_mut().version = "1.4.0".parse().unwrap();
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    pub(crate) fn updater(&self, app: &Path) -> Updater {
        self.updater_within(app, CHECK)
    }

    fn updater_within(&self, app: &Path, limit: Duration) -> Updater {
        let builder = self.app().updater_builder();
        let builder = builder.executable_path(app.join("Contents/MacOS/gatekeeper-app"));
        settings(builder.no_proxy(), limit).build().unwrap()
    }

    pub(crate) fn bundle(&self, release: &str) -> PathBuf {
        bundle_in(&self.dir, release, ID)
    }
}

// An ad hoc signed bundle that names the release it comes from.
fn bundle_in(dir: &Path, release: &str, id: &CStr) -> PathBuf {
    let app = dir.join(release).join("Gatekeeper.app");
    let contents = app.join("Contents");
    fs::create_dir_all(contents.join("MacOS")).unwrap();
    fs::create_dir_all(contents.join("Resources")).unwrap();
    fs::write(contents.join("Info.plist"), PLIST).unwrap();
    fs::copy("/usr/bin/true", contents.join("MacOS/gatekeeper-app")).unwrap();
    fs::write(contents.join("Resources/release"), release).unwrap();
    let signed = Command::new("/usr/bin/codesign")
        .args(["--force", "--sign", "-", "--identifier"])
        .arg(id.to_str().unwrap())
        .arg(&app)
        .stderr(Stdio::null())
        .status();
    assert!(signed.unwrap().success());
    app
}

fn gzip() -> tar::Builder<flate2::write::GzEncoder<Vec<u8>>> {
    tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
    ))
}

pub(crate) fn archive(app: &Path) -> Vec<u8> {
    let mut tar = gzip();
    tar.append_dir_all("Gatekeeper.app", app).unwrap();
    tar.into_inner().unwrap().finish().unwrap()
}

// tar::Builder refuses `..` and checks links. The plugin would not, so write headers by hand.
fn raw(entries: &[(&str, tar::EntryType, &str)]) -> Vec<u8> {
    let mut tar = gzip();
    for (name, kind, link) in entries {
        let mut header = tar::Header::new_gnu();
        header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
        header.as_old_mut().linkname[..link.len()].copy_from_slice(link.as_bytes());
        header.set_entry_type(*kind);
        header.set_mode(0o755);
        let data: &[u8] = if *kind == tar::EntryType::Regular {
            b"x"
        } else {
            b""
        };
        header.set_size(data.len() as u64);
        header.set_cksum();
        tar.append(&header, data).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

fn release(app: &Path) -> String {
    fs::read_to_string(app.join("Contents/Resources/release")).unwrap()
}

pub(crate) fn check(updater: &Updater) -> Option<Update> {
    tauri::async_runtime::block_on(updater.check()).unwrap()
}

#[test]
fn stages_the_release_scripts_update_and_refuses_a_changed_byte() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = server.bundle("next");
    let run = next.parent().unwrap();
    let made = Command::new("bash")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .arg("packages/app/scripts/update.sh")
        .arg(run)
        .arg("1.4.1")
        .env("GATEKEEPER_UPDATER_KEY", &server.key)
        .stdin(Stdio::null())
        .status();
    assert!(made.unwrap().success());
    let mut manifest = fs::read_to_string(run.join("latest.json")).unwrap();
    assert!(manifest.contains(&format!("{RELEASES}v1.4.1/Gatekeeper.app.tar.gz")));
    manifest = manifest.replace("https://github.com/Gldywn/gatekeeper", &server.url);
    let bytes = fs::read(run.join("Gatekeeper.app.tar.gz")).unwrap();
    {
        let mut files = server.files.lock().unwrap();
        files.insert("/latest.json".into(), manifest.into_bytes());
        files.insert(ARCHIVE.into(), bytes);
    }
    let updater = server.updater(&installed);
    let update = check(&updater).unwrap();
    let staged = server
        .stage(update.clone(), &installed, same_identifier)
        .unwrap();
    server.files.lock().unwrap().get_mut(ARCHIVE).unwrap()[0] ^= 1;
    assert_eq!(
        server.stage(update, &installed, |_| unreachable!()).err(),
        Some("signature")
    );
    staged.install().unwrap();
    assert_eq!(release(&installed), "next");
    assert!(same_identifier(&installed));
}

#[test]
fn installs_only_a_greater_version_signed_for_it() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    let updater = server.updater(&installed);
    // Until the first app release, the latest release has no update manifest.
    assert!(tauri::async_runtime::block_on(updater.check()).is_err());
    for version in ["1.4.0", "1.3.9"] {
        server.publish(version, &next, &server.sign(&next, version));
        assert!(check(&updater).is_none());
    }
    // A manifest cannot pair the new number with an archive signed for another version.
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.2"));
    assert_eq!(
        server
            .stage(check(&updater).unwrap(), &installed, same_identifier)
            .err(),
        Some("signature")
    );
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    let staged = server
        .stage(check(&updater).unwrap(), &installed, same_identifier)
        .unwrap();
    assert_eq!(release(&installed), "installed");
    staged.install().unwrap();
    assert_eq!(release(&installed), "next");
    assert!(same_identifier(&installed));
}

#[test]
fn refuses_a_bad_signature_another_team_or_an_escape_before_install() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let updater = server.updater(&installed);
    let next = archive(&server.bundle("next"));
    let other = archive(&server.bundle("other"));
    let unreached = |_: &Path| -> bool { unreachable!("refused before the Developer ID check") };
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    server.files.lock().unwrap().remove(ARCHIVE);
    assert_eq!(
        server
            .stage(check(&updater).unwrap(), &installed, unreached)
            .err(),
        Some("download")
    );
    server.publish("1.4.1", &next, &server.sign(&other, "1.4.1"));
    assert_eq!(
        server
            .stage(check(&updater).unwrap(), &installed, unreached)
            .err(),
        Some("signature")
    );
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    let update = check(&updater).unwrap();
    let checked = std::cell::Cell::new(0);
    let another_team = |bundle: &Path| {
        checked.set(checked.get() + 1);
        assert!(same_identifier(bundle));
        assert_eq!(
            status(bundle, c"ABCDE12345".as_ptr()),
            ERR_SEC_CS_REQ_FAILED
        );
        false
    };
    assert_eq!(
        server.stage(update.clone(), &installed, another_team).err(),
        Some("signature")
    );
    // This ad hoc host has no team, so the app's own check accepts nothing.
    assert!(!unsafe { update_team() });
    let own = |bundle: &Path| {
        checked.set(checked.get() + 1);
        accepted(bundle)
    };
    assert_eq!(
        server.stage(update, &installed, own).err(),
        Some("signature")
    );
    assert_eq!(checked.get(), 2);
    let escape = format!("escape-{}", uuid::Uuid::new_v4().simple());
    let name = format!("Gatekeeper.app/../{escape}");
    let outside = raw(&[(&name, tar::EntryType::Regular, "")]);
    server.publish("1.4.1", &outside, &server.sign(&outside, "1.4.1"));
    assert_eq!(
        server
            .stage(check(&updater).unwrap(), &installed, unreached)
            .err(),
        Some("signature")
    );
    assert!(!std::env::temp_dir().join(escape).exists());
    assert_eq!(release(&installed), "installed");
}

#[test]
fn fetches_nothing_announced_outside_the_releases() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let updater = server.updater(&installed);
    let next = archive(&server.bundle("next"));
    let unreached = |_: &Path| -> bool { unreachable!("refused before the download") };
    for path in [
        "/elsewhere/Gatekeeper.app.tar.gz",
        "/releases/download/../../elsewhere/Gatekeeper.app.tar.gz",
        "/releases/downloads/Gatekeeper.app.tar.gz",
    ] {
        server.announce("1.4.1", path, &next, &server.sign(&next, "1.4.1"));
        let update = check(&updater).unwrap();
        assert_eq!(
            server.stage(update, &installed, unreached).err(),
            Some("download")
        );
    }
    let asked = server.requests.lock().unwrap().clone();
    assert!(asked.iter().all(|path| path == "/latest.json"));
    assert_eq!(asked.len(), 3);
    assert_eq!(release(&installed), "installed");
}

#[test]
fn a_read_only_volume_cannot_take_an_update() {
    assert!(misplaced(Path::new(
        "/System/Library/CoreServices/Finder.app"
    )));
    assert!(!misplaced(&std::env::temp_dir()));
}

#[test]
fn pins_every_clause_of_the_developer_id_rule() {
    let mut text = [0 as c_char; 512];
    let team = c"ABCDE12345".as_ptr();
    assert!(unsafe { requirement_text(ID.as_ptr(), team, text.as_mut_ptr(), text.len()) });
    assert_eq!(
        unsafe { CStr::from_ptr(text.as_ptr()) }.to_str().unwrap(),
        "identifier \"dev.trygatekeeper.test\" and anchor apple generic and \
         certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and \
         certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and \
         certificate leaf[subject.OU] = ABCDE12345"
    );
    let other = bundle_in(&temp(), "other", c"dev.trygatekeeper.other");
    assert_ne!(status(&other, std::ptr::null()), 0);
}

#[test]
fn refuses_links_before_the_updater_unpacks() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let updater = server.updater(&installed);
    let unreached = |_: &Path| -> bool { unreachable!("refused before the Developer ID check") };
    // Relative, short and beside the scratch folder: a long temporary path overflows the field.
    let escape = format!("escape-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let target = format!("../../{escape}");
    for entries in [
        vec![(
            "Gatekeeper.app/Contents/link",
            tar::EntryType::Symlink,
            target.as_str(),
        )],
        vec![(
            "Gatekeeper.app/Contents/hard",
            tar::EntryType::Link,
            "/etc/hosts",
        )],
        vec![
            (
                "Gatekeeper.app/Contents/x",
                tar::EntryType::Symlink,
                target.as_str(),
            ),
            (
                "Gatekeeper.app/Contents/x/file",
                tar::EntryType::Regular,
                "",
            ),
        ],
    ] {
        let archive = raw(&entries);
        server.publish("1.4.1", &archive, &server.sign(&archive, "1.4.1"));
        assert_eq!(
            server
                .stage(check(&updater).unwrap(), &installed, unreached)
                .err(),
            Some("signature")
        );
    }
    assert!(!std::env::temp_dir().join(&escape).exists());
    assert_eq!(release(&installed), "installed");
}

#[test]
fn refuses_a_signature_that_names_no_version() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let updater = server.updater(&installed);
    let next = archive(&server.bundle("next"));
    let unreached = |_: &Path| -> bool { unreachable!("refused before the Developer ID check") };
    server.publish("1.4.1", &next, &server.sign_unversioned(&next));
    assert_eq!(
        server
            .stage(check(&updater).unwrap(), &installed, unreached)
            .err(),
        Some("signature")
    );
}

#[test]
fn gives_up_on_a_download_that_runs_out_of_time() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let updater = server.updater(&installed);
    let next = archive(&server.bundle("next"));
    let unreached = |_: &Path| -> bool { unreachable!("refused before the Developer ID check") };
    let path = format!("{ARCHIVE}{STALLED}");
    server.announce("1.4.1", &path, &next, &server.sign(&next, "1.4.1"));
    let update = check(&updater).unwrap();
    let started = std::time::Instant::now();
    let staged = server.stage_within(update, &installed, Duration::from_millis(500), unreached);
    assert_eq!(staged.err(), Some("download"));
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn gives_up_on_a_manifest_that_trickles_and_checks_again() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    let updates = Updates::new(true, false);
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    server
        .trickle
        .store(true, std::sync::atomic::Ordering::Release);
    let limit = Duration::from_millis(500);
    let started = std::time::Instant::now();
    let updater = Ok(server.updater_within(&installed, limit));
    assert_eq!(super::check(&updates, updates.started(), updater), Err(()));
    assert!(started.elapsed() < Duration::from_secs(5));
    server
        .trickle
        .store(false, std::sync::atomic::Ordering::Release);
    let updater = Ok(server.updater_within(&installed, limit));
    assert_eq!(super::check(&updates, updates.started(), updater), Ok(true));
}

#[test]
fn checks_one_at_a_time_and_offers_each_find_once() {
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    let updates = Updates::new(true, false);
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    // The launch check is in flight, held at the endpoint, when a manual check is asked for.
    server.gate.close();
    let (launch_at, manual_at) = (updates.started(), updates.started());
    let (launch, manual) = (server.updater(&installed), server.updater(&installed));
    std::thread::scope(|scope| {
        let first = scope.spawn(|| super::check(&updates, launch_at, Ok(launch)));
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while server.requests.lock().unwrap().is_empty() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        assert!(updates.checking.try_lock().is_err());
        let second = scope.spawn(|| super::check(&updates, manual_at, Ok(manual)));
        server.gate.open();
        assert_eq!(first.join().unwrap(), Ok(true));
        // The window shows the launch offer, and its dialog is open.
        assert!(updates.take_offer());
        assert_eq!(second.join().unwrap(), Ok(true));
    });
    // The manual check answered from the launch result: one request, no second offer after Later.
    assert_eq!(server.requests.lock().unwrap().len(), 1);
    assert!(!updates.take_offer());
    // A fresh manual check after Later asks again and offers again.
    let updater = Ok(server.updater(&installed));
    assert_eq!(super::check(&updates, updates.started(), updater), Ok(true));
    assert!(updates.take_offer());
    // One install at a time, until it fails or the app restarts.
    assert!(matches!(updates.begin(), Ok(Some(_))));
    assert!(updates.begin().is_err());
    updates.end();
    assert!(updates.begin().is_ok());
    updates.end();
    // A release pointed back withdraws the offer and what it found.
    server.publish("1.4.0", &next, &server.sign(&next, "1.4.0"));
    let updater = Ok(server.updater(&installed));
    assert_eq!(
        super::check(&updates, updates.started(), updater),
        Ok(false)
    );
    assert!(!updates.take_offer());
    assert!(updates.begin().is_err());
}

#[test]
fn checks_at_launch_then_once_a_day_by_the_wall_clock() {
    let launch = SystemTime::now();
    let mut next = Schedule(launch);
    assert!(next.due(launch));
    assert!(!next.due(launch + Duration::from_secs(23 * 60 * 60)));
    assert!(next.due(launch + DAY));
    assert!(!next.due(launch + DAY + Duration::from_secs(60)));
}

#[test]
fn turns_off_where_it_cannot_install() {
    assert!(!Updates::new(false, false).on());
    assert!(!Updates::new(true, true).on());
    assert!(Updates::new(true, true).listed());
    assert!(Updates::new(true, false).on());
    // The window cannot start a check in a build that never checks.
    let server = Release::new();
    for (on, misplaced, answer) in [
        (false, false, Err(())),
        (false, true, Err(())),
        (true, true, Ok(json!("misplaced"))),
    ] {
        let app = server.app();
        app.manage(Updates::new(on, misplaced));
        assert_eq!(block_on(check_now(app.handle(), Uuid::new_v4())), answer);
    }
    assert!(server.requests.lock().unwrap().is_empty());
}

// A release to find, and the app whose window asks for the checks.
fn found() -> (Release, PathBuf, tauri::App<tauri::test::MockRuntime>) {
    let server = Release::new();
    let installed = server.bundle("installed");
    let next = archive(&server.bundle("next"));
    server.publish("1.4.1", &next, &server.sign(&next, "1.4.1"));
    let app = server.app();
    app.manage(Updates::new(true, false));
    (server, installed, app)
}

fn asked(server: &Release, count: usize) {
    crate::opening::tests::wait(|| server.requests.lock().unwrap().len() == count);
}

#[test]
fn a_cancelled_check_closes_its_request_and_the_next_one_works() {
    let (server, installed, app) = found();
    let updates = app.state::<Updates>();
    let [first, second] = [Uuid::new_v4(), Uuid::new_v4()];
    server.gate.close();
    let (watch, request) = mpsc::channel();
    *server.watch.lock().unwrap() = Some(watch);
    std::thread::scope(|scope| {
        let manual = |id| {
            let (app, updater) = (app.handle(), server.updater(&installed));
            scope.spawn(move || block_on(check_manually(app, id, Ok(updater))))
        };
        let stopped = manual(first);
        asked(&server, 1);
        updates.cancel(first);
        // The endpoint has not answered yet.
        assert_eq!(stopped.join().unwrap(), Err(()));
        let mut request = request.recv().unwrap();
        request
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        assert!(matches!(request.read(&mut [0]), Ok(0)));
        assert_eq!(updates.started(), 0);
        assert!(!updates.take_offer() && updates.begin().is_err());
        let next = manual(second);
        asked(&server, 2);
        // A late or repeated cancellation names a check that is over.
        updates.cancel(first);
        server.gate.open();
        assert_eq!(next.join().unwrap(), Ok(true));
    });
    assert!(updates.take_offer());
}

#[test]
fn cancelling_a_manual_check_leaves_the_automatic_one_alone() {
    for manual_first in [true, false] {
        let (server, installed, app) = found();
        let updates = app.state::<Updates>();
        let id = Uuid::new_v4();
        let started = updates.started();
        let updater = || Ok(server.updater(&installed));
        let (one, other) = (updater(), updater());
        let handle = app.handle();
        server.gate.close();
        std::thread::scope(|scope| {
            let manual = || scope.spawn(|| block_on(check_manually(handle, id, one)));
            let automatic = || scope.spawn(|| super::check(&updates, started, other));
            let (manual, automatic) = if manual_first {
                let manual = manual();
                asked(&server, 1);
                (manual, automatic())
            } else {
                let automatic = automatic();
                asked(&server, 1);
                (manual(), automatic)
            };
            crate::opening::tests::wait(|| updates.slot.lock().unwrap().manual.is_some());
            updates.cancel(id);
            assert_eq!(manual.join().unwrap(), Err(()));
            // Alone, it asks itself or goes on with the request it had.
            asked(&server, if manual_first { 2 } else { 1 });
            server.gate.open();
            assert_eq!(automatic.join().unwrap(), Ok(true));
        });
        assert!(updates.take_offer());
        assert!(!updates.take_offer());
    }
}

#[test]
fn cancelling_after_the_answer_withdraws_only_the_manual_offer() {
    let (server, installed, app) = found();
    let updates = app.state::<Updates>();
    let updater = || Ok(server.updater(&installed));
    let manual = |id| block_on(check_manually(app.handle(), id, updater()));
    let started = updates.started();
    let id = Uuid::new_v4();
    assert_eq!(manual(id), Ok(true));
    updates.cancel(id);
    assert!(!updates.take_offer());
    // An automatic check that waited behind it still owes its own offer, from the same answer.
    assert_eq!(super::check(&updates, started, updater()), Ok(true));
    assert_eq!(server.requests.lock().unwrap().len(), 1);
    updates.cancel(id);
    assert!(updates.take_offer());
    // An automatic offer still waits for the window when a manual check comes and goes.
    let started = updates.started();
    assert_eq!(super::check(&updates, started, updater()), Ok(true));
    let id = Uuid::new_v4();
    assert_eq!(manual(id), Ok(true));
    updates.cancel(id);
    assert!(updates.take_offer());
    // The cancellation can overtake the check it names.
    let id = Uuid::new_v4();
    updates.cancel(id);
    let before = updates.started();
    assert_eq!(manual(id), Err(()));
    assert_eq!(updates.started(), before);
    assert!(!updates.take_offer());
}

#[test]
fn a_second_manual_check_is_refused_and_detaches_nothing() {
    let (server, installed, app) = found();
    let updates = app.state::<Updates>();
    let [first, second] = [Uuid::new_v4(), Uuid::new_v4()];
    server.gate.close();
    // On the runtime itself, as a command runs.
    let start = |id| {
        let (app, updater) = (app.handle().clone(), server.updater(&installed));
        spawn(async move { check_manually(&app, id, Ok(updater)).await })
    };
    let running = start(first);
    asked(&server, 1);
    assert_eq!(block_on(start(second)).unwrap(), Err(()));
    // Neither the refused check nor its cancellation loses hold of the first one.
    updates.cancel(second);
    assert!(updates.slot.lock().unwrap().manual.is_some());
    updates.cancel(first);
    assert_eq!(block_on(running).unwrap(), Err(()));
    server.gate.open();
    // A check that arrives after its own cancellation never starts.
    assert_eq!(block_on(start(first)).unwrap(), Err(()));
    assert_eq!((updates.started(), updates.take_offer()), (0, false));
    assert_eq!(server.requests.lock().unwrap().len(), 1);
    // The slot is free again after a cancellation, then after an answer.
    for _ in 0..2 {
        assert_eq!(block_on(start(Uuid::new_v4())).unwrap(), Ok(true));
    }
    assert!(updates.take_offer());
}
