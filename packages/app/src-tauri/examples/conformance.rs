// The application has no entry point that accepts raw SQL.
use gatekeeper_app::{
    executor::{Executor, Probes},
    postgres,
};
use serde_json::{Value, json};
use std::io::{self, BufRead};

fn respond(id: Value, reply: Value) {
    println!("{}", json!({"id":id,"reply":reply}));
}

fn main() -> Result<(), ()> {
    let mut executor = Executor::default();
    match std::env::args().nth(1).as_deref() {
        Some("--read") => return postgres::read::child(false),
        Some("--write") => return postgres::read::child(true),
        Some("--test-connection") => return postgres::probe(),
        // The fake peer has no private key for any real provider.
        Some("--test-provider") => {
            let root = std::fs::read_to_string("provider.pem").map_err(|_| ())?;
            return postgres::probe_with_roots(&[["cloud.example.com", &root]]);
        }
        #[cfg(debug_assertions)]
        Some("--short-commit") => {
            executor.commit_wait_cap = Some(std::time::Duration::from_millis(200))
        }
        _ => (),
    }
    let probes = std::sync::Arc::new(Probes::default());
    let mut calls = Vec::new();
    for line in io::stdin().lock().lines() {
        let body: Value = serde_json::from_str(&line.map_err(|_| ())?).map_err(|_| ())?;
        let id = body["id"].clone();
        match body["method"].as_str() {
            // The form's own test, as the host runs it. No other call may read a certificate.
            #[cfg(target_os = "macos")]
            Some(method @ ("read" | "proof" | "chosen")) => {
                use gatekeeper_app::trust::Check;
                let connection =
                    serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
                let check = match method {
                    "read" => Check::Read,
                    "proof" => Check::Proof,
                    _ => Check::Chosen,
                };
                let probes = probes.clone();
                calls.push(std::thread::spawn(move || {
                    respond(
                        id,
                        match probes.check(connection, check) {
                            Ok(Some(user)) => json!({"changeUser":user}),
                            Ok(None) => json!(true),
                            Err(e) => json!({"cause":e.cause,"certificate":e.certificate}),
                        },
                    );
                }));
            }
            Some("probe") => {
                let connection =
                    serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
                let probes = probes.clone();
                calls.push(std::thread::spawn(move || {
                    respond(id, json!(probes.test(connection).is_ok()));
                }));
            }
            // The contract's run stays read-only. A change is a separate, explicit call,
            // as the host makes it only from a binding the service returned.
            Some(method @ ("run" | "change")) => {
                let connection =
                    serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
                let lease = body["lease"].as_u64().unwrap_or(u64::MAX);
                let reply = move |reply| respond(id, reply);
                if method == "run" {
                    executor.run(connection, &body["request"], lease, None, reply);
                } else {
                    executor.run_change(connection, &body["request"], lease, None, reply);
                }
            }
            Some("cancel") => {
                let answer = executor.cancel(body["attemptId"].as_str().ok_or(())?);
                calls.push(std::thread::spawn(move || {
                    if let Ok(value) = answer.recv() {
                        respond(id, value);
                    }
                }));
            }
            Some("close") => {
                probes.close();
                executor.close();
                for call in calls.drain(..) {
                    call.join().map_err(|_| ())?;
                }
                respond(id, Value::Null);
                break;
            }
            _ => return Err(()),
        }
    }
    Ok(())
}
