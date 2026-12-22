use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

unsafe extern "C" {
    fn usage_release() -> bool;
    fn usage_post(ping: bool, bytes: *const u8, count: usize) -> isize;
}

pub(crate) fn release() -> bool {
    static RELEASE: OnceLock<bool> = OnceLock::new();
    *RELEASE.get_or_init(|| {
        crate::LOCAL_COMMIT.is_none()
            && !cfg!(any(debug_assertions, test, feature = "proof"))
            && unsafe { usage_release() }
    })
}

fn request(ping: bool, value: &Value) -> isize {
    if !release() {
        return 0;
    }
    let body = value.to_string();
    unsafe { usage_post(ping, body.as_ptr(), body.len()) }
}

pub(crate) fn post(event: &Value) -> bool {
    request(false, event) == 204
}

pub(crate) fn date(seconds: i64) -> String {
    let mut time: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::gmtime_r(&seconds, &mut time) };
    format!(
        "{:04}-{:02}-{:02}",
        time.tm_year + 1900,
        time.tm_mon + 1,
        time.tm_mday
    )
}

pub(crate) fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let draft = path.with_extension("new");
    let mut file = File::options()
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&draft)?;
    crate::launch::private(&file, 0o600)?;
    file.set_len(0)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(draft, path)
}

fn ping(
    path: &Path,
    finished: &mut String,
    today: &str,
    version: &str,
    send: impl FnOnce(&Value) -> isize,
) -> io::Result<()> {
    if finished == today {
        return Ok(());
    }
    let kind = match fs::read_to_string(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => "install",
        Err(e) => return Err(e),
        Ok(last) if last == today => return Ok(()),
        Ok(last) if last.as_str() > today => {
            today.clone_into(finished);
            return save(path, today.as_bytes());
        }
        Ok(last) if last.get(..7) != today.get(..7) => "month",
        Ok(_) => "day",
    };
    let status = send(&json!({"kind":kind,"version":version}));
    if matches!(status, 204 | 400..=499) {
        // A failed write must not turn a single ping into one every ten minutes.
        today.clone_into(finished);
        if status == 204 {
            save(path, today.as_bytes())?;
        }
    }
    Ok(())
}

pub fn schedule(root: PathBuf, version: String) {
    if !release() {
        return;
    }
    std::thread::spawn(move || {
        let path = root.join("daily-ping");
        let mut finished = String::new();
        loop {
            if let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) {
                let today = date(now.as_secs() as i64);
                let _ = ping(&path, &mut finished, &today, &version, |body| {
                    request(true, body)
                });
            }
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    ServiceStart,
    UpdateDownload,
    UpdateVerify,
    UpdateInstall,
    ModelDownload,
    ModelCheck,
    ConnectionTest,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn non_release_builds_cannot_post() {
        assert!(!release());
        assert!(!post(&json!({})));
        assert_eq!(request(true, &json!({})), 0);
    }

    #[test]
    fn only_a_success_advances_the_utc_day() {
        assert_eq!(date(1704067199), "2023-12-31");
        assert_eq!(date(1704067200), "2024-01-01");
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut finished = String::new();
        for (day, kind, status) in [
            ("2023-12-30", "install", 503),
            ("2023-12-30", "install", 204),
            ("2023-12-30", "", 204),
            ("2023-12-31", "day", 204),
            ("2024-01-01", "month", 400),
            ("2024-01-01", "", 204),
            ("2024-01-03", "month", 204),
            ("2024-01-02", "", 204),
        ] {
            let mut sent = false;
            ping(&path, &mut finished, day, "1.2.3", |body| {
                assert_eq!(body, &json!({"kind":kind,"version":"1.2.3"}));
                sent = true;
                status
            })
            .unwrap();
            assert_eq!(sent, !kind.is_empty());
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "2024-01-02");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_failed_save_does_not_repeat_a_successful_ping() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut finished = String::new();
        fs::create_dir(path.with_extension("new")).unwrap();
        assert!(ping(&path, &mut finished, "2024-01-01", "1.2.3", |_| 204).is_err());
        ping(&path, &mut finished, "2024-01-01", "1.2.3", |_| panic!()).unwrap();
        fs::remove_dir(path.with_extension("new")).unwrap();
    }
}
