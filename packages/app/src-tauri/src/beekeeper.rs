//! Reads the connections saved in Beekeeper Studio, never their secrets.
use crate::{
    connection::{Tls, plain, tcp_host},
    profiles::Color,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    fs::File,
    io::Read,
    os::unix::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    sync::Mutex,
    time::{Duration, Instant},
};

#[cfg(test)]
mod tests;

// A row carries up to 4 KB of text, so this keeps a hostile file under about
// 2 MB in memory and in the reply. People pick rows from the list by hand.
const ROWS: usize = 500;

// Unquoted names on purpose: SQLite reads a missing "name" as a string.
// Each text is cut one byte past the form's limit, so a longer one is refused
// instead of shortened. The login options can hold cloud keys and the
// certificate columns hold paths: only yes or no leaves SQLite.
const QUERY: &CStr = c"SELECT
  substr(CAST(connectionType AS BLOB), 1, 1025),
  substr(CAST(name AS BLOB), 1, 1025),
  substr(CAST(host AS BLOB), 1, 1025),
  substr(CAST(defaultDatabase AS BLOB), 1, 1025),
  substr(CAST(username AS BLOB), 1, 1025),
  substr(CAST(labelColor AS BLOB), 1, 1025),
  CASE WHEN typeof(port) = 'integer' THEN port ELSE 0 END,
  sshEnabled IS NOT 0,
  readOnlyMode IS NOT 0,
  ssl IS NOT 0,
  coalesce(sslCaFile, '') <> '',
  coalesce(sslCertFile, '') <> '' OR coalesce(sslKeyFile, '') <> '',
  CASE WHEN json_valid(iamAuthOptions)
    THEN coalesce(json_extract(iamAuthOptions, '$.iamAuthenticationEnabled'), 0) IS NOT 0
    ELSE coalesce(iamAuthOptions, '') <> '' END,
  CASE WHEN json_valid(azureAuthOptions)
    THEN coalesce(json_extract(azureAuthOptions, '$.azureAuthEnabled'), 0) IS NOT 0
    ELSE coalesce(azureAuthOptions, '') <> '' END,
  socketPathEnabled IS NOT 0,
  port IS NULL
  FROM saved_connection WHERE workspaceId = -1 ORDER BY rowid LIMIT ?1";

const OK: c_int = 0;
const ERROR: c_int = 1;
const ROW: c_int = 100;
const DONE: c_int = 101;
const OPEN_READONLY: c_int = 1;
const ENABLE_VIEW: c_int = 1015;

#[link(name = "sqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(
        path: *const c_char,
        db: *mut *mut c_void,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_db_config(db: *mut c_void, option: c_int, ...) -> c_int;
    fn sqlite3_progress_handler(
        db: *mut c_void,
        steps: c_int,
        stop: extern "C" fn(*mut c_void) -> c_int,
        context: *mut c_void,
    );
    fn sqlite3_busy_timeout(db: *mut c_void, ms: c_int) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut c_void,
        sql: *const c_char,
        len: c_int,
        statement: *mut *mut c_void,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_bind_int64(statement: *mut c_void, index: c_int, value: i64) -> c_int;
    fn sqlite3_step(statement: *mut c_void) -> c_int;
    fn sqlite3_column_blob(statement: *mut c_void, column: c_int) -> *const c_void;
    fn sqlite3_column_bytes(statement: *mut c_void, column: c_int) -> c_int;
    fn sqlite3_column_int64(statement: *mut c_void, column: c_int) -> i64;
    fn sqlite3_finalize(statement: *mut c_void) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Unsupported {
    Aws,
    Azure,
    Socket,
    Redshift,
    CockroachDb,
    Greengage,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    name: String,
    host: String,
    port: Option<u16>,
    database: String,
    user: String,
    tls: Tls,
    color: Color,
    read_only: bool,
    ca_certificate: bool,
    client_certificate: bool,
    unsupported: Option<Unsupported>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct List {
    connections: Vec<Candidate>,
    left_out: bool,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Failure {
    Unreadable,
    UnknownFormat,
}

pub fn available(path: &Path) -> bool {
    path.is_file()
}

pub fn list(path: &Path) -> Value {
    // Taken before any wait, so calls that queue up share the limit.
    match read(path, Instant::now() + Duration::from_secs(3)) {
        Ok(list) => json!(list),
        Err(failure) => json!({"error":failure}),
    }
}

fn read(path: &Path, deadline: Instant) -> Result<List, Failure> {
    // Closing any descriptor on a file drops every lock this process holds on
    // it, so a second header check must not overlap an open query.
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock();
    // SQLite looks for companion files next to the target of a link.
    let path = path.canonicalize().map_err(|_| Failure::Unreadable)?;
    if !path.is_file() {
        return Err(Failure::Unreadable);
    }
    let mut header = [0; 20];
    File::open(&path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map_err(|_| Failure::Unreadable)?;
    // In WAL mode even a read-only open can write beside the database. SQLite
    // picks that mode from these two bytes, or from a leftover -wal file.
    let mut wal = path.clone().into_os_string();
    wal.push("-wal");
    if !header.starts_with(b"SQLite format 3\0")
        || header[18..] != [1, 1]
        || Path::new(&wal).exists()
    {
        return Err(Failure::Unreadable);
    }
    let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| Failure::Unreadable)?;
    let (mut db, mut statement) = (null_mut(), null_mut());
    unsafe {
        let list = if sqlite3_open_v2(path.as_ptr(), &mut db, OPEN_READONLY, null()) == OK
            && sqlite3_db_config(db, ENABLE_VIEW, 0, null_mut::<c_int>()) == OK
        {
            query(db, &mut statement, &deadline)
        } else {
            Err(Failure::Unreadable)
        };
        // Both accept null, and a failed open still needs its close.
        sqlite3_finalize(statement);
        sqlite3_close(db);
        list
    }
}

extern "C" fn expired(deadline: *mut c_void) -> c_int {
    (Instant::now() >= unsafe { *deadline.cast::<Instant>() }).into()
}

unsafe fn query(
    db: *mut c_void,
    statement: &mut *mut c_void,
    deadline: &Instant,
) -> Result<List, Failure> {
    let mut list = List::default();
    unsafe {
        sqlite3_busy_timeout(db, 1000);
        // As often as SQLite allows: one step on a huge value can take a second.
        let context = std::ptr::from_ref(deadline).cast_mut().cast();
        sqlite3_progress_handler(db, 1, expired, context);
        match sqlite3_prepare_v2(db, QUERY.as_ptr(), -1, statement, null_mut()) & 0xff {
            OK => (),
            // A missing table or column, or a view.
            ERROR => return Err(Failure::UnknownFormat),
            _ => return Err(Failure::Unreadable),
        }
        let row = *statement;
        sqlite3_bind_int64(row, 1, ROWS as i64 + 1);
        for count in 0.. {
            match sqlite3_step(row) {
                DONE => break,
                ROW if count == ROWS => {
                    list.truncated = true;
                    break;
                }
                ROW => match candidate(row) {
                    Some(found) => list.connections.push(found),
                    None => list.left_out = true,
                },
                _ => return Err(Failure::Unreadable),
            }
        }
    }
    Ok(list)
}

// None for a tunnel or another database type.
unsafe fn candidate(row: *mut c_void) -> Option<Candidate> {
    let text = |column| unsafe {
        let start = sqlite3_column_blob(row, column).cast::<u8>();
        let len = sqlite3_column_bytes(row, column) as usize;
        // SQLite returns null for an empty value.
        let bytes = if start.is_null() {
            &[]
        } else {
            std::slice::from_raw_parts(start, len)
        };
        // What the form would refuse is left for the person to fill.
        std::str::from_utf8(bytes)
            .ok()
            .filter(|s| plain(s) && !s.trim().is_empty())
            .unwrap_or_default()
            .to_owned()
    };
    let number = |column| unsafe { sqlite3_column_int64(row, column) };
    let flag = |column| number(column) != 0;
    let unsupported = match text(0).as_str() {
        "postgresql" | "postgres" | "psql" if flag(12) => Some(Unsupported::Aws),
        "postgresql" | "postgres" | "psql" if flag(13) => Some(Unsupported::Azure),
        "postgresql" | "postgres" | "psql" if flag(14) => Some(Unsupported::Socket),
        "postgresql" | "postgres" | "psql" => None,
        "redshift" => Some(Unsupported::Redshift),
        "cockroachdb" => Some(Unsupported::CockroachDb),
        "greengage" => Some(Unsupported::Greengage),
        _ => return None,
    };
    if flag(7) {
        return None;
    }
    let mut name = text(1).trim().to_owned();
    if name.encode_utf16().count() > 200 {
        name.clear();
    }
    let mut host = text(2).trim().to_owned();
    if !tcp_host(&host) {
        host.clear();
    }
    let tls = flag(9);
    Some(Candidate {
        name,
        host,
        port: if flag(15) && unsupported.is_none() {
            // What Beekeeper Studio uses when none is saved. Others differ.
            Some(5432)
        } else {
            u16::try_from(number(6)).ok().filter(|port| *port > 0)
        },
        database: text(3),
        user: text(4),
        tls: if tls { Tls::VerifyFull } else { Tls::Disable },
        color: match text(5).as_str() {
            "orange" | "yellow" => Color::Honey,
            "red" | "pink" => Color::Rose,
            "green" => Color::Mint,
            "blue" => Color::Sky,
            "purple" => Color::Iris,
            _ => Color::Graphite,
        },
        read_only: flag(8),
        // Its files count only while TLS is on.
        ca_certificate: tls && flag(10),
        client_certificate: tls && flag(11),
        unsupported,
    })
}
