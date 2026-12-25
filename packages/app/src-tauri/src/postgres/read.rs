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

/// `change` comes from the parent's argument, so a read child never opens a writable transaction.
#[cfg(target_os = "macos")]
pub fn from_host(change: bool) -> Result<(), ()> {
    unsafe extern "C" {
        fn executor_parent() -> bool;
    }
    if !unsafe { executor_parent() } {
        return Err(());
    }
    run_child(change, true)
}

pub fn child(change: bool) -> Result<(), ()> {
    run_child(change, false)
}

fn user_refusal(actual: Option<&str>, expected: &str, private: bool) -> Value {
    let mut refused = failure("connection", false, None);
    if private
        && let Some(user) = actual
        && crate::connection::visible_user(user)
        && crate::connection::visible_user(expected)
    {
        refused["userMismatch"] = json!(format!(
            "The database user “{user}” didn’t match “{expected}”."
        ));
    }
    refused
}

#[test]
fn only_the_private_receipt_names_two_visible_users() {
    let generic = failure("connection", false, None);
    assert_eq!(
        user_refusal(Some("nova"), "lino", true)["userMismatch"],
        "The database user “nova” didn’t match “lino”."
    );
    assert_eq!(user_refusal(Some("nova"), "lino", false), generic);
    assert_eq!(user_refusal(None, "lino", true), generic);
    assert_eq!(user_refusal(Some("no\u{200b}va"), "lino", true), generic);
    assert_eq!(user_refusal(Some("nova"), "li\u{200b}no", true), generic);
}

fn run_child(change: bool, private: bool) -> Result<(), ()> {
    use std::io::BufRead;
    let mut line = String::new();
    io::stdin()
        .lock()
        .take(4 * 1024 * 1024)
        .read_line(&mut line)
        .map_err(|_| ())?;
    let job: Job = serde_json::from_str(&line).map_err(|_| ())?;
    let body = serde_json::to_value(&job.request).map_err(|_| ())?;
    if change {
        crate::executor::Run::parse_change(&body, u64::MAX)?;
    } else {
        crate::executor::Run::parse(&body, u64::MAX)?;
    }
    let mut cleanup = None;
    let mut result = match Client::connect(&job.connection, job.request.timeout_ms, change) {
        Ok(mut client) => {
            // A prepared transaction survives both rollback and disconnect. PostgreSQL
            // refuses to prepare a transaction with an open WITH HOLD cursor. Its
            // snapshot, taken before the statement, also blocks a switch to read-write.
            client
                .command("DECLARE gatekeeper_read CURSOR WITH HOLD FOR SELECT 1")
                .map_err(|_| ())?;
            // A pooler mapping or a role default must not turn a change into another identity's.
            let expected = job
                .connection
                .change_user
                .as_deref()
                .unwrap_or(&job.connection.fields.user);
            let actual = change.then(|| client.change_user()).flatten();
            if change && actual.as_deref() != Some(expected) {
                let refused = user_refusal(actual.as_deref(), expected, private);
                serde_json::to_writer(io::stdout().lock(), &refused).map_err(|_| ())?;
                io::stdout().write_all(b"\n").map_err(|_| ())?;
                let _ = client.command("ROLLBACK");
                return Ok(());
            }
            let (mut outside, mut used) = (json!(false), Value::Null);
            if let Some(input) = &job.request.permission_check {
                let (check, relation, columns) = structure::permissions(&mut client, input)
                    .unwrap_or((
                        json!({"unresolved":true,"hits":[]}),
                        Value::Null,
                        Value::Null,
                    ));
                (outside, used) = (relation, columns);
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
                .map(|refs| {
                    structure::routine_check(&mut client, refs, &used).unwrap_or(Value::Null)
                })
                .filter(|check| check["safe"] != true);
            if routines.is_some() || outside != false {
                let (kind, name, custom) = match &routines {
                    Some(check) => match (&check["routine"], &check["builtin"], &check["relation"])
                    {
                        (Value::String(name), ..) => ("routines", Some(name.as_str()), true),
                        (_, Value::Null, Value::String(name)) => {
                            ("relations", Some(name.as_str()), false)
                        }
                        (_, builtin, _) => ("routines", builtin.as_str(), false),
                    },
                    None => {
                        let kind = match outside["kind"].as_str() {
                            Some("view") => "views",
                            Some("foreign") => "foreign",
                            _ => "relations",
                        };
                        (kind, outside["name"].as_str(), false)
                    }
                };
                let mut held = failure(kind, false, None);
                if let Some(name) = name {
                    held["name"] = json!(name);
                }
                if custom {
                    held["custom"] = json!(true);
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
            if action != *b"R" || now() >= job.request.deadline {
                io::stdout().write_all(b"D").map_err(|_| ())?;
                failure("refused", false, None)
            } else {
                let (result, complete, tag) = client
                    .execute(&sql, job.request.max_rows, job.request.max_bytes, change)
                    .unwrap_or_else(|_| (failure("connection", true, None), false, String::new()));
                if change && result["ok"] == true {
                    // The receipt is final, cut and counts included, before PostgreSQL commits.
                    match crate::executor::receipt(result, job.request.max_bytes) {
                        Some(mut receipt) => {
                            receipt.as_object_mut().ok_or(())?.remove("status");
                            receipt["ok"] = json!(true);
                            client.settle(receipt, &tag)
                        }
                        None => client.abandon(&tag),
                    }
                    .unwrap_or_else(|_| failure("connection", true, None))
                } else {
                    if complete {
                        cleanup = Some(client);
                    }
                    result
                }
            }
        }
        Err(ConnectError::Local(_)) => failure("connection", false, None),
        Err(ConnectError::Failure(code)) => failure("connection", false, code),
    };
    // Only the app's private pipe carries server text. Keep the executor contract value-free.
    if !private && let Some(fields) = result.as_object_mut() {
        fields.remove("databaseMessage");
    }
    // The parent can reap a stalled rollback without losing the settled outcome.
    serde_json::to_writer(io::stdout().lock(), &result).map_err(|_| ())?;
    io::stdout().write_all(b"\n").map_err(|_| ())?;
    if let Some(mut client) = cleanup {
        let _ = client.command("ROLLBACK");
    }
    Ok(())
}

impl Rows {
    fn failure(&self, kind: &str, code: String) -> Value {
        let mut result = failure(kind, true, Some(code));
        let parts: Vec<_> = [pq::PG_DIAG_MESSAGE_PRIMARY, pq::PG_DIAG_MESSAGE_DETAIL]
            .into_iter()
            .filter_map(|field| {
                let ptr = unsafe { pq::PQresultErrorField(self.0, field as i32) };
                if ptr.is_null() {
                    return None;
                }
                // The server controls the size. Bound the text before copying it into JSON.
                let text = unsafe { CStr::from_ptr(ptr) }.to_str().ok()?;
                Some(&text[..text.floor_char_boundary(16 * 1024)])
            })
            .collect();
        if !parts.is_empty() {
            result["databaseMessage"] = json!(parts.join("\n"));
        }
        result
    }

    fn tag(&self) -> String {
        let ptr = unsafe { pq::PQcmdStatus(self.0) };
        if ptr.is_null() {
            return String::new();
        }
        unsafe { CStr::from_ptr(ptr) }
            .to_str()
            .unwrap_or_default()
            .to_owned()
    }

    /// Rows the top-level statement itself changed. A modifying CTE under an outer SELECT,
    /// triggers and cascades are not counted, and a count a JSON number cannot hold is left out.
    fn changed(&self) -> Option<u64> {
        let tag = self.tag();
        if !matches!(
            tag.split(' ').next(),
            Some("INSERT" | "UPDATE" | "DELETE" | "MERGE")
        ) {
            return None;
        }
        let ptr = unsafe { pq::PQcmdTuples(self.0) };
        if ptr.is_null() {
            return None;
        }
        unsafe { CStr::from_ptr(ptr) }
            .to_str()
            .ok()?
            .parse::<u64>()
            .ok()
            .filter(|n| *n < 1 << 53)
    }

    fn confirms(&self, tag: &str) -> bool {
        (unsafe { pq::PQresultStatus(self.0) }) == PGRES_COMMAND_OK && self.tag() == tag
    }

    // FATAL or PANIC can arrive after the commit record is durable.
    fn definitive(&self) -> bool {
        let ptr =
            unsafe { pq::PQresultErrorField(self.0, pq::PG_DIAG_SEVERITY_NONLOCALIZED as i32) };
        let failed = unsafe { pq::PQresultStatus(self.0) } == PGRES_FATAL_ERROR;
        failed && !ptr.is_null() && unsafe { CStr::from_ptr(ptr) } == c"ERROR"
    }
}

impl Client {
    /// A role default can leave two different identities. Neither alone describes that session.
    pub(super) fn change_user(&mut self) -> Option<String> {
        let rows = self
            .query("SELECT session_user, current_user", PGRES_TUPLES_OK)
            .ok()?;
        unsafe {
            if pq::PQntuples(rows.0) != 1 || pq::PQnfields(rows.0) != 2 {
                return None;
            }
            let name = |i| {
                let len = pq::PQgetlength(rows.0, 0, i);
                if !(1..=1024).contains(&len) {
                    return None;
                }
                let bytes =
                    std::slice::from_raw_parts(pq::PQgetvalue(rows.0, 0, i).cast(), len as usize);
                std::str::from_utf8(bytes).ok()
            };
            let user = name(0)?;
            (user == name(1)?).then(|| user.to_owned())
        }
    }

    fn end(&mut self, sql: &CStr) -> Option<Rows> {
        let rows = unsafe { Rows(pq::PQexec(self.0, sql.as_ptr())) };
        (!rows.0.is_null()
            && self.utf8()
            && unsafe { pq::PQtransactionStatus(self.0) }
                == pq::PGTransactionStatusType::PQTRANS_IDLE)
            .then_some(rows)
    }

    /// Even the receipt without rows cannot fit: never ask to commit, roll the change back.
    fn abandon(&mut self, tag: &str) -> Result<Value, ()> {
        // After the statement's own COMMIT or ROLLBACK a rollback proves nothing.
        if ends_transaction(tag)
            || unsafe { pq::PQtransactionStatus(self.0) }
                != pq::PGTransactionStatusType::PQTRANS_INTRANS
        {
            return Err(());
        }
        let mut failed = failure("database", true, None);
        if self
            .end(c"ROLLBACK")
            .is_some_and(|r| r.confirms("ROLLBACK"))
        {
            failed["rolledBack"] = json!(true);
        }
        Ok(failed)
    }

    /// The approved statement completed in the open transaction. Commit it only with the
    /// parent's leave, and call it done only on PostgreSQL's own confirmation.
    fn settle(&mut self, result: Value, tag: &str) -> Result<Value, ()> {
        // The statement ended the executor's transaction itself: never a second commit.
        if ends_transaction(tag) {
            return Ok(result);
        }
        if unsafe { pq::PQtransactionStatus(self.0) }
            != pq::PGTransactionStatusType::PQTRANS_INTRANS
        {
            return Err(());
        }
        let mut out = io::stdout().lock();
        out.write_all(b"commit\n")
            .and_then(|_| out.flush())
            .map_err(|_| ())?;
        drop(out);
        // A stop that reached the parent first is already part of its decision.
        let mut decision = *b"S";
        while decision == *b"S" {
            io::stdin().read_exact(&mut decision).map_err(|_| ())?;
        }
        if decision == *b"A" {
            let mut stopped = failure("cancelled", true, None);
            if self
                .end(c"ROLLBACK")
                .is_some_and(|r| r.confirms("ROLLBACK"))
            {
                stopped["rolledBack"] = json!(true);
            }
            return Ok(stopped);
        }
        if decision != *b"C" {
            return Err(());
        }
        let rows = self.end(c"COMMIT").ok_or(())?;
        if rows.confirms("COMMIT") {
            return Ok(result);
        }
        // PostgreSQL ended the transaction without committing it.
        let mut failed = if rows.confirms("ROLLBACK") {
            failure("database", true, None)
        } else if rows.definitive()
            && unsafe { pq::PQstatus(self.0) } == pq::ConnStatusType::CONNECTION_OK
        {
            rows.failure("database", rows.error_code().ok_or(())?)
        } else {
            return Err(());
        };
        failed["rolledBack"] = json!(true);
        Ok(failed)
    }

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
                if io::stdin().read_exact(&mut action).is_err() {
                    if *cancelled != Some(true) {
                        self.cancel();
                    }
                    return Err(());
                }
                if action != *b"S" || *cancelled == Some(true) {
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

    /// A change drains rows past the caps, since only a completed statement may commit,
    /// and reports the terminal command tag with its counts.
    fn execute(
        &mut self,
        sql: &CStr,
        limit: usize,
        mut remaining: usize,
        drain: bool,
    ) -> Result<(Value, bool, String), ()> {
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
        let mut total = 0_u64;
        let (bound, mut encoded) = (remaining, 0_usize);
        let mut tag = String::new();
        let mut changed = None;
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
                    } else {
                        total += 1;
                        if !data.truncated && !data.keep(&rows, &mut remaining, limit)? {
                            data.truncated = true;
                            // PostgreSQL may still be computing the next row after we disconnect.
                            if !drain {
                                if cancelled != Some(true) {
                                    self.cancel();
                                }
                                break;
                            }
                        } else if drain && !data.truncated {
                            // Escaped cells can outgrow their text: bound a change's prefix by
                            // the encoding its receipt is judged by.
                            let row = data.rows.last().ok_or(())?;
                            encoded += serde_json::to_vec(row).map_err(|_| ())?.len() + 1;
                            if encoded > bound {
                                data.rows.pop();
                                data.truncated = true;
                            }
                        }
                    }
                }
                PGRES_EMPTY_QUERY | PGRES_COMMAND_OK => finished = true,
                PGRES_FATAL_ERROR => {
                    let code = rows.error_code().ok_or(())?;
                    error = Some(rows.failure(
                        if code == "57014" && cancelled == Some(true) {
                            "cancelled"
                        } else if code == "57014" {
                            "timeout"
                        } else {
                            "database"
                        },
                        code,
                    ));
                    finished = true;
                }
                _ => return Err(()),
            }
            if finished && error.is_none() {
                tag = rows.tag();
                changed = rows.changed();
            }
        }
        if let Some(error) = error {
            return Ok((error, true, String::new()));
        }
        let mut result = serde_json::to_value(data).map_err(|_| ())?;
        result["ok"] = json!(true);
        if drain {
            result["rowCount"] = json!(total);
            if let Some(count) = changed {
                result["affectedRows"] = json!(count);
            }
        }
        Ok((result, finished, tag))
    }
}

// The statement kinds that end the transaction they run in, AND CHAIN included.
fn ends_transaction(tag: &str) -> bool {
    matches!(tag.split(' ').next(), Some("COMMIT" | "ROLLBACK"))
}
