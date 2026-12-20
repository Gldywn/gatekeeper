use super::*;
use crate::executor::{Job, failure, now};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Serialize)]
struct Field {
    name: String,
    #[serde(rename = "typeOid")]
    type_oid: u32,
}

#[derive(Default, Serialize)]
struct ResultSet {
    fields: Vec<Field>,
    rows: Vec<Vec<Option<String>>>,
    truncated: bool,
}

impl ResultSet {
    fn describe(&mut self, result: &Rows) -> Result<(), ()> {
        let count = unsafe { pq::PQnfields(result.0) };
        if !(0..=1664).contains(&count) {
            return Err(());
        }
        if !self.fields.is_empty() {
            return (self.fields.len() == count as usize)
                .then_some(())
                .ok_or(());
        }
        for index in 0..count {
            let ptr = unsafe { pq::PQfname(result.0, index) };
            if ptr.is_null() {
                return Err(());
            }
            let name = unsafe { CStr::from_ptr(ptr) }.to_str().map_err(|_| ())?;
            if name.len() > 1024 {
                return Err(());
            }
            self.fields.push(Field {
                name: name.to_owned(),
                type_oid: unsafe { pq::PQftype(result.0, index) },
            });
        }
        Ok(())
    }

    fn keep(&mut self, result: &Rows, remaining: &mut usize, limit: usize) -> Result<bool, ()> {
        if self.rows.len() == limit {
            return Ok(false);
        }
        if unsafe { pq::PQntuples(result.0) } != 1 {
            return Err(());
        }
        let mut row = Vec::with_capacity(self.fields.len());
        for index in 0..self.fields.len() as i32 {
            if unsafe { pq::PQgetisnull(result.0, 0, index) } != 0 {
                row.push(None);
                continue;
            }
            let size = unsafe { pq::PQgetlength(result.0, 0, index) } as usize;
            if size > *remaining {
                return Ok(false);
            }
            *remaining -= size;
            // libpq owns this text until the current single-row result is cleared.
            let bytes = unsafe {
                std::slice::from_raw_parts(pq::PQgetvalue(result.0, 0, index).cast::<u8>(), size)
            };
            row.push(Some(std::str::from_utf8(bytes).map_err(|_| ())?.to_owned()));
        }
        self.rows.push(row);
        Ok(true)
    }
}

#[cfg(target_os = "macos")]
pub fn from_host() -> Result<(), ()> {
    unsafe extern "C" {
        fn executor_parent() -> bool;
    }
    if !unsafe { executor_parent() } {
        return Err(());
    }
    child()
}

pub fn child() -> Result<(), ()> {
    use std::io::BufRead;
    let mut line = String::new();
    io::stdin()
        .lock()
        .take(4 * 1024 * 1024)
        .read_line(&mut line)
        .map_err(|_| ())?;
    let job: Job = serde_json::from_str(&line).map_err(|_| ())?;
    crate::executor::Run::parse(
        &serde_json::to_value(&job.request).map_err(|_| ())?,
        u64::MAX,
    )?;
    let mut cleanup = None;
    let result = match Client::connect(&job.connection, job.request.timeout_ms) {
        Ok(mut client) => {
            // A prepared transaction survives both rollback and disconnect. PostgreSQL
            // refuses to prepare a transaction with an open WITH HOLD cursor. Its
            // snapshot, taken before the statement, also blocks a switch to read-write.
            client
                .command("DECLARE gatekeeper_read CURSOR WITH HOLD FOR SELECT 1")
                .map_err(|_| ())?;
            let mut view = json!(false);
            if let Some(input) = &job.request.permission_check {
                let (check, named) = structure::permissions(&mut client, input)
                    .unwrap_or((json!({"unresolved":true,"hits":[]}), Value::Null));
                view = named;
                if check["unresolved"] != false || check["hits"] != json!([]) {
                    let mut held = failure("permissions", false, None);
                    held["permissions"] = check;
                    serde_json::to_writer(io::stdout().lock(), &held).map_err(|_| ())?;
                    io::stdout().write_all(b"\n").map_err(|_| ())?;
                    let _ = client.command("ROLLBACK");
                    return Ok(());
                }
            }
            let routines = job
                .request
                .routine_check
                .as_ref()
                .map(|refs| structure::routine_check(&mut client, refs).unwrap_or(Value::Null))
                .filter(|check| check["safe"] != true);
            if routines.is_some() || view != false {
                let unchecked =
                    |name: &str| format!("Auto mode can’t check {name}. Review required.");
                let (kind, finding) = match &routines {
                    Some(check) => (
                        "routines",
                        check["routine"]
                            .as_str()
                            .map(|name| {
                                format!("{name} isn’t built into PostgreSQL. Review required.")
                            })
                            .or_else(|| check["builtin"].as_str().map(unchecked)),
                    ),
                    None => ("views", view.as_str().map(unchecked)),
                };
                let mut held = failure(kind, false, None);
                if let Some(finding) = finding {
                    held["finding"] = json!(finding);
                }
                serde_json::to_writer(io::stdout().lock(), &held).map_err(|_| ())?;
                io::stdout().write_all(b"\n").map_err(|_| ())?;
                let _ = client.command("ROLLBACK");
                return Ok(());
            }
            let sql = CString::new(job.request.sql.as_str()).map_err(|_| ())?;
            io::stdout().write_all(b"ready\n").map_err(|_| ())?;
            let mut action = [0];
            io::stdin().read_exact(&mut action).map_err(|_| ())?;
            if action != [b'R'] || now() >= job.request.deadline {
                io::stdout().write_all(b"D").map_err(|_| ())?;
                failure("refused", false, None)
            } else {
                let (result, complete) = client
                    .execute(&sql, job.request.max_rows, job.request.max_bytes)
                    .unwrap_or_else(|_| (failure("connection", true, None), false));
                if complete {
                    cleanup = Some(client);
                }
                result
            }
        }
        Err(ConnectError::Mismatch) => failure("connection", false, None),
        Err(ConnectError::Failure(code)) => failure("connection", false, code),
    };
    // The parent can reap a stalled rollback without losing the settled outcome.
    serde_json::to_writer(io::stdout().lock(), &result).map_err(|_| ())?;
    io::stdout().write_all(b"\n").map_err(|_| ())?;
    if let Some(mut client) = cleanup {
        let _ = client.command("ROLLBACK");
    }
    Ok(())
}

impl Client {
    fn cancel(&self) -> bool {
        use pq::PostgresPollingStatusType::*;
        use std::time::{Duration, Instant};
        let deadline = Instant::now() + Duration::from_secs(2);
        // Keep the cancel handle tied to this one live session. It uses the
        // connection's own key and negotiated transport.
        unsafe {
            let handle = pq::PQcancelCreate(self.0);
            if handle.is_null() {
                return false;
            }
            let sent = pq::PQcancelStart(handle) == 1
                && loop {
                    let events = match pq::PQcancelPoll(handle) {
                        PGRES_POLLING_OK => break true,
                        PGRES_POLLING_READING => libc::POLLIN,
                        PGRES_POLLING_WRITING => libc::POLLOUT,
                        _ => break false,
                    };
                    if wait(pq::PQcancelSocket(handle), events, deadline).is_err() {
                        break false;
                    }
                };
            pq::PQcancelFinish(handle);
            sent
        }
    }

    fn next(&mut self, cancelled: &mut Option<bool>) -> Result<Rows, ()> {
        loop {
            let busy = unsafe { pq::PQisBusy(self.0) } != 0;
            let mut fds = [
                libc::pollfd {
                    fd: 0,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: unsafe { pq::PQsocket(self.0) },
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            if unsafe { libc::poll(fds.as_mut_ptr(), 2, if busy { 100 } else { 0 }) } < 0 {
                return Err(());
            }
            if fds[0].revents != 0 {
                let mut action = [0];
                io::stdin().read_exact(&mut action).map_err(|_| ())?;
                if action != [b'S'] || *cancelled == Some(true) {
                    return Err(());
                }
                let sent = self.cancel();
                *cancelled = Some(sent);
                io::stdout()
                    .write_all(if sent { b"sent\n" } else { b"error\n" })
                    .map_err(|_| ())?;
            }
            if !busy {
                return Ok(Rows(unsafe { pq::PQgetResult(self.0) }));
            }
            if fds[1].revents != 0 && unsafe { pq::PQconsumeInput(self.0) } != 1 {
                return Err(());
            }
        }
    }

    fn execute(
        &mut self,
        sql: &CStr,
        limit: usize,
        mut remaining: usize,
    ) -> Result<(Value, bool), ()> {
        // The extended protocol rejects multiple statements. Never retry a handoff.
        unsafe {
            if pq::PQsendQueryParams(
                self.0,
                sql.as_ptr(),
                0,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                0,
            ) != 1
                || pq::PQsetSingleRowMode(self.0) != 1
            {
                return Err(());
            }
        }
        io::stdout().write_all(b"D").map_err(|_| ())?;
        io::stdout().flush().map_err(|_| ())?;
        let mut data = ResultSet::default();
        let mut finished = false;
        let mut error = None;
        let mut cancelled = None;
        loop {
            let rows = self.next(&mut cancelled)?;
            if !self.utf8() {
                return Err(());
            }
            if rows.0.is_null() {
                if !finished {
                    return Err(());
                }
                break;
            }
            if finished {
                return Err(());
            }
            let status = unsafe { pq::PQresultStatus(rows.0) };
            match status {
                PGRES_SINGLE_TUPLE | PGRES_TUPLES_OK => {
                    data.describe(&rows)?;
                    if status == PGRES_TUPLES_OK {
                        finished = true;
                    } else if !data.keep(&rows, &mut remaining, limit)? {
                        // Closing the session drops the transaction without draining unbounded rows.
                        data.truncated = true;
                        break;
                    }
                }
                PGRES_EMPTY_QUERY | PGRES_COMMAND_OK => finished = true,
                PGRES_FATAL_ERROR => {
                    let code = rows.error_code().ok_or(())?;
                    error = Some(failure(
                        if code == "57014" && cancelled == Some(true) {
                            "cancelled"
                        } else if code == "57014" {
                            "timeout"
                        } else {
                            "database"
                        },
                        true,
                        Some(code),
                    ));
                    finished = true;
                }
                _ => return Err(()),
            }
        }
        if let Some(error) = error {
            return Ok((error, true));
        }
        let mut result = serde_json::to_value(data).map_err(|_| ())?;
        result["ok"] = json!(true);
        Ok((result, finished))
    }
}
