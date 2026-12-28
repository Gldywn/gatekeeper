// Times the host and its service without a window, on a fresh folder and with no database.
// The window's own requests are repeated here at the pace it sends them.
use super::*;

const LIMIT: Duration = Duration::from_secs(20);

struct Agent {
    relay: std::process::Child,
    input: std::process::ChildStdin,
    output: BufReader<std::process::ChildStdout>,
    id: u64,
    database_ref: Value,
}

impl Agent {
    // The supervisor thread answers the relay, as in the app.
    fn connect(program: &Path, root: &Path, reference: &str) -> Self {
        let mut relay = Command::new(program)
            .env_clear()
            .current_dir(root)
            .args(["--access", reference])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut agent = Self {
            input: relay.stdin.take().unwrap(),
            output: BufReader::new(relay.stdout.take().unwrap()),
            relay,
            id: 0,
            database_ref: Value::Null,
        };
        agent.call(
            "initialize",
            json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"example","version":"1"}}),
        );
        agent.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
        // The service takes no SQL from a session without a label.
        agent.call(
            "tools/call",
            json!({"name":"set_session_label","arguments":{"label":"Local test"}}),
        );
        agent
    }

    fn send(&mut self, frame: Value) {
        writeln!(self.input, "{frame}").unwrap();
    }

    fn call(&mut self, method: &str, params: Value) {
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}));
        self.answer(method);
    }

    fn answer(&mut self, method: &str) -> Value {
        // One reply for each call, so nothing is left in the buffer between two of them.
        let mut wait = libc::pollfd {
            fd: self.output.get_ref().as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut wait, 1, LIMIT.as_millis() as i32) };
        assert!(ready > 0, "the relay did not answer {method}");
        let mut frame = String::new();
        self.output.read_line(&mut frame).unwrap();
        let reply: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(reply["id"], self.id);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_ne!(reply["result"]["isError"], true, "{reply}");
        reply
    }

    fn prepare(&mut self, host: &mut Host) {
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":"tools/call","params":{"name":"get_connection_info","arguments":{"target":"Billing (read-only)"}}}));
        prepare_database(host);
        let reply = self.answer("get_connection_info");
        let info: Value =
            serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        self.database_ref = info["databaseRef"].clone();
    }

    fn submit(&mut self, sql: &str) {
        self.call(
            "tools/call",
            json!({"name":"submit_query","arguments":{"target":"Billing (read-only)","database_ref":self.database_ref,"sql":sql}}),
        );
    }
}

// Also runs when an assertion fails. The host stops its service the same way, in its own drop.
impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.relay.kill();
        let _ = self.relay.wait();
    }
}

fn ms(at: Instant) -> f64 {
    at.elapsed().as_secs_f64() * 1000.
}

fn report(name: &str, mut values: Vec<f64>) {
    values.sort_by(f64::total_cmp);
    let at = |q: usize| values[(values.len() - 1) * q / 100];
    println!(
        "{name}: median {:.1} ms, p10 {:.1}, p90 {:.1}, max {:.1}, n={}",
        at(50),
        at(10),
        at(90),
        at(100),
        values.len()
    );
}

// Processor time in milliseconds and wake-ups since the process started.
fn usage(pid: i32) -> (f64, u64) {
    let mut info: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
    let done = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V4, (&raw mut info).cast()) };
    assert_eq!(done, 0);
    // The kernel counts in ticks of 125/3 ns on Apple silicon.
    let ticks = info.ri_user_time + info.ri_system_time;
    (
        ticks as f64 * 125. / 3. / 1e6,
        // Wake-ups of the whole chip are already among these.
        info.ri_interrupt_wkups,
    )
}

fn wait_for(host: &Arc<Mutex<Host>>, cards: usize) {
    let end = Instant::now() + LIMIT;
    while host.lock().unwrap().reviews.snapshot().len() < cards {
        assert!(Instant::now() < end, "card {cards} never came");
        std::thread::sleep(Duration::from_millis(3));
    }
}

// Stands for the window: it reads when the host tells it to, and on its own clock.
struct Window {
    told: std::sync::mpsc::Receiver<()>,
    opened: Instant,
    profile: Uuid,
}

impl Window {
    // As in packages/app/src/readiness.ts.
    const EVERY: Duration = Duration::from_secs(2);

    fn open(host: &Arc<Mutex<Host>>, profile: Uuid) -> Self {
        let (tell, told) = std::sync::mpsc::channel();
        Host::supervise(
            host,
            |_, _, _| (),
            move |_| {
                let _ = tell.send(());
            },
        );
        Self {
            told,
            opened: Instant::now(),
            profile,
        }
    }

    // Waits for the next reason to read, reads, and gives both times and the number of requests.
    fn read(&self, host: &Arc<Mutex<Host>>) -> ([f64; 2], usize) {
        // Its clock runs on whatever it was told, so a wait starts anywhere in a period.
        let past = self.opened.elapsed().as_nanos() % Self::EVERY.as_nanos();
        let left = Self::EVERY - Duration::from_nanos(past as u64);
        let _ = self.told.recv_timeout(left);
        while self.told.try_recv().is_ok() {}
        let at = Instant::now();
        let state = json!({"action":"accesses"});
        let state = host
            .lock()
            .unwrap()
            .access_command(&state)
            .unwrap()
            .unwrap();
        let accesses = ms(at);
        let at = Instant::now();
        host.lock()
            .unwrap()
            .review_command(&json!({"action":"history","id":self.profile}))
            .unwrap();
        let cards = state["reviews"].as_array().unwrap().len();
        ([accesses, ms(at)], cards)
    }
}

fn rest(name: &str, host: &Arc<Mutex<Host>>, seconds: u64, window: Option<&Window>) {
    let service = host.lock().unwrap().service.as_ref().unwrap().pid();
    let own = std::process::id() as i32;
    let before = [usage(own), usage(service)];
    let at = Instant::now();
    let (mut accesses, mut history) = (vec![], vec![]);
    while at.elapsed() < Duration::from_secs(seconds) {
        if let Some(window) = window {
            let ([a, h], _) = window.read(host);
            accesses.push(a);
            history.push(h);
        } else {
            std::thread::sleep(Duration::from_millis(750));
        }
    }
    let elapsed = at.elapsed().as_secs_f64();
    for (who, was, pid) in [("host", before[0], own), ("service", before[1], service)] {
        let now = usage(pid);
        println!(
            "{name}, {who}: {:.2} % of a core, {:.0} wake-ups a second, over {elapsed:.1} s",
            (now.0 - was.0) / 10. / elapsed,
            (now.1 - was.1) as f64 / elapsed
        );
    }
    if window.is_some() {
        report(&format!("{name}, accesses"), accesses);
        report(&format!("{name}, history"), history);
    }
}

// Nothing answers on this connection's port. Marked before each part, it stays ready and its
// health check, due 15 s later, never runs.
fn keep_ready(host: &Arc<Mutex<Host>>, profile: Uuid) {
    let mut host = host.lock().unwrap();
    let edit = host.profiles.edit_id(profile).unwrap();
    let revision = host.profiles.revision(profile).unwrap();
    host.access.mark_ready((profile, edit));
    host.access.healthy(profile, revision);
}

fn reject_all(host: &mut Host) {
    for (reference, _, _) in host.reviews.waiting() {
        host.review_command(&json!({"action":"review","reference":reference,"decision":"reject"}))
            .unwrap();
    }
}

// The supervisor holds the host for the length of one turn.
fn end(mut host: Arc<Mutex<Host>>, root: PathBuf) {
    let end = Instant::now() + LIMIT;
    let host = loop {
        match Arc::try_unwrap(host) {
            Ok(host) => break host.into_inner().unwrap(),
            Err(shared) => host = shared,
        }
        assert!(Instant::now() < end, "the supervisor kept the host");
        std::thread::sleep(Duration::from_millis(1));
    };
    shutdown(host);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "measures, run by name"]
fn host_and_service() {
    // The suite's own line also asks for ignored tests. Only a run by name measures.
    if !std::env::args().any(|arg| arg == "service::tests::measure") {
        return;
    }
    let root = private_root();
    let mut starts = vec![];
    for _ in 0..6 {
        let at = Instant::now();
        let mut host = start(&root);
        starts.push(ms(at));
        assert_eq!(host.status()["state"], "running");
        shutdown(host);
    }
    println!("first start, new store: {:.1} ms", starts.remove(0));
    report("next starts", starts);
    fs::remove_dir_all(root).unwrap();

    let (root, mut host, profile) = with_statements(&["SELECT 1"]);
    let registry = host.profiles.registry();
    let reference = registry.registrations.keys().next().unwrap().clone();
    let relay = host.relay.clone();
    // The first request is out of the way, so every count below starts at zero.
    reject_all(&mut host);
    let host = Arc::new(Mutex::new(host));
    rest("nobody supervises", &host, 3, None);
    let window = Window::open(&host, profile);
    keep_ready(&host, profile);
    rest("at rest, window hidden", &host, 9, None);
    keep_ready(&host, profile);
    rest("at rest, window open", &host, 9, Some(&window));

    let mut agent = Agent::connect(&relay, &root, &reference);
    agent.prepare(&mut host.lock().unwrap());
    let (mut seen, mut read) = (vec![], vec![]);
    for i in 0..12 {
        // Never in step with the supervisor.
        std::thread::sleep(Duration::from_millis(137 + 61 * i));
        keep_ready(&host, profile);
        let at = Instant::now();
        agent.submit("SELECT 1");
        wait_for(&host, 1);
        seen.push(ms(at));
        while window.read(&host).1 == 0 {}
        read.push(ms(at));
        reject_all(&mut host.lock().unwrap());
    }
    report("from the agent's request to the host's card", seen);
    report("from the agent's request to the window's read", read);

    let at = Instant::now();
    keep_ready(&host, profile);
    for i in 0..10 {
        agent.submit(&format!("SELECT {i}"));
    }
    println!("ten requests sent in {:.0} ms", ms(at));
    for wanted in 1..=10 {
        wait_for(&host, wanted);
        println!("  card {wanted} after {:.0} ms", ms(at));
    }
    keep_ready(&host, profile);
    rest("ten requests waiting, window open", &host, 6, Some(&window));
    drop(agent);
    end(host, root);
    println!("measures complete");
}
