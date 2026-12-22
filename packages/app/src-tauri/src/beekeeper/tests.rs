use super::*;
use crate::profiles::Profiles;
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
};
use uuid::Uuid;

const NEEDED: [&str; 17] = [
    "workspaceId",
    "connectionType",
    "name",
    "host",
    "port",
    "username",
    "defaultDatabase",
    "labelColor",
    "readOnlyMode",
    "sshEnabled",
    "socketPathEnabled",
    "ssl",
    "sslCaFile",
    "sslCertFile",
    "sslKeyFile",
    "iamAuthOptions",
    "azureAuthOptions",
];
const SECRETS: [&str; 6] = [
    "password",
    "url",
    "sshPassword",
    "sshKeyfilePassword",
    "sshBastionPassword",
    "sshBastionKeyfilePassword",
];
const TABLE: &str = "CREATE TABLE saved_connection (
  id INTEGER PRIMARY KEY, workspaceId integer NOT NULL DEFAULT -1,
  connectionType varchar DEFAULT 'postgresql', name varchar DEFAULT 'Billing',
  host varchar DEFAULT 'db.example.com', port integer DEFAULT 5432,
  username varchar DEFAULT 'analyst', defaultDatabase varchar DEFAULT 'ledger',
  labelColor varchar DEFAULT 'default', readOnlyMode boolean NOT NULL DEFAULT 0,
  sshEnabled boolean NOT NULL DEFAULT 0, socketPathEnabled boolean NOT NULL DEFAULT 0,
  ssl boolean NOT NULL DEFAULT 0, sslCaFile varchar, sslCertFile varchar, sslKeyFile varchar,
  iamAuthOptions text DEFAULT '{}', azureAuthOptions text DEFAULT '{}',
  password varchar DEFAULT 'sealed', url varchar DEFAULT 'sealed',
  sshPassword varchar DEFAULT 'sealed', sshKeyfilePassword varchar DEFAULT 'sealed',
  sshBastionPassword varchar DEFAULT 'sealed', sshBastionKeyfilePassword varchar DEFAULT 'sealed');";

// The system's own tool is a separate process, as the other app is.
fn sqlite(path: &Path) -> Child {
    Command::new("/usr/bin/sqlite3")
        .arg("-batch")
        .arg(path)
        .env_clear()
        .env("HOME", path.parent().unwrap())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

fn run(path: &Path, sql: &str) {
    let mut tool = sqlite(path);
    tool.stdin
        .take()
        .unwrap()
        .write_all(format!(".bail on\n{sql}\n").as_bytes())
        .unwrap();
    assert!(tool.wait().unwrap().success(), "{sql}");
}

// Leaves the tool open in the state the statements put it in.
fn hold(path: &Path, sql: &str) -> Child {
    let mut tool = sqlite(path);
    writeln!(tool.stdin.as_mut().unwrap(), "{sql}\nSELECT 'held';").unwrap();
    let mut lines = BufReader::new(tool.stdout.as_mut().unwrap()).lines();
    assert!(lines.any(|line| line.unwrap() == "held"));
    tool
}

fn file() -> PathBuf {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    dir.join("app.db")
}

fn database(sql: &str) -> PathBuf {
    let path = file();
    run(&path, &format!("{TABLE}{sql}"));
    path
}

fn folder(path: &Path) -> BTreeMap<OsString, Vec<u8>> {
    fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (entry.file_name(), fs::read(entry.path()).unwrap())
        })
        .collect()
}

// Every read in these tests also proves that nothing changed on disk.
fn list(path: &Path) -> Value {
    let before = folder(path);
    let reply = super::list(path);
    assert!(folder(path) == before, "the read changed the folder");
    reply
}

#[test]
fn a_normal_list_keeps_what_the_form_needs_and_no_secret() {
    let path = database(
        "INSERT INTO saved_connection DEFAULT VALUES;
        INSERT INTO saved_connection (name, host, port, username, defaultDatabase, labelColor,
          readOnlyMode, ssl, sslCaFile, sslCertFile, connectionType)
        VALUES ('équipe EU', ' 10.0.0.1 ', 6432, 'a@b', 'ledger eu', 'blue', 1, 1,
          '/sealed/ca.pem', '/sealed/client.pem', 'psql');
        INSERT INTO saved_connection (ssl, sslKeyFile, port) VALUES (1, '/sealed/key', NULL);
        INSERT INTO saved_connection (sslCaFile, sslKeyFile) VALUES ('/sealed/ca', '/sealed/key');",
    );
    assert!(available(&path));
    let reply = list(&path);
    assert!(!reply.to_string().contains("sealed"));
    let row = json!({"name":"Billing","host":"db.example.com","port":5432,"database":"ledger",
        "user":"analyst","tls":"disable","color":"Graphite","readOnly":false,
        "caCertificate":false,"clientCertificate":false,"unsupported":null});
    let mut key = row.clone();
    key["tls"] = json!("verify-full");
    key["clientCertificate"] = json!(true);
    assert_eq!(
        reply,
        json!({"connections":[
            row,
            {"name":"équipe EU","host":"10.0.0.1","port":6432,"database":"ledger eu",
                "user":"a@b","tls":"verify-full","color":"Sky","readOnly":true,
                "caCertificate":true,"clientCertificate":true,"unsupported":null},
            key,
            row,
        ],"leftOut":false,"truncated":false})
    );
}

#[test]
fn an_imported_row_saves_like_a_typed_one_and_stays_read_only() {
    let path =
        database("INSERT INTO saved_connection (readOnlyMode, labelColor) VALUES (1, 'pink');");
    let row = &list(&path)["connections"][0];
    let mut fields = json!({});
    for key in ["name", "host", "port", "database", "user", "tls"] {
        fields[key] = row[key].clone();
    }
    let mut store = Profiles::open(path.parent().unwrap(), Uuid::new_v4()).unwrap();
    let draft = json!({"action":"save","fields":fields,"color":row["color"],
        "readOnly":row["readOnly"],"password":"","confirmed":false});
    let saved = store
        .prepare(&draft, |_| false)
        .unwrap()
        .finish(|_| panic!("unexpected connection"));
    assert_eq!(saved["profiles"][0]["readOnly"], true);
    assert_eq!(saved["profiles"][0]["settings"]["color"], "Rose");
    assert_eq!(saved["profiles"][0]["hasPassword"], false);
}

#[test]
fn colors_become_one_of_ours() {
    for (theirs, ours) in [
        ("'red'", "Rose"),
        ("'orange'", "Honey"),
        ("'yellow'", "Honey"),
        ("'green'", "Mint"),
        ("'purple'", "Iris"),
        ("'#123456'", "Graphite"),
        ("NULL", "Graphite"),
    ] {
        let path = database(&format!(
            "INSERT INTO saved_connection (labelColor) VALUES ({theirs});"
        ));
        assert_eq!(list(&path)["connections"][0]["color"], ours);
    }
}

#[test]
fn other_engines_and_tunnels_only_count_as_left_out() {
    let nothing = |left_out| json!({"connections":[],"leftOut":left_out,"truncated":false});
    assert_eq!(list(&database("")), nothing(false));
    for sql in [
        "INSERT INTO saved_connection (connectionType) VALUES ('mysql'), ('sqlite'), (NULL);",
        "INSERT INTO saved_connection (sshEnabled) VALUES (1);",
        "INSERT INTO saved_connection (sshEnabled, connectionType) VALUES (1, 'redshift');",
        // An unclear flag is read as the careful answer.
        "INSERT INTO saved_connection (sshEnabled) VALUES ('yes');",
    ] {
        assert_eq!(list(&database(sql)), nothing(true), "{sql}");
    }
    // Rows of a cloud workspace are not saved on this Mac.
    let cloud = database("INSERT INTO saved_connection (workspaceId) VALUES (4);");
    assert_eq!(list(&cloud), nothing(false));
}

#[test]
fn logins_and_engines_the_app_cannot_use_are_named() {
    for (column, value, unsupported) in [
        ("connectionType", "'redshift'", json!("redshift")),
        ("connectionType", "'cockroachdb'", json!("cockroachdb")),
        ("connectionType", "'greengage'", json!("greengage")),
        ("connectionType", "'postgres'", Value::Null),
        ("socketPathEnabled", "1", json!("socket")),
    ] {
        let path = database(&format!(
            "INSERT INTO saved_connection ({column}, port) VALUES ({value}, NULL);"
        ));
        let row = &list(&path)["connections"][0];
        assert_eq!(row["unsupported"], unsupported, "{column} {value}");
        // Only a row the person can import gets PostgreSQL's usual port.
        let port = unsupported.is_null().then_some(5432);
        assert_eq!(row["port"], json!(port), "{column} {value}");
    }
}

#[test]
fn a_cloud_login_counts_only_when_it_is_on_or_unclear() {
    for (column, key, name) in [
        ("iamAuthOptions", "iamAuthenticationEnabled", "aws"),
        ("azureAuthOptions", "azureAuthEnabled", "azure"),
    ] {
        for (value, on) in [
            ("NULL".to_owned(), false),
            ("''".to_owned(), false),
            ("'{}'".to_owned(), false),
            ("'null'".to_owned(), false),
            (format!(r#"'{{"{key}":null}}'"#), false),
            (format!(r#"'{{"{key}":false,"authType":"x"}}'"#), false),
            (
                format!(r#"'{{"{key}":true,"secretAccessKey":"sealed"}}'"#),
                true,
            ),
            ("'{not json'".to_owned(), true),
            ("' '".to_owned(), true),
            ("x'00ff'".to_owned(), true),
        ] {
            let path = database(&format!(
                "INSERT INTO saved_connection ({column}) VALUES ({value});"
            ));
            let reply = list(&path);
            assert_eq!(
                reply["connections"][0]["unsupported"],
                json!(on.then_some(name)),
                "{column} {value}"
            );
            assert!(!reply.to_string().contains("sealed"));
        }
    }
}

#[test]
fn a_view_is_not_the_format_we_know() {
    let path = database(
        "ALTER TABLE saved_connection RENAME TO other;
        CREATE VIEW saved_connection AS SELECT id AS rowid, * FROM other;",
    );
    assert_eq!(list(&path), json!({"error":"unknownFormat"}));
}

#[test]
fn the_deadline_stops_a_query_that_never_ends() {
    // The counter never passes the filter, so only the deadline ends this scan.
    let path = file();
    let mut columns = "0 AS rowid".to_owned();
    for name in NEEDED {
        columns += &format!(", i AS {name}");
    }
    run(
        &path,
        &format!(
            "CREATE VIEW saved_connection AS WITH RECURSIVE
            n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT {columns} FROM n;"
        ),
    );
    let name = CString::new(path.as_os_str().as_bytes()).unwrap();
    let start = Instant::now();
    let (mut db, mut statement) = (null_mut(), null_mut());
    // Past the reader's own refusal of views, which would hide the endless scan.
    let result = unsafe {
        assert_eq!(
            sqlite3_open_v2(name.as_ptr(), &mut db, OPEN_READONLY, null()),
            OK
        );
        let result = query(db, &mut statement, &(start + Duration::from_millis(200)));
        sqlite3_finalize(statement);
        sqlite3_close(db);
        result
    };
    assert!(matches!(result, Err(Failure::Unreadable)));
    let spent = start.elapsed();
    assert!(spent >= Duration::from_millis(200) && spent < Duration::from_secs(2));
}

#[test]
fn a_call_that_waited_past_its_deadline_reads_nothing() {
    let path = database("INSERT INTO saved_connection DEFAULT VALUES;");
    assert!(matches!(
        read(&path, Instant::now()),
        Err(Failure::Unreadable)
    ));
    assert_eq!(list(&path)["connections"][0]["name"], "Billing");
}

#[test]
fn an_absurd_value_empties_its_field_and_nothing_else() {
    for (column, value, field, seen) in [
        ("name", "printf('%.201c', 'x')", "name", json!("")),
        ("name", "printf('%.*c', 5000000, 'x')", "name", json!("")),
        ("name", "'a' || char(10) || 'b'", "name", json!("")),
        ("name", "CAST(x'61ff62' AS TEXT)", "name", json!("")),
        ("name", "x'00'", "name", json!("")),
        ("name", "NULL", "name", json!("")),
        ("name", "42", "name", json!("42")),
        ("host", "'db.example.com,other'", "host", json!("")),
        ("host", "'/var/run/postgresql'", "host", json!("")),
        ("host", "printf('%.300c', 'x')", "host", json!("")),
        ("username", "'a' || char(0) || 'b'", "user", json!("")),
        ("username", "'  '", "user", json!("")),
        (
            "defaultDatabase",
            "printf('%.1025c', 'x')",
            "database",
            json!(""),
        ),
        (
            "defaultDatabase",
            "printf('%.1024c', 'x')",
            "database",
            json!("x".repeat(1024)),
        ),
        ("port", "0", "port", Value::Null),
        ("port", "-1", "port", Value::Null),
        ("port", "70968", "port", Value::Null),
        ("port", "9223372036854775807", "port", Value::Null),
        ("port", "'5432abc'", "port", Value::Null),
        ("readOnlyMode", "'maybe'", "readOnly", json!(true)),
        ("ssl", "'maybe'", "tls", json!("verify-full")),
        ("password", "zeroblob(5000000)", "name", json!("Billing")),
    ] {
        let path = database(&format!(
            "INSERT INTO saved_connection ({column}) VALUES ({value});
            INSERT INTO saved_connection DEFAULT VALUES;"
        ));
        let reply = list(&path);
        let mut expected = reply["connections"][1].clone();
        assert_eq!(expected["name"], "Billing");
        expected[field] = seen;
        assert_eq!(reply["connections"][0], expected, "{column} {value}");
    }
}

#[test]
fn a_long_list_is_cut_and_says_so() {
    for (rows, truncated) in [(ROWS, false), (ROWS + 1, true)] {
        let path = database(&format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {rows})
            INSERT INTO saved_connection (name) SELECT 'Row ' || i FROM n;"
        ));
        let reply = list(&path);
        let found = reply["connections"].as_array().unwrap();
        assert_eq!(found.len(), ROWS);
        assert_eq!(found[ROWS - 1]["name"], format!("Row {ROWS}"));
        assert_eq!(reply["truncated"], truncated);
    }
}

#[test]
fn each_needed_column_is_required_and_no_secret_one_is_named() {
    let unknown = json!({"error":"unknownFormat"});
    for column in NEEDED {
        let path = database(&format!(
            "INSERT INTO saved_connection DEFAULT VALUES;
            ALTER TABLE saved_connection DROP COLUMN {column};"
        ));
        assert_eq!(list(&path), unknown, "{column}");
    }
    let path = file();
    run(&path, "CREATE TABLE other (id integer);");
    assert_eq!(list(&path), unknown);
    let mut sql = "INSERT INTO saved_connection DEFAULT VALUES;".to_owned();
    for column in SECRETS {
        sql += &format!("ALTER TABLE saved_connection DROP COLUMN {column};");
    }
    assert_eq!(list(&database(&sql))["connections"][0]["name"], "Billing");
}

#[test]
fn anything_but_a_settled_database_is_unreadable() {
    let unreadable = json!({"error":"unreadable"});
    let missing = file();
    assert!(!available(&missing));
    assert_eq!(list(&missing), unreadable);
    let folder = missing.parent().unwrap();
    assert!(!available(folder));
    assert_eq!(super::list(folder), unreadable);
    let mut damaged = fs::read(database("")).unwrap();
    damaged[100..].fill(0xff);
    for bytes in [vec![], b"SQLite".to_vec(), vec![b'x'; 8192], damaged] {
        let path = file();
        fs::write(&path, bytes).unwrap();
        assert_eq!(list(&path), unreadable);
    }

    let wal = database("PRAGMA journal_mode = WAL; INSERT INTO saved_connection DEFAULT VALUES;");
    assert_eq!(list(&wal), unreadable);
    let mut owner = hold(&wal, "INSERT INTO saved_connection DEFAULT VALUES;");
    assert_eq!(list(&wal), unreadable);
    drop(owner.stdin.take());
    owner.wait().unwrap();

    // The header alone does not decide: SQLite follows a leftover -wal file.
    let leftover = database("INSERT INTO saved_connection DEFAULT VALUES;");
    fs::write(leftover.with_extension("db-wal"), "x").unwrap();
    assert_eq!(list(&leftover), unreadable);
}

#[test]
fn a_journal_left_by_a_crash_is_neither_used_nor_removed() {
    let path = database(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
        INSERT INTO saved_connection (password) SELECT hex(zeroblob(2000)) FROM n;",
    );
    // A tiny cache makes SQLite write to the database before the commit.
    let mut writer = hold(
        &path,
        "PRAGMA cache_size = 1; PRAGMA cache_spill = 1; BEGIN; UPDATE saved_connection SET name = 'Uncommitted';",
    );
    writer.kill().unwrap();
    writer.wait().unwrap();
    // Zero until the first of those writes, and SQLite then ignores the journal.
    assert!(fs::read(path.with_extension("db-journal")).unwrap()[0] != 0);
    assert_eq!(list(&path), json!({"error":"unreadable"}));
}

#[test]
fn a_busy_writer_is_waited_for_then_reported() {
    let path = database("INSERT INTO saved_connection DEFAULT VALUES;");
    let mut writer = hold(
        &path,
        "BEGIN; UPDATE saved_connection SET name = 'Uncommitted';",
    );
    let reply = super::list(&path);
    assert_eq!(reply["connections"][0]["name"], "Billing");
    writer.kill().unwrap();
    writer.wait().unwrap();

    let path = database("INSERT INTO saved_connection DEFAULT VALUES;");
    let mut writer = hold(&path, "BEGIN EXCLUSIVE;");
    assert_eq!(super::list(&path), json!({"error":"unreadable"}));
    writeln!(writer.stdin.as_mut().unwrap(), "COMMIT;").unwrap();
    drop(writer.stdin.take());
    writer.wait().unwrap();
    assert_eq!(list(&path)["connections"][0]["name"], "Billing");
    // The read released its lock and its file.
    run(&path, "UPDATE saved_connection SET name = 'After';");
}
