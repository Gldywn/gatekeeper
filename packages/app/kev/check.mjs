// Proves the built helper is relocatable and isolated: installed the way the app's installer
// does into a path with spaces, with the original set aside, it runs with an empty environment,
// refuses arguments, ignores hostile Python files and settings, starts no process and leaves
// with its parent.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { KEV, MODELS, matches, ROOT } from "./inputs.mjs";
import { OUT } from "./variant.mjs";

const modes = process.argv.slice(2).filter((arg) => arg !== "--proof");
// Signed: install from the ZIP and start the helper from a host signed as the app, to prove
// the sandbox, the model group, the private socket and the launch constraint.
const signed = modes[0] === "--signed";
// Probes: the same host and probes with nothing signed, so nothing confines the helper. They must
// then succeed, or a refusal in the signed run would prove nothing. Only the Keychain refuses both.
const probes = modes[0] === "--probes";
const hosted = signed || probes;
// Model: also run the real scorer on the files kev:prepare --models fetched. Only an ad hoc or
// unsigned helper can start here, since a signed one accepts no parent but the app.
const model = modes[0] === "--model";
if (modes.length > Number(hosted || model))
  throw Error("usage: kev:check [--proof] [--signed | --probes | --model]");
const APP = join(OUT, "GatekeeperKev.app");
const AWAY = `${APP}.away`;
if (!existsSync(APP)) throw Error("no helper to check; run kev:build");
const inventory = JSON.parse(readFileSync(join(OUT, "inventory.json"), "utf8"));
const team = inventory.signature?.team;
// A sandboxed run creates the helper's container for the signature it carries, so only the
// release identity may create it.
if (signed && !(team && process.env.GATEKEEPER_SIGNING_IDENTITY))
  throw Error(
    "--signed needs a Developer ID helper from sign.sh and kev:archive, and its identity",
  );

if (probes && team)
  throw Error("--probes needs an ad hoc helper: a signed one starts only from the app");

const root = mkdtempSync(join(tmpdir(), "kev check "));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let source = OUT;
if (signed) {
  const zip = join(OUT, "GatekeeperKev.zip");
  // The installer verifies the archive itself before reading a single entry.
  const pin = inventory.archive;
  if (!Number.isSafeInteger(pin?.size) || !(await matches(zip, pin)))
    throw Error("the ZIP does not match the inventory's archive pin; run kev:archive");
  const listed = execFileSync("/usr/bin/unzip", ["-Z1", zip], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (listed !== inventory.files.map((f) => `${f.path}\n`).join(""))
    throw Error("the ZIP does not list the inventory's files in order");
  source = join(root, "zip");
  execFileSync("/usr/bin/unzip", ["-q", zip, "-d", source]);
}
const target = join(root, "moved helper");
for (const f of inventory.files) {
  const bytes = readFileSync(join(source, f.path));
  if (bytes.length !== f.size || createHash("sha256").update(bytes).digest("hex") !== f.sha256)
    throw Error(`${f.path} does not match the inventory`);
  const dest = join(target, f.path);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, bytes, { flag: "wx", mode: f.path === inventory.executable ? 0o700 : 0o600 });
}
const moved = join(root, "moved helper", "Gatekeeper Kev.app");
renameSync(join(target, inventory.bundle), moved);
const executable = join(moved, "Contents/MacOS/gatekeeper-kev");

// Every file here would leave a marker if Python imported or ran it.
const hostile = join(root, "hostile dir");
const markers = join(root, "markers");
mkdirSync(markers);
const plant = (path) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    `open(${JSON.stringify(join(markers, relative(root, path).replaceAll("/", "_")))}, "w")\n`,
  );
};
for (const name of ["json", "os", "numpy", "torch", "mlx", "kev", "sitecustomize", "usercustomize"])
  plant(join(hostile, `${name}.py`));
plant(join(hostile, "startup.py"));
const userSite = join(hostile, "home/.local/lib/python3.13/site-packages");
plant(join(userSite, "usercustomize.py"));
mkdirSync(userSite, { recursive: true });
writeFileSync(join(userSite, "hostile.pth"), `import usercustomize\n${hostile}\n`);
const home = join(root, "empty home");
mkdirSync(home);

const parent = inventory.identifier.replace(/\.kev$/, "");
const group = signed ? `${team}.${parent}.models` : join(root, "plain group");
const hostFile = join(root, "host file");
const hosts = {};
const compile = (name) => {
  hosts[name] = join(root, `host ${name}`);
  const clang = ["clang", "-arch", "arm64", "-mmacosx-version-min=14.0", "-fobjc-arc"];
  const frameworks = ["-framework", "Foundation", "-framework", "Security"];
  const files = [...frameworks, join(KEV, "host.m"), "-o", hosts[name]];
  execFileSync("/usr/bin/xcrun", [...clang, ...files], {
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmpdir() },
  });
};
if (hosted) writeFileSync(hostFile, "host data\n");
if (probes) {
  mkdirSync(group, { mode: 0o700 });
  compile("app");
}
if (signed) {
  // The installer's own check: the bundle as extracted, its nested code, the app's team.
  const requirement =
    `identifier "${inventory.identifier}" and anchor apple generic` +
    " and certificate 1[field.1.2.840.113635.100.6.2.6]" +
    ` and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${team}"`;
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", `-R=${requirement}`, moved]);
  const entitlements = join(root, "host.entitlements");
  writeFileSync(
    entitlements,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>com.apple.security.application-groups</key><array><string>${group}</string></array>
</dict></plist>
`,
  );
  for (const [name, identifier] of [
    ["app", parent],
    ["other", `${parent}.other`],
  ]) {
    compile(name);
    execFileSync("/usr/bin/codesign", [
      "--force",
      "--sign",
      process.env.GATEKEEPER_SIGNING_IDENTITY,
      "--timestamp=none",
      "--options",
      "runtime",
      "--identifier",
      identifier,
      "--entitlements",
      entitlements,
      hosts[name],
    ]);
    const signature = spawnSync("/usr/bin/codesign", ["-dv", hosts[name]], { encoding: "utf8" });
    if (!signature.stderr.includes(`\nTeamIdentifier=${team}\n`))
      throw Error("the identity's team differs from the helper's");
  }
}

// The scorer needs model files, so the checks below run their own script in its place. Only
// the seal protects this file, which is why the app verifies it before every start.
const entry = join(moved, "Contents/Resources/gatekeeper_kev.py");
const scorer = readFileSync(entry);
copyFileSync(join(KEV, "check.py"), entry);
if (signed) {
  // The copy keeps the sandbox, runtime and launch constraint it was verified with above.
  const kept = "--preserve-metadata=identifier,entitlements,flags,runtime,launch-constraints";
  const identity = process.env.GATEKEEPER_SIGNING_IDENTITY;
  const sign = ["--force", "--sign", identity, "--timestamp=none", kept, moved];
  execFileSync("/usr/bin/codesign", sign);
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", moved]);
}

// The host starts without HOME, through which macOS finds the person's keychain. A prefix marks
// what only the helper gets.
const start = ({ HOME, ...env }) => ({ ...env, KEV_CHILD_HOME: HOME });
// The host prints its own report after the helper's output.
const split = (output) => {
  const lines = output.split("\n").filter(Boolean);
  let outcome = null;
  try {
    outcome = JSON.parse(lines.pop());
  } catch {}
  return { outcome, stdout: lines.length ? `${lines.join("\n")}\n` : "" };
};
const helper = (args, env, cwd = root, host = hosts.app) => {
  const options = { env: hosted ? start(env) : env, cwd, encoding: "utf8", timeout: 300_000 };
  if (!hosted) return spawnSync(executable, args, options);
  const r = spawnSync(host, [executable, group, hostFile, ...args], options);
  const { outcome, stdout } = split(r.stdout);
  return { status: outcome?.exit, signal: outcome?.signal, stdout, stderr: r.stderr, outcome };
};
const results = [];
const expect = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "pass" : "FAIL"} ${name}${ok ? "" : `\n${detail}`}`);
};

renameSync(APP, AWAY);
try {
  const clean = helper([], { PATH: "/usr/bin:/bin", HOME: home });
  const report = clean.status === 0 ? JSON.parse(clean.stdout) : null;
  expect(
    "runs from a moved path with spaces, isolated, with a Metal result",
    report?.ok === true && report.metal.device.includes("gpu"),
    clean.stdout + clean.stderr,
  );
  if (report) console.log(JSON.stringify({ ...report, path: report.path.length }));
  expect("writes nothing in HOME", readdirSync(home).length === 0, readdirSync(home).join("\n"));
  // The limit refuses with EAGAIN. A sandbox can refuse first, with an error of its own.
  expect(
    "cannot start a child process",
    report?.children.length === 2 &&
      report.children.every((v) => v === "EAGAIN" || (signed && v === "EPERM")),
    JSON.stringify(report?.children),
  );

  if (hosted) {
    const s = report?.sandbox ?? {};
    const detail = JSON.stringify({ helper: s, host: clean.outcome });
    const denied = (v) => v === "EPERM" || v === "EACCES";
    let echoed = null;
    try {
      echoed = JSON.parse(clean.outcome.reply).nonce;
    } catch {}
    // Each refusal counts only because the host itself can do the same thing.
    const { loopback, socket, keychain } = clean.outcome ?? {};
    expect(
      "the host reaches the model group, both sockets and its Keychain item",
      loopback === true && socket === true && keychain === 0,
      detail,
    );
    expect("the helper answers on its private socket", echoed === clean.outcome?.nonce, detail);
    expect("the helper reads the model group", s.group === true, detail);
    const attempts = {
      "read the host's files": [s.host_file],
      "write outside its container and the model group": [s.create, s.change],
      "reach the app's Unix sockets": [s.unix],
      "connect, send or listen": [s.connect, s.send, s.listen],
    };
    for (const [what, got] of Object.entries(attempts))
      if (signed) expect(`the helper cannot ${what}`, got.every(denied), detail);
      else
        expect(
          `a free helper can ${what}`,
          got.every((v) => v === "allowed"),
          detail,
        );
    // Either the item is found and its secret refused, with prompts off (-25308 or -25293), or the
    // keychain file is out of reach and nothing is found (-25300). Any other number is a failure.
    const k = s.keychain ?? {};
    const refused = k.item === 0 && [-25308, -25293].includes(k.secret);
    const hidden = denied(k.file) && k.item === -25300 && k.secret === -25300;
    expect(
      "the helper cannot read the app's Keychain item",
      keychain === 0 && k.prompts === false && (refused || hidden),
      detail,
    );
    if (signed) {
      const trim = (p) => p?.replace(/\/+$/, "");
      expect("the helper runs in the app sandbox", s.sandboxed === true, detail);
      expect(
        "the host's files are as they were",
        !existsSync(`${hostFile}.new`) && readFileSync(hostFile, "utf8") === "host data\n",
        detail,
      );
      expect(
        "temporary files go to the container's folder",
        typeof s.temporary === "string" && trim(s.temporary) === trim(s.tmpdir) && s.tmpdir !== "/",
        detail,
      );
      expect("no OpenMP shared memory warning", !clean.stderr.includes("Can't set size"), "");
    }
    if (clean.stderr) console.log(`helper stderr:\n${clean.stderr}`);

    // Ctrl-C, while the helper still imports its libraries, which takes it several seconds.
    const interrupted = spawn(hosts.app, [executable, group, hostFile], {
      env: start({ PATH: "/usr/bin:/bin", HOME: home }),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    let output = "";
    interrupted.stdout.on("data", (chunk) => {
      output += chunk;
    });
    const ended = once(interrupted, "close");
    await wait(1500);
    interrupted.kill("SIGINT");
    await ended;
    const { outcome } = split(output);
    expect(
      "the host removes its item, socket and file, even when interrupted",
      clean.outcome?.clean === true &&
        outcome?.signal === 9 &&
        outcome.keychain === 0 &&
        outcome.clean === true,
      JSON.stringify([clean.outcome, outcome]),
    );
  }

  for (const args of [["-c", "print(1)"], ["--version"], [join(hostile, "os.py")]]) {
    const r = helper(args, { PATH: "/usr/bin:/bin", HOME: home });
    expect(`refuses arguments ${args[0]}`, r.status === 64 && r.stdout === "", r.stderr);
  }

  const attacked = helper(
    [],
    {
      PATH: `${hostile}:/usr/bin:/bin`,
      HOME: join(hostile, "home"),
      PYTHONPATH: hostile,
      PYTHONHOME: hostile,
      PYTHONSTARTUP: join(hostile, "startup.py"),
      PYTHONUSERBASE: join(hostile, "home/.local"),
      PYTHONSAFEPATH: "0",
      PYTHONINSPECT: "1",
      PYTHONEXECUTABLE: join(hostile, "python"),
      // dyld refuses to start a process whose inserted library is missing, unless the
      // hardened runtime makes it ignore the variable. The host hands it to the helper.
      ...(signed && { KEV_CHILD_DYLD_INSERT_LIBRARIES: join(hostile, "missing.dylib") }),
    },
    hostile,
  );
  const hit = readdirSync(markers);
  expect(
    "ignores the working directory, Python settings and user site",
    attacked.status === 0 && JSON.parse(attacked.stdout).ok === true && hit.length === 0,
    `exit ${attacked.status}, markers: ${hit.join(", ")}\n${attacked.stderr}`,
  );

  if (signed) {
    // A launch constraint violation kills the process at exec; a timeout or any other error
    // proves nothing.
    const direct = spawnSync(executable, [], { env: {}, cwd: root, timeout: 60_000 });
    expect(
      "the system refuses to start it from another parent",
      direct.signal === "SIGKILL" && !direct.error && direct.stdout.length === 0,
      `exit ${direct.status}, signal ${direct.signal}, error ${direct.error}`,
    );
    const other = helper([], { PATH: "/usr/bin:/bin", HOME: home }, root, hosts.other);
    expect(
      "the system refuses a parent signed with another identifier",
      other.signal === 9 && other.stdout === "",
      `exit ${other.status}, signal ${other.signal}, spawn ${other.outcome?.spawn}\n${other.stderr}`,
    );
  }

  if (!signed) {
    // The app can crash while native code holds Python for good. `time` stands in for the app: it
    // starts the helper and is killed.
    const stuck =
      "import ctypes, os\nprint(os.getpid(), flush=True)\nctypes.PyDLL(None).sleep(600)\n";
    writeFileSync(entry, stuck);
    const app = spawn("/usr/bin/time", [executable], {
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pid = Number(await Promise.race([once(app.stdout, "data"), once(app, "close")]));
    const alive = () => {
      try {
        return pid > 1 && process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const started = alive();
    app.kill("SIGKILL");
    for (let i = 0; i < 50 && alive(); i++) await wait(100);
    expect("leaves with its parent, even stuck in native code", started && !alive(), `pid ${pid}`);
    if (alive()) process.kill(pid, "SIGKILL");
  }

  if (model) {
    writeFileSync(entry, scorer);
    const run = spawnSync(
      process.execPath,
      ["--import", "tsx", "evals/kev-run.ts", executable, MODELS],
      { cwd: join(ROOT, "packages/service"), stdio: "inherit", timeout: 600_000 },
    );
    expect("scores the five questions within the limit, from local files", run.status === 0, "");
  }
} finally {
  renameSync(AWAY, APP);
}
console.log(`checked ${moved}, removed on exit`);
if (results.some((r) => !r.ok)) process.exit(1);
