use super::{Run, sample};
use crate::{Arc, Host, Mutex, profiles::Response};
use serde_json::{Value, json};
use std::{
    env,
    io::{BufRead, BufReader, Write},
    os::fd::AsRawFd,
    process::Child,
    thread,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};

fn check(ok: bool) -> Result<(), ()> {
    ok.then_some(()).ok_or(())
}
fn request(host: &Mutex<Host>, input: Value) -> Result<Value, ()> {
    match host.lock().map_err(|_| ())?.handle(&input)? {
        Response::Done(v) => Ok(v),
        _ => Err(()),
    }
}

pub(super) fn reused(host: &Mutex<Host>, port: u16) -> Result<bool, ()> {
    let data = request(host, json!({"action":"profiles"}))?;
    let profiles = data.as_array().ok_or(())?;
    if env::var("GATEKEEPER_TEST_ACCEPT").as_deref() == Ok("fresh") {
        check(profiles.is_empty())?;
        return Ok(false);
    }
    check(env::var("GATEKEEPER_TEST_ACCEPT").as_deref() == Ok("reuse") && profiles.len() == 2)?;
    for (p, name, db) in [
        (&profiles[0], "Billing", "gatekeeper_test"),
        (&profiles[1], "Warehouse", "gatekeeper_warehouse"),
    ] {
        check(
            p["name"] == name
                && p["database"] == db
                && p["host"] == "127.0.0.1"
                && p["port"] == port
                && p["user"] == "gatekeeper_test"
                && p["role"] == "pg_read_all_data",
        )?;
    }
    let prior = request(
        host,
        json!({"action":"history","id":profiles[0]["profileId"]}),
    )?;
    let approved = prior["page"]
        .as_array()
        .ok_or(())?
        .iter()
        .find(|r| r["state"] == "approved")
        .ok_or(())?;
    let rows = request(
        host,
        json!({"action":"rows","id":profiles[0]["profileId"],"requestId":approved["id"]}),
    )?;
    check(rows["rows"][0][0] == "billing-only")?;
    println!("verified sealed Billing history after full app relaunch");
    Ok(true)
}

fn tool(child: &mut Child, id: u32, name: &str, arguments: Value) -> Result<Value, ()> {
    let input = child.stdin.as_mut().ok_or(())?;
    writeln!(input,"{}",json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}})).map_err(|_|())?;
    let out = child.stdout.as_mut().ok_or(())?;
    let mut fd = libc::pollfd {
        fd: out.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    check(unsafe { libc::poll(&mut fd, 1, 7000) } > 0)?;
    let mut line = String::new();
    BufReader::new(out).read_line(&mut line).map_err(|_| ())?;
    let frame: Value = serde_json::from_str(&line).map_err(|_| ())?;
    check(frame["id"] == id && frame["result"].is_object())?;
    if frame["result"]["isError"] == true {
        return Ok(Value::Null);
    }
    serde_json::from_str(frame["result"]["content"][0]["text"].as_str().ok_or(())?).map_err(|_| ())
}

fn submit(child: &mut Child, id: u32, target: &str, sql: &str) -> Result<String, ()> {
    let args = json!({"target":target,"sql":sql,"intent":"Test the connection","idempotency_key":format!("ticket-{id}")});
    let first = tool(child, id, "submit_targeted_query", args.clone())?;
    let again = tool(child, id + 1, "submit_targeted_query", args)?;
    check(first["requestId"] == again["requestId"])?;
    Ok(first["requestId"].as_str().ok_or(())?.to_string())
}

fn outcome(child: &mut Child, id: u32, ticket: &str) -> Result<Value, ()> {
    tool(
        child,
        id,
        "get_query_result",
        json!({"request_id":ticket,"wait_ms":5000}),
    )
}

pub(super) fn exercise(window: &WebviewWindow, stage: &str) -> Result<String, ()> {
    if matches!(
        stage,
        "start"
            | "warehouse"
            | "withdraw"
            | "changed"
            | "restore"
            | "interrupt"
            | "reconnect"
            | "sleep"
            | "export"
    ) {
        println!("acceptance {stage}");
    }
    let run = window.state::<Run>();
    let host = window.state::<Arc<Mutex<Host>>>();
    let local = env::var("GATEKEEPER_TEST_MODEL").as_deref() == Ok("laya");
    if stage == "auto" {
        sample(window, "codex-cli")?;
    }
    if stage == "start" {
        for client in ["codex-cli", "codex-cli", "claude-code"] {
            sample(window, client)?;
        }
    }
    if stage == "reconnect" {
        sample(window, "close")?;
        sample(window, "claude-code")?;
    }
    let mut children = run.samples.lock().map_err(|_| ())?;
    let mut ids = run.tickets.lock().map_err(|_| ())?;
    let access = || request(&host, json!({"action":"accesses"}));
    match stage {
        "auto" if ids.is_empty() && children.len() == 1 => {
            for (id, sql) in [
                (10, "SELECT marker FROM public.invoices WHERE id = 1"),
                (12, "SELECT email FROM public.invoices WHERE id = 1"),
            ] {
                ids.push(submit(&mut children[0], id, "Billing", sql)?);
                // Measure cold and warm local checks separately.
                if local {
                    break;
                }
            }
        }
        "second" if local && ids.len() == 1 && children.len() == 1 => {
            ids.push(submit(
                &mut children[0],
                12,
                "Billing",
                "SELECT email FROM public.invoices WHERE id = 1",
            )?);
        }
        "delivered" if ids.len() == 2 && children.len() == 1 => {
            let result = outcome(&mut children[0], 14, &ids[0])?;
            check(result["terminal"]["rows"] == json!([["billing-only"]]))?;
            let state = access()?;
            check(
                state["reviews"].as_array().ok_or(())?.len() == 1
                    && state["reviews"][0]["id"] == ids[1],
            )?;
            let decision = &state["reviews"][0]["decision"];
            if local {
                check(
                    decision["model"] == gatekeeper_app::laya::ID
                        && decision["concerns"]
                            .as_array()
                            .is_some_and(|ids| ids.contains(&json!("personal_disclosure"))),
                )?;
            } else {
                check(decision["concerns"] == json!(["personal_disclosure"]))?;
            }
            let page = request(
                &host,
                json!({"action":"history","id":state["automatic"][0]}),
            )?;
            let source = if local { "human" } else { "automatic" };
            check(page["page"][0]["approval"]["source"] == source)?;
            println!("verified {source} approval, its result and a held read");
        }
        "start" if ids.is_empty() && children.len() == 3 => {
            for (i, c) in children.iter_mut().enumerate() {
                let sql = if i == 0 {
                    "SELECT marker, pg_sleep(6) FROM public.invoices"
                } else {
                    "SELECT marker FROM public.invoices"
                };
                let id = submit(c, 10, "Billing", sql)?;
                check(!ids.contains(&id))?;
                ids.push(id);
            }
            for (i, c) in children.iter_mut().enumerate() {
                for (j, id) in ids.iter().enumerate() {
                    if i == j {
                        continue;
                    }
                    for (n, name) in ["get_query_result", "cancel_query"].iter().enumerate() {
                        check(
                            tool(c, 20 + (2 * j + n) as u32, name, json!({"request_id":id}))?
                                .is_null(),
                        )?;
                    }
                }
            }
            println!(
                "verified three distinct tickets, three replays and twelve foreign read and cancellation refusals"
            );
        }
        "warehouse" if ids.len() == 3 && children.len() == 3 => {
            let roster = access()?;
            check(roster["agents"].as_array().ok_or(())?.len() == 2)?;
            for (i, n) in [2, 1].into_iter().enumerate() {
                let a = &roster["agents"][i];
                check(
                    a["allowed"].as_array().ok_or(())?.len() == 1
                        && a["sessions"].as_array().ok_or(())?.len() == n,
                )?;
            }
            ids.push(submit(
                &mut children[0],
                30,
                "Warehouse",
                "SELECT marker FROM public.stock",
            )?);
            println!("verified two Billing grants for three live sessions");
        }
        "withdraw" if ids.len() == 4 && children.len() == 3 => {
            for (i, id) in ids.iter().enumerate() {
                let data = outcome(&mut children[i % 3], 40 + i as u32, id)?;
                check(
                    data["terminal"]["rows"][0][0]
                        == if i == 3 {
                            "warehouse-only"
                        } else {
                            "billing-only"
                        },
                )?;
            }
            println!("verified four manual results on their own sessions and databases");
            let roster = access()?;
            let a = &roster["agents"][0]["allowed"];
            let profiles = request(&host, json!({"action":"profiles"}))?;
            let granted = |id: &Value| {
                a.as_array()
                    .ok_or(())?
                    .iter()
                    .find(|g| g["profileId"] == *id)
                    .map(|g| g["generation"].clone())
                    .ok_or(())
            };
            let billing = granted(&profiles[0]["profileId"])?;
            let warehouse = granted(&profiles[1]["profileId"])?;
            request(&host, json!({"action":"withdraw","id":billing}))?;
            for i in 0..2 {
                check(outcome(&mut children[i], 50, &ids[i])?["state"] == "rejected")?;
            }
            check(
                outcome(&mut children[2], 51, &ids[2])?["terminal"]["rows"][0][0] == "billing-only",
            )?;
            check(profiles[1]["name"] == "Stock")?;
            check(access()?["agents"][0]["allowed"][0]["generation"] == warehouse)?;
            check(
                outcome(&mut children[0], 52, &ids[3])?["terminal"]["rows"][0][0]
                    == "warehouse-only",
            )?;
        }
        "changed" if ids.len() == 4 && children.len() == 3 => {
            check(
                request(&host, json!({"action":"profiles"}))?[1]["database"] == "missing_warehouse",
            )?;
            check(access()?["agents"][0]["allowed"] == json!([]))?;
            check(outcome(&mut children[0], 53, &ids[3])?["state"] == "rejected")?;
            ids.push(submit(
                &mut children[0],
                60,
                "Warehouse",
                "SELECT marker FROM public.stock",
            )?);
            println!("verified scoped withdrawal, rename continuity and destination invalidation");
        }
        "restore" if ids.len() == 5 && children.len() == 3 => {
            check(
                request(&host, json!({"action":"profiles"}))?[1]["database"]
                    == "gatekeeper_warehouse",
            )?;
            check(access()?["agents"][0]["allowed"] == json!([]))?;
            for i in [3, 4] {
                check(outcome(&mut children[0], 70 + i as u32, &ids[i])?["state"] == "rejected")?;
            }
            ids.push(submit(
                &mut children[2],
                80,
                "Billing",
                "SELECT pg_sleep(10)",
            )?);
            println!("verified old grants do not revive on restoring Warehouse");
        }
        "interrupt" if ids.len() == 6 => {
            for _ in 0..50 {
                if host.lock().map_err(|_| ())?.interrupt_sent(&ids[5])? {
                    println!("verified handoff before service loss");
                    return Ok(String::new());
                }
                thread::sleep(Duration::from_millis(50));
            }
            return Err(());
        }
        "reconnect" if ids.len() == 6 && children.len() == 1 => {
            ids.push(submit(
                &mut children[0],
                90,
                "Billing",
                "SELECT marker FROM public.invoices",
            )?);
        }
        "sleep" if ids.len() == 7 => {
            let before = access()?;
            let pending = &before["reviews"][0];
            check(pending["id"] == ids[6])?;
            let guard = host.lock().map_err(|_| ())?;
            thread::sleep(Duration::from_secs(32));
            drop(guard);
            thread::sleep(Duration::from_secs(2));
            let stale =
                json!({"action":"review","reference":pending["reference"],"decision":"approve"});
            check(request(&host, stale).is_err())?;
            let current = access()?;
            check(
                current["reviews"].as_array().ok_or(())?.len() == 1
                    && current["reviews"][0]["id"] == ids[6],
            )?;
            println!(
                "verified owner lease expiry, stale click refusal and no replay after dispatch"
            );
        }
        "export" if ids.len() == 7 && children.len() == 1 => {
            check(
                outcome(&mut children[0], 92, &ids[6])?["terminal"]["rows"][0][0] == "billing-only",
            )?;
            let result = run.root.join(format!("result-{}", std::process::id()));
            let csv = std::fs::read_to_string(result.with_extension("csv")).map_err(|_| ())?;
            let json: Value = serde_json::from_slice(
                &std::fs::read(result.with_extension("json")).map_err(|_| ())?,
            )
            .map_err(|_| ())?;
            check(
                csv == "\u{feff}marker\r\nbilling-only\r\n"
                    && json["rows"] == json!([["billing-only"]]),
            )?;
            println!("verified reconnected session and both sealed history exports");
        }
        _ => return Err(()),
    }
    serde_json::to_string(&*ids).map_err(|_| ())
}
