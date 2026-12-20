use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

unsafe extern "C" {
    fn usage_release() -> bool;
    fn usage_post(ping: bool, bytes: *const u8, count: usize) -> bool;
}

pub(crate) fn release() -> bool {
    !cfg!(any(debug_assertions, test, feature = "proof")) && unsafe { usage_release() }
}

pub(crate) fn post(ping: bool, value: &Value) -> bool {
    let body = value.to_string();
    unsafe { usage_post(ping, body.as_ptr(), body.len()) }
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
    fs::rename(draft, path)
}

fn ping(
    path: &Path,
    today: &str,
    version: &str,
    send: impl FnOnce(&Value) -> bool,
) -> io::Result<()> {
    let kind = match fs::read_to_string(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => "install",
        Err(e) => return Err(e),
        Ok(last) if last.as_str() >= today => return Ok(()),
        Ok(last) if last.get(..7) != today.get(..7) => "month",
        Ok(_) => "day",
    };
    if send(&json!({"kind":kind,"version":version})) {
        save(path, today.as_bytes())?;
    }
    Ok(())
}

pub fn schedule(root: PathBuf, version: String) {
    if !release() {
        return;
    }
    std::thread::spawn(move || {
        let path = root.join("daily-ping");
        loop {
            if let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) {
                let today = date(now.as_secs() as i64);
                let _ = ping(&path, &today, &version, |body| post(true, body));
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
    fn only_a_success_advances_the_utc_day() {
        assert!(!release());
        assert_eq!(date(1704067199), "2023-12-31");
        assert_eq!(date(1704067200), "2024-01-01");
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for (day, kind, success) in [
            ("2023-12-30", "install", false),
            ("2023-12-30", "install", true),
            ("2023-12-30", "", true),
            ("2023-12-31", "day", true),
            ("2024-01-01", "month", false),
            ("2024-01-03", "month", true),
            ("2024-01-02", "", true),
        ] {
            let mut sent = false;
            ping(&path, day, "1.2.3", |body| {
                assert_eq!(body, &json!({"kind":kind,"version":"1.2.3"}));
                sent = true;
                success
            })
            .unwrap();
            assert_eq!(sent, !kind.is_empty());
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "2024-01-03");
        fs::remove_file(path).unwrap();
    }
}
