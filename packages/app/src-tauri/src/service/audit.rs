use super::*;
use std::os::unix::fs::OpenOptionsExt;

// Cancellation must not wait behind a service call holding the host lock.
#[derive(Default)]
pub struct AuditSave {
    active: Mutex<Option<Uuid>>,
}

impl AuditSave {
    pub fn run(
        &self,
        host: &Mutex<Host>,
        body: &Value,
        choose: impl FnOnce(&str) -> Result<Option<PathBuf>, ()>,
    ) -> Result<Value, ()> {
        let id = Uuid::deserialize(&body["profileId"]).map_err(|_| ())?;
        let revision = Uuid::deserialize(&body["destinationRevision"]).map_err(|_| ())?;
        // Never hold the supervisor lock over a panel or disk write.
        let call = |input: Value| {
            let mut state = Host::for_form(host, false)?;
            if state.profiles.revision(id) != Some(revision) {
                return Err(());
            }
            let reply = state.service()?.call(json!({
                "command":"audit","profileId":id,"destinationRevision":revision,"input":input
            }))?;
            (!reply.is_null()).then_some(reply).ok_or(())
        };
        match body["action"].as_str() {
            Some("auditDays") => return call(json!({"kind":"days"})),
            Some("auditCount") => return call(json!({"kind":"count","ranges":body["ranges"]})),
            Some("cancelAudit") => {
                self.cancel(Uuid::deserialize(&body["token"]).map_err(|_| ())?)?;
                return Ok(Value::Null);
            }
            Some("exportAudit") => (),
            _ => return Err(()),
        }
        let format = body["format"]
            .as_str()
            .filter(|s| matches!(*s, "md" | "csv" | "json"))
            .ok_or(())?;
        let stem = body["stem"]
            .as_str()
            .filter(|s| {
                s.starts_with("gatekeeper-audit-trail-")
                    && s.len() <= 120
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            })
            .ok_or(())?;
        let token = Uuid::deserialize(&body["token"]).map_err(|_| ())?;
        let mut input = json!({"kind":"file","format":format,"ranges":body["ranges"],
            "locale":body["locale"],"timeZone":body["timeZone"],
            "queries":body["queries"],"token":token});
        let result = self.save(
            token,
            || choose(&format!("{stem}.{format}")),
            || {
                let reply = call(std::mem::replace(
                    &mut input,
                    json!({"kind":"next","token":token}),
                ))?;
                if reply["done"] == true {
                    Ok(None)
                } else {
                    reply["data"].as_str().map(|s| Some(s.to_owned())).ok_or(())
                }
            },
        );
        if result != Ok(true) {
            self.cancel(token)?;
            if input["kind"] == "next" {
                let _ = call(json!({"kind":"stop","token":token}));
            }
        }
        result.map(Value::Bool)
    }

    fn cancel(&self, token: Uuid) -> Result<(), ()> {
        let mut active = self.active.lock().map_err(|_| ())?;
        if *active == Some(token) {
            *active = None;
        }
        Ok(())
    }

    // Replace an existing file only after every chunk and the final acknowledgement arrived.
    fn save(
        &self,
        token: Uuid,
        choose: impl FnOnce() -> Result<Option<PathBuf>, ()>,
        mut read: impl FnMut() -> Result<Option<String>, ()>,
    ) -> Result<bool, ()> {
        *self.active.lock().map_err(|_| ())? = Some(token);
        let Some(path) = choose()? else {
            return Ok(false);
        };
        let temp = path.with_file_name(format!(".gatekeeper-{}", Uuid::new_v4()));
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)
            .map_err(|_| ())?;
        let result = (|| {
            loop {
                if *self.active.lock().map_err(|_| ())? != Some(token) {
                    return Ok(false);
                }
                let Some(data) = read()? else { break };
                file.write_all(data.as_bytes()).map_err(|_| ())?;
                // Dispatch retries try_lock every 5 ms. Leave it a full interval outside the host lock.
                std::thread::sleep(Duration::from_millis(5));
            }
            flush_export(&file, File::sync_all).map_err(|_| ())?;
            // A cancellation during the final read or flush must still win before rename.
            let mut active = self.active.lock().map_err(|_| ())?;
            if *active != Some(token) {
                return Ok(false);
            }
            fs::rename(&temp, path).map_err(|_| ())?;
            *active = None;
            Ok(true)
        })();
        if result != Ok(true) {
            fs::remove_file(temp).map_err(|_| ())?;
        }
        result
    }
}

fn flush_export(
    file: &File,
    full: impl FnOnce(&File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    full(file).or_else(|error| {
        // Some volumes reject F_FULLFSYNC. Never mask a writeback failure with a retry.
        if !matches!(
            error.raw_os_error(),
            Some(libc::ENOTSUP | libc::EOPNOTSUPP | libc::EINVAL | libc::ENOTTY | libc::ENOSYS)
        ) {
            return Err(error);
        }
        if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    })
}

#[test]
fn a_volume_without_full_flush_can_still_sync_a_file() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let file = File::create_new(&path).unwrap();
    fs::remove_file(path).unwrap();
    let unsupported = |_: &File| Err(std::io::Error::from_raw_os_error(libc::ENOTSUP));
    flush_export(&file, unsupported).unwrap();
    assert!(flush_export(&file, |_| Err(std::io::Error::from_raw_os_error(libc::EIO))).is_err());
    let (socket, _peer) = UnixStream::pair().unwrap();
    let socket = File::from(std::os::fd::OwnedFd::from(socket));
    assert!(flush_export(&socket, unsupported).is_err());
}

#[test]
fn each_chunk_leaves_a_dispatch_retry_interval_before_the_next_read() {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let mut reads = Vec::new();
    AuditSave::default()
        .save(
            Uuid::new_v4(),
            || Ok(Some(path.clone())),
            || {
                reads.push(Instant::now());
                Ok((reads.len() <= 3).then(|| "chunk".to_owned()))
            },
        )
        .unwrap();
    fs::remove_file(path).unwrap();
    assert_eq!(reads.len(), 4);
    for pair in reads.windows(2) {
        assert!(pair[1].duration_since(pair[0]) >= Duration::from_millis(5));
    }
}

#[test]
fn cancel_does_not_read_and_failure_preserves_the_original() {
    let job = AuditSave::default();
    let token = Uuid::new_v4();
    assert_eq!(job.save(token, || Ok(None), || panic!()), Ok(false));
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trail.csv");
    fs::write(&path, "original").unwrap();
    let mut partial = [Ok(Some("one".into())), Err(())].into_iter();
    let choose = || Ok(Some(path.clone()));
    assert!(job.save(token, choose, || partial.next().unwrap()).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    let mut parts = ["one", "two"].into_iter();
    assert_eq!(
        job.save(token, choose, || Ok(parts.next().map(String::from))),
        Ok(true)
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "onetwo");
    assert!(
        job.save(
            token,
            || Ok(Some(dir.join("missing/trail.csv"))),
            || panic!()
        )
        .is_err()
    );
    fs::remove_file(path).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[test]
fn cancelling_during_a_chunk_or_final_ack_leaves_only_the_original() {
    let job = AuditSave::default();
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trail.csv");
    fs::write(&path, "original").unwrap();
    for final_ack in [true, false] {
        let token = Uuid::new_v4();
        let mut reads = 0;
        let result = job.save(
            token,
            || Ok(Some(path.clone())),
            || {
                reads += 1;
                match reads {
                    1 => {
                        job.cancel(Uuid::new_v4())?;
                        Ok(Some("first".into()))
                    }
                    2 => {
                        job.cancel(token)?;
                        Ok((!final_ack).then(|| "second".into()))
                    }
                    _ => panic!("read after cancellation"),
                }
            },
        );
        assert_eq!(result, Ok(false));
        assert_eq!(reads, 2);
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }
    fs::remove_file(path).unwrap();
    fs::remove_dir(dir).unwrap();
}
