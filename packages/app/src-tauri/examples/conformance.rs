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
    match std::env::args().nth(1).as_deref() {
        Some("--read") => return postgres::read::child(),
        Some("--test-connection") => return postgres::probe(),
        _ => (),
    }
    let mut executor = Executor::default();
    let probes = std::sync::Arc::new(Probes::default());
    let mut calls = Vec::new();
    for line in io::stdin().lock().lines() {
        let body: Value = serde_json::from_str(&line.map_err(|_| ())?).map_err(|_| ())?;
        let id = body["id"].clone();
        match body["method"].as_str() {
            Some("probe") => {
                let connection =
                    serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
                let probes = probes.clone();
                calls.push(std::thread::spawn(move || {
                    respond(id, json!(matches!(probes.test(connection), Ok(Some(_)))));
                }));
            }
            Some("run") => {
                let connection =
                    serde_json::from_value(body["connection"].clone()).map_err(|_| ())?;
                executor.run(
                    connection,
                    &body["request"],
                    body["lease"].as_u64().unwrap_or(u64::MAX),
                    None,
                    move |reply| respond(id, reply),
                );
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
