use crate::connection::{Cause, Connection, Fields, Tls};
use pq_sys::{self as pq, ExecStatusType::*};
use std::ffi::{CStr, CString};
use std::io::{self, Read, Write};
use std::net::ToSocketAddrs;
use std::os::unix::fs::OpenOptionsExt;
use std::ptr;

pub mod read;
mod references;
mod structure;

pub(crate) const MAX_PERMISSION_HITS: usize = 64;

pub fn probe() -> Result<(), ()> {
    #[derive(serde::Deserialize)]
    struct Probe {
        #[serde(flatten)]
        connection: Connection,
        #[serde(default)]
        structure: serde_json::Value,
    }
    let Probe {
        connection: conn,
        structure,
    } = serde_json::from_reader(io::stdin().take(2 * 1024 * 1024)).map_err(|_| ())?;
    let mut client = match Client::connect(&conn, 5000, false) {
        Ok(client) => client,
        Err(error) if structure.is_null() || structure == "opening" || structure == "health" => {
            return serde_json::to_writer(io::stdout(), &error.cause()).map_err(|_| ());
        }
        // Catalog probes reserve null for a rejected login.
        Err(error) if error.cause() == Cause::Login => return rejection(),
        Err(_) => return Err(()),
    };
    let value = match structure {
        serde_json::Value::String(ref mode) if mode == "health" => {
            // transaction_read_only also reflects our own BEGIN READ ONLY on a primary.
            let rows = client
                .query("SELECT pg_catalog.pg_is_in_recovery()", PGRES_TUPLES_OK)
                .map_err(|_| ())?;
            let protected = unsafe {
                if pq::PQntuples(rows.0) != 1
                    || pq::PQnfields(rows.0) != 1
                    || pq::PQgetisnull(rows.0, 0, 0) != 0
                {
                    return Err(());
                }
                match CStr::from_ptr(pq::PQgetvalue(rows.0, 0, 0)).to_bytes() {
                    b"t" => true,
                    b"f" => false,
                    _ => return Err(()),
                }
            };
            serde_json::json!({"readOnly":protected})
        }
        serde_json::Value::String(ref mode) if mode == "opening" => serde_json::Value::Bool(true),
        serde_json::Value::Object(_) if structure.get("catalog").is_some() => {
            structure::tables(&mut client, &structure["catalog"])?
        }
        // A catalog query can time out on a healthy connection. Keep that
        // distinct from a login rejection (null) and a failed connection (exit).
        serde_json::Value::Bool(include) => {
            structure::describe(&mut client, include).unwrap_or(serde_json::Value::Bool(false))
        }
        serde_json::Value::Null => serde_json::Value::Bool(true),
        serde_json::Value::Object(_) => {
            let permissions = structure::permissions(&mut client, &structure)
                .map(|(check, ..)| check)
                .unwrap_or(serde_json::json!({"unresolved":true,"hits":[]}));
            let facts = structure["relations"]
                .as_array()
                .filter(|r| !r.is_empty() && r.len() <= 16)
                .and_then(|r| structure::inspect(&mut client, serde_json::json!(r)).ok());
            serde_json::json!({"permissions":permissions,"facts":facts})
        }
        serde_json::Value::Array(ref items) if items.len() <= 16 => {
            structure::inspect(&mut client, structure)?
        }
        _ => return Err(()),
    };
    client.command("ROLLBACK").map_err(|_| ())?;
    drop(client);
    serde_json::to_writer(io::stdout(), &value).map_err(|_| ())
}

fn rejection() -> Result<(), ()> {
    io::stdout().write_all(b"null").map_err(|_| ())
}

struct Client(*mut pq::PGconn);
struct Rows(*mut pq::PGresult);

impl Rows {
    fn error_code(&self) -> Option<String> {
        let ptr = unsafe { pq::PQresultErrorField(self.0, b'C' as i32) };
        if ptr.is_null() {
            return None;
        }
        unsafe { CStr::from_ptr(ptr) }
            .to_str()
            .ok()
            .and_then(sqlstate)
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        unsafe { pq::PQfinish(self.0) }
    }
}
impl Drop for Rows {
    fn drop(&mut self) {
        unsafe { pq::PQclear(self.0) }
    }
}

fn wait(fd: i32, events: i16, until: std::time::Instant) -> Result<(), ()> {
    let ms = until
        .saturating_duration_since(std::time::Instant::now())
        .as_millis();
    let mut poll = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    if fd < 0 || ms == 0 || unsafe { libc::poll(&mut poll, 1, ms as i32) } <= 0 {
        return Err(());
    }
    Ok(())
}

enum ConnectError {
    Local(Cause),
    Failure(Option<String>),
}

impl ConnectError {
    fn cause(&self) -> Cause {
        match self {
            Self::Local(cause) => *cause,
            Self::Failure(code) => match code.as_deref() {
                Some(code) if code.starts_with("28") => Cause::Login,
                Some("3D000") => Cause::Database,
                Some("53300") => Cause::Busy,
                _ => Cause::Unknown,
            },
        }
    }

    // libpq has no PGresult at startup. Only match its own diagnostics and
    // the SQLSTATE-only format. Never pass the error buffer to the parent.
    fn startup(fields: &Fields, msg: &str) -> Self {
        let msg = msg.trim_end();
        if let Some((_, code)) = msg.rsplit_once(":  ")
            && let Some(code) = sqlstate(code)
        {
            return Self::Failure(Some(code));
        }
        let last = msg.lines().next_back().unwrap_or_default();
        if fields.tls == Tls::VerifyFull {
            if last.ends_with("failed: server does not support SSL, but SSL was required") {
                return Self::Local(Cause::NoTls);
            }
            if last.contains("failed: SSL error: certificate verify failed") {
                return Self::Local(Cause::Untrusted);
            }
            if last.ends_with(&format!(
                "does not match host name \"{}\"",
                fields.verified_name()
            )) {
                return Self::Local(Cause::Verification);
            }
        }
        if last.starts_with("could not translate host name ")
            || last
                .ends_with("Is the server running on that host and accepting TCP/IP connections?")
            || last.ends_with("timeout expired")
        {
            return Self::Local(Cause::Unreachable);
        }
        Self::Failure(None)
    }
}
impl From<()> for ConnectError {
    fn from(_: ()) -> Self {
        Self::Failure(None)
    }
}

fn sqlstate(code: &str) -> Option<String> {
    (code.len() == 5
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
    .then(|| code.to_string())
}

impl Client {
    fn connect(config: &Connection, timeout: u32, writable: bool) -> Result<Self, ConnectError> {
        let fields = &config.fields;
        if !fields.valid() {
            return Err(().into());
        }
        let tls = match fields.tls {
            Tls::Disable => "disable",
            Tls::VerifyFull => {
                let roots = config
                    .ca
                    .as_ref()
                    .map(|cert| cert.pem.as_str())
                    .unwrap_or(include_str!(concat!(env!("OUT_DIR"), "/roots.pem")));
                std::fs::File::options()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open("roots.pem")
                    .and_then(|mut file| file.write_all(roots.as_bytes()))
                    .map_err(|_| ())?;
                "verify-full"
            }
        };
        let port = fields.port.to_string();
        // A certificate name must never select the route, even when DNS fails.
        let (host, address) = if fields.server_name.is_empty() {
            (fields.host.clone(), String::new())
        } else {
            let addresses: Vec<_> = (fields.host.as_str(), fields.port)
                .to_socket_addrs()
                .map_err(|_| ConnectError::Local(Cause::Unreachable))?
                .map(|addr| addr.ip().to_string())
                .collect();
            if addresses.is_empty() {
                return Err(ConnectError::Local(Cause::Unreachable));
            }
            (
                vec![fields.verified_name(); addresses.len()].join(","),
                addresses.join(","),
            )
        };
        // Empty libpq parameters can consult per-user files even with an empty environment.
        let params: &[(&CStr, &str)] = &[
            (c"host", &host),
            (c"hostaddr", &address),
            (c"port", &port),
            (c"dbname", &fields.database),
            (c"user", &fields.user),
            (c"password", &config.password),
            (c"passfile", "/dev/null"),
            (c"client_encoding", "UTF8"),
            (c"sslmode", tls),
            (c"sslrootcert", "roots.pem"),
            (c"sslcertmode", "disable"),
            (c"sslcert", "/dev/null"),
            (c"sslkey", "/dev/null"),
            (c"sslcrl", "/dev/null"),
            (c"gssencmode", "disable"),
            (c"application_name", "gatekeeper"),
            (c"connect_timeout", "5"),
            // Detect a lost route even when a long statement produces no rows.
            (c"keepalives_idle", "15"),
            (c"keepalives_interval", "5"),
            (c"keepalives_count", "3"),
            (c"replication", "false"),
            (
                c"options",
                "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=5000",
            ),
        ];
        let strings = params
            .iter()
            .map(|(_, val)| CString::new(*val))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        let mut keys: Vec<_> = params.iter().map(|(key, _)| key.as_ptr()).collect();
        let mut values: Vec<_> = strings.iter().map(|v| v.as_ptr()).collect();
        keys.push(ptr::null());
        values.push(ptr::null());
        // Both pointer arrays are null-terminated and their backing strings outlive the call.
        let mut client =
            unsafe { Self(pq::PQconnectStartParams(keys.as_ptr(), values.as_ptr(), 0)) };
        if client.0.is_null() {
            return Err(().into());
        }
        // Startup errors have no PGresult. Request severity and SQLSTATE only.
        unsafe { pq::PQsetErrorVerbosity(client.0, pq::PGVerbosity::PQERRORS_SQLSTATE) };
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // PQconnectStartParams has already started a nonblocking connect.
        // Polling before write readiness can miss the socket's pending error.
        let mut events = libc::POLLOUT;
        loop {
            use pq::PostgresPollingStatusType::*;
            if unsafe { pq::PQstatus(client.0) } != pq::ConnStatusType::CONNECTION_BAD {
                wait(unsafe { pq::PQsocket(client.0) }, events, until)
                    .map_err(|_| ConnectError::Local(Cause::Unreachable))?;
            }
            events = match unsafe { pq::PQconnectPoll(client.0) } {
                PGRES_POLLING_OK => break,
                PGRES_POLLING_READING => libc::POLLIN,
                PGRES_POLLING_WRITING => libc::POLLOUT,
                _ => {
                    if unsafe { pq::PQconnectionNeedsPassword(client.0) } != 0 {
                        return Err(ConnectError::Local(Cause::Login));
                    }
                    let msg = unsafe { CStr::from_ptr(pq::PQerrorMessage(client.0)) };
                    return Err(ConnectError::startup(
                        fields,
                        msg.to_str().unwrap_or_default(),
                    ));
                }
            };
        }
        if unsafe { pq::PQstatus(client.0) } != pq::ConnStatusType::CONNECTION_OK
            || (unsafe { pq::PQsslInUse(client.0) } != 0) != (fields.tls == Tls::VerifyFull)
            || !client.utf8()
        {
            return Err(().into());
        }
        // Only a change the service bound to write or destructive leaves the startup default.
        client.command(if writable {
            "BEGIN TRANSACTION READ WRITE"
        } else {
            "BEGIN TRANSACTION READ ONLY"
        })?;
        if timeout > 0 {
            // current_setting includes the unit and works without access to pg_settings.
            client.query(
                &format!("SELECT pg_catalog.set_config('statement_timeout', '{timeout}', true) FROM pg_catalog.current_setting('statement_timeout') AS configured(v) WHERE pg_catalog.texteq(v, '0') OR pg_catalog.interval_gt(v::pg_catalog.interval, '{timeout}ms')"),
                PGRES_TUPLES_OK,
            )?;
        }
        if unsafe { pq::PQserverVersion(client.0) } >= 140000 {
            // Some platforms reject this setting. Keep it local even behind a pooler.
            match client.command(
                "SAVEPOINT gatekeeper_check; SET LOCAL client_connection_check_interval = 2000; RELEASE SAVEPOINT gatekeeper_check",
            ) {
                Err(ConnectError::Failure(Some(code))) if !code.starts_with("08") => {
                    client.command(
                        "ROLLBACK TO SAVEPOINT gatekeeper_check; RELEASE SAVEPOINT gatekeeper_check",
                    )?;
                }
                result => result?,
            }
        }
        if config.pinned {
            let db = client.query("SELECT pg_catalog.current_database()", PGRES_TUPLES_OK)?;
            unsafe {
                if pq::PQntuples(db.0) != 1
                    || pq::PQnfields(db.0) != 1
                    || pq::PQgetisnull(db.0, 0, 0) != 0
                    || CStr::from_ptr(pq::PQgetvalue(db.0, 0, 0)).to_bytes()
                        != fields.database.as_bytes()
                {
                    return Err(().into());
                }
            }
        }
        Ok(client)
    }

    fn utf8(&self) -> bool {
        unsafe {
            let ptr = pq::PQparameterStatus(self.0, c"client_encoding".as_ptr());
            !ptr.is_null() && CStr::from_ptr(ptr) == c"UTF8"
        }
    }

    fn query(&mut self, sql: &str, status: pq::ExecStatusType) -> Result<Rows, ConnectError> {
        let sql = CString::new(sql).map_err(|_| ())?;
        let rows = unsafe { Rows(pq::PQexec(self.0, sql.as_ptr())) };
        if rows.0.is_null() || !self.utf8() {
            return Err(().into());
        }
        if unsafe { pq::PQresultStatus(rows.0) } != status {
            return Err(ConnectError::Failure(rows.error_code()));
        }
        Ok(rows)
    }

    fn command(&mut self, sql: &str) -> Result<(), ConnectError> {
        self.query(sql, PGRES_COMMAND_OK).map(drop)
    }
}
