use crate::profiles::{Connection, Tls};
use pq_sys::{self as pq, ExecStatusType::*};
use std::ffi::{CStr, CString};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::ptr;

#[cfg(feature = "proof")]
pub fn test(conn: Connection) -> Result<String, ()> {
    // Snapshot builds have no network access to a database.
    if conn.fields.user != "analyst" {
        return Err(());
    }
    Ok("report_reader".into())
}

#[cfg(not(feature = "proof"))]
pub fn test(conn: Connection) -> Result<String, ()> {
    use std::{
        fs,
        os::unix::fs::DirBuilderExt,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|_| ())?;
    let result = (|| {
        let mut child = Command::new(std::env::current_exe().map_err(|_| ())?)
            .arg("--test-connection")
            .env_clear()
            .env("OPENSSL_CONF", "/dev/null")
            .current_dir(&dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ())?;
        let started = Instant::now();
        let result = (|| {
            serde_json::to_writer(child.stdin.take().ok_or(())?, &conn).map_err(|_| ())?;
            while started.elapsed() < Duration::from_secs(12) {
                if let Some(status) = child.try_wait().map_err(|_| ())? {
                    if !status.success() {
                        return Err(());
                    }
                    return serde_json::from_reader(child.stdout.take().ok_or(())?.take(4096))
                        .map_err(|_| ());
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(())
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    })();
    let _ = fs::remove_file(dir.join("roots.pem"));
    let _ = fs::remove_dir(dir);
    result
}

pub fn probe() -> Result<(), ()> {
    let conn: Connection =
        serde_json::from_reader(io::stdin().take(2 * 1024 * 1024)).map_err(|_| ())?;
    let (mut client, role) = Client::connect(&conn, 5000)?;
    client.command("ROLLBACK")?;
    drop(client);
    serde_json::to_writer(io::stdout(), &role).map_err(|_| ())
}

struct Client(*mut pq::PGconn);
struct Rows(*mut pq::PGresult);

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

impl Client {
    fn connect(config: &Connection, timeout: u32) -> Result<(Self, String), ()> {
        let fields = &config.fields;
        if !fields.valid() {
            return Err(());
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
        // Empty libpq parameters can consult per-user files even with an empty environment.
        let params: [(&CStr, &str); 18] = [
            (c"host", &fields.host),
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
        let mut client = unsafe { Self(pq::PQconnectdbParams(keys.as_ptr(), values.as_ptr(), 0)) };
        if client.0.is_null()
            || unsafe { pq::PQstatus(client.0) } != pq::ConnStatusType::CONNECTION_OK
            || (unsafe { pq::PQsslInUse(client.0) } != 0) != (fields.tls == Tls::VerifyFull)
            || !client.utf8()
        {
            return Err(());
        }
        client.command("BEGIN TRANSACTION READ ONLY")?;
        client.command(&format!("SET LOCAL statement_timeout = {timeout}"))?;
        if !fields.role.is_empty() {
            client.command(&format!(
                "SET LOCAL ROLE \"{}\"",
                fields.role.replace('"', "\"\"")
            ))?;
        }
        let rows = client.query("SELECT CURRENT_USER", PGRES_TUPLES_OK)?;
        let actual = unsafe {
            if pq::PQntuples(rows.0) != 1
                || pq::PQnfields(rows.0) != 1
                || pq::PQgetisnull(rows.0, 0, 0) != 0
            {
                return Err(());
            }
            CStr::from_ptr(pq::PQgetvalue(rows.0, 0, 0))
                .to_str()
                .map_err(|_| ())?
                .to_owned()
        };
        let expected = if fields.role.is_empty() {
            &fields.user
        } else {
            &fields.role
        };
        if &actual != expected {
            return Err(());
        }
        Ok((client, actual))
    }

    fn utf8(&self) -> bool {
        unsafe {
            let ptr = pq::PQparameterStatus(self.0, c"client_encoding".as_ptr());
            !ptr.is_null() && CStr::from_ptr(ptr) == c"UTF8"
        }
    }

    fn query(&mut self, sql: &str, status: pq::ExecStatusType) -> Result<Rows, ()> {
        let sql = CString::new(sql).map_err(|_| ())?;
        let rows = unsafe { Rows(pq::PQexec(self.0, sql.as_ptr())) };
        if rows.0.is_null() || unsafe { pq::PQresultStatus(rows.0) } != status || !self.utf8() {
            return Err(());
        }
        Ok(rows)
    }

    fn command(&mut self, sql: &str) -> Result<(), ()> {
        self.query(sql, PGRES_COMMAND_OK).map(drop)
    }
}
