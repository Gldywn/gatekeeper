use crate::profiles::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::io::{self, Read, Write};
use std::os::{
    fd::OwnedFd,
    unix::{fs::DirBuilderExt, net::UnixStream},
};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |t| t.as_millis() as u64)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    pub attempt_id: String,
    pub sql: String,
    access: String,
    pub deadline: u64,
    pub timeout_ms: u32,
    pub max_rows: usize,
    pub max_bytes: usize,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Job {
    pub connection: Connection,
    pub request: Run,
}

impl Run {
    pub fn parse(body: &Value, lease: u64) -> Result<Self, ()> {
        let mut run = Self::deserialize(body).map_err(|_| ())?;
        run.deadline = run.deadline.min(lease);
        if run.access != "read"
            || run.attempt_id.is_empty()
            || run.attempt_id.len() > 512
            || run.attempt_id.contains('\0')
            || run.sql.is_empty()
            || run.sql.len() > 1_048_576
            || run.sql.contains('\0')
            || run.deadline <= now()
            || !(1..=i32::MAX as u32).contains(&run.timeout_ms)
            || !(1..=100_000).contains(&run.max_rows)
            || !(1..=8_388_608).contains(&run.max_bytes)
        {
            return Err(());
        }
        Ok(run)
    }
}

pub fn failure(kind: &str, dispatched: bool, code: Option<String>) -> Value {
    // The wire contract uses fixed diagnostics. Never forward a server message.
    let message = match kind {
        "refused" => "The run request is invalid.",
        "timeout" => "The statement timed out.",
        "cancelled" => "The run was stopped.",
        "database" => "The statement failed.",
        _ => "The connection failed.",
    };
    let mut reply = json!({"ok":false,"kind":kind,"dispatched":dispatched,"message":message});
    if let Some(code) = code {
        reply["code"] = json!(code);
    }
    reply
}

pub fn probe(connection: Connection) -> Result<String, ()> {
    let payload = serde_json::to_vec(&connection).map_err(|_| ())?;
    let mut dispatched = false;
    let value = supervise(payload, None, &mut dispatched).map_err(|_| ())?;
    value.as_str().map(str::to_owned).ok_or(())
}

pub fn execute(connection: Connection, request: Run) -> Value {
    let job = Job {
        connection,
        request,
    };
    let Ok(payload) = serde_json::to_vec(&job) else {
        return failure("refused", false, None);
    };
    let mut dispatched = false;
    supervise(payload, Some(&job.request), &mut dispatched).unwrap_or_else(|e| {
        failure(
            if e.kind() == io::ErrorKind::TimedOut {
                "timeout"
            } else {
                "connection"
            },
            dispatched,
            None,
        )
    })
}

fn supervise(
    mut payload: Vec<u8>,
    request: Option<&Run>,
    dispatched: &mut bool,
) -> io::Result<Value> {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let (mut pipe, peer) = UnixStream::pair()?;
    pipe.set_write_timeout(Some(Duration::from_secs(2)))?;
    pipe.set_read_timeout(Some(Duration::from_millis(10)))?;
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg(if request.is_some() {
        "--read"
    } else {
        "--test-connection"
    })
    .env_clear()
    .env("OPENSSL_CONF", "/dev/null")
    .current_dir(&dir)
    .stdin(Stdio::from(OwnedFd::from(peer.try_clone()?)))
    .stdout(Stdio::from(OwnedFd::from(peer)))
    .stderr(Stdio::null());
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let result = (|| {
        let mut child = cmd.spawn()?;
        drop(cmd);
        let mut until = Instant::now() + Duration::from_secs(12);
        let value = (|| {
            payload.push(b'\n');
            pipe.write_all(&payload)?;
            if request.is_none() {
                pipe.shutdown(std::net::Shutdown::Write)?;
            }
            let mut out = Vec::new();
            let mut buf = [0; 65536];
            loop {
                if Instant::now() >= until || request.is_some_and(|run| now() >= run.deadline) {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                match pipe.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => out.extend_from_slice(&buf[..n]),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e),
                }
                if out.len() > 64 * 1024 * 1024 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if out == b"ready\n" {
                    let run = request
                        .filter(|_| !*dispatched)
                        .ok_or(io::ErrorKind::InvalidData)?;
                    if now() >= run.deadline {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    *dispatched = true;
                    until =
                        Instant::now() + Duration::from_millis(u64::from(run.timeout_ms) + 1000);
                    pipe.write_all(b"R")?;
                    out.clear();
                }
            }
            serde_json::from_slice(&out).map_err(io::Error::other)
        })();
        drop(pipe);
        if value.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        if value.is_ok() && !status.success() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        value
    })();
    let _ = fs::remove_file(dir.join("roots.pem"));
    let _ = fs::remove_dir(dir);
    result
}

#[test]
fn rejects_malformed_runs_and_expired_leases() {
    let run = json!({"attemptId":"a","sql":" select 1 ","access":"read","timeoutMs":3000,"deadline":now()+60_000,"maxRows":1,"maxBytes":1});
    assert_eq!(Run::parse(&run, u64::MAX).unwrap().sql, " select 1 ");
    assert!(Run::parse(&run, now()).is_err());
    for (field, value) in [
        ("sql", json!("a\0b")),
        ("access", json!("write")),
        ("attemptId", json!("")),
        ("deadline", json!(-1)),
        ("timeoutMs", json!(0)),
        ("maxRows", json!(1.1)),
        ("maxBytes", json!(0)),
    ] {
        let mut invalid = run.clone();
        invalid[field] = value;
        assert!(Run::parse(&invalid, u64::MAX).is_err());
    }
}
