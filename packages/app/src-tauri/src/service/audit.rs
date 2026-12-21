use super::*;
use std::os::unix::fs::OpenOptionsExt;

impl Host {
    pub fn audit(
        host: &Mutex<Self>,
        body: &Value,
        choose: impl FnOnce(&str) -> Result<Option<PathBuf>, ()>,
    ) -> Result<Value, ()> {
        let id = Uuid::deserialize(&body["profileId"]).map_err(|_| ())?;
        let revision = Uuid::deserialize(&body["destinationRevision"]).map_err(|_| ())?;
        // Never hold the supervisor lock over a panel or disk write.
        let call = |input: Value| {
            let mut state = Self::for_form(host, false)?;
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
        let token = Uuid::new_v4();
        let mut input = json!({"kind":"file","format":format,"ranges":body["ranges"],
            "queries":body["queries"],"token":token});
        let path = choose(&format!("{stem}.{format}"))?;
        let result = save(path, || {
            let reply = call(std::mem::replace(
                &mut input,
                json!({"kind":"next","token":token}),
            ))?;
            if reply["done"] == true {
                Ok(None)
            } else {
                reply["data"].as_str().map(|s| Some(s.to_owned())).ok_or(())
            }
        });
        if result.is_err() {
            let _ = call(json!({"kind":"stop","token":token}));
        }
        result.map(Value::Bool)
    }
}

// Replace an existing file only after every chunk and the final acknowledgement arrived.
fn save(
    path: Option<PathBuf>,
    mut read: impl FnMut() -> Result<Option<String>, ()>,
) -> Result<bool, ()> {
    let Some(path) = path else { return Ok(false) };
    let temp = path.with_file_name(format!(".gatekeeper-{}", Uuid::new_v4()));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|_| ())?;
    let result = (|| {
        while let Some(data) = read()? {
            file.write_all(data.as_bytes()).map_err(|_| ())?;
        }
        file.sync_all().map_err(|_| ())?;
        fs::rename(&temp, path).map_err(|_| ())?;
        Ok(true)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[test]
fn cancel_does_not_read_and_failure_preserves_the_original() {
    assert_eq!(save(None, || panic!()), Ok(false));
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trail.csv");
    fs::write(&path, "original").unwrap();
    let mut partial = [Ok(Some("one".into())), Err(())].into_iter();
    assert!(save(Some(path.clone()), || partial.next().unwrap()).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    let mut parts = ["one", "two"].into_iter();
    assert_eq!(
        save(Some(path.clone()), || Ok(parts.next().map(String::from))),
        Ok(true)
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "onetwo");
    assert!(save(Some(dir.join("missing/trail.csv")), || panic!()).is_err());
    fs::remove_file(path).unwrap();
    fs::remove_dir(dir).unwrap();
}
