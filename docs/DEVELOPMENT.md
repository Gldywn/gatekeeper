# Development

## Build from source

Prerequisites: Node >= 22 and pnpm. The Mac build has its own prerequisites below.

```bash
pnpm install
pnpm build
```

The service suite (`pnpm --filter @gatekeeper/service test`) exercises the
[shared service and relay](ARCHITECTURE.md#shared-service-and-relay) in
`packages/service/src/transports.test.ts`. Tests that compile `relay.swift`
run on macOS with the Xcode command line tools.

`packages/service/src/lifecycle.test.ts` runs random sequences of agent, host and clock commands
on the real service and its SQLite file. After every step it checks that no request is sent
twice, none is lost, and a change runs only with a matching approval. CI takes its seed from the
commit, so each commit tries new sequences and a rerun replays the same ones. Local runs start
from seed 1. A failure prints the property, the seed and a shrunk sequence as one JSON line.
Save that line to a file to replay it:

```bash
GATEKEEPER_TEST_REPLAY=<file> pnpm --filter @gatekeeper/service test src/lifecycle.test.ts
GATEKEEPER_TEST_SEED=<seed> GATEKEEPER_TEST_RUNS=1 pnpm --filter @gatekeeper/service test src/lifecycle.test.ts
```

`GATEKEEPER_TEST_RUNS` sets how many sequences run, for a longer local run. The file needs no
database and no Unix socket.

## Mac app

If you change the app, run the [macOS checks](../.github/workflows/ci-macos.yml) locally on a Mac.
If you change what its window shows, also run the [window captures](#window-captures).

The workspace build produces only the app’s web assets.
Use Apple Silicon, macOS 13.5 or later, the Xcode command line tools, Python 3
and Rust 1.92 or newer. Keep Node 24 on `PATH` for pnpm and workspace tests.
The service needs a separate official Node 26 distribution with headers.
Install the exact version in `packages/app/src-tauri/service-node-version` with
`mise`, or set `GATEKEEPER_BUILD_NODE` to that distribution's absolute `bin/node` path.
Review changes to the lockfile before building (see the [supply-chain policy](../SECURITY.md#supply-chain-policy)).

Use checkout and home paths without whitespace for Make and Cargo.
Run `pnpm run bundle` from `packages/app` for an ad hoc build, signed as
[App signing](RELEASING.md#app-signing) describes. Run
`node src-tauri/check-bundle.mjs --ad-hoc` there to verify the signatures, check for
build paths and start the packaged service on disposable state. The native build exports the
service Node distribution's [pinned TLS roots](RELEASING.md#postgresql-tls-roots),
compiles libpq, OpenSSL and the Swift relay, and builds
`better_sqlite3.node` against the service headers in a separate directory.
The app needs neither Node nor the workspace at runtime.

The service refuses an `app.sqlite` from another app version: a newer build, or a development
build from before the queue had a schema version. The app then runs without its service.
Started from a terminal (`Gatekeeper.app/Contents/MacOS/gatekeeper-app`), it prints the reason.
Move `app.sqlite` and its `-wal` and `-shm` files out of the app's data folder to start with an
empty queue. Agents must register again.

From `packages/app/src-tauri`, run `cargo clippy --locked --offline --all-targets -- -D warnings`
and `cargo test --locked --offline`.
Run `cargo test --locked --offline --lib service::tests:: -- --ignored`
from `src-tauri` to exercise the service and built relay on private Unix sockets.
After a release build and `cargo build --locked --offline --example conformance`, run
`GATEKEEPER_TEST_NATIVE=1 pnpm --filter @gatekeeper/executor test src/native.test.ts`
from the workspace root to check the native connection probe against a temporary
loopback peer with generated certificates. It needs OpenSSL 3.4 or later on the path.

### Fixture preview

The homepage runs `story=invoices`, so changes to its fixtures affect the public demo.

`pnpm --filter @gatekeeper/app preview:fixtures` serves the app window at
`http://127.0.0.1:5199/preview/index.html` in any browser, over a fixture host
(`packages/app/preview/`) that answers the window's `shell` calls from synthetic data. It
starts no service, opens no socket and reads no Keychain item, so an agent can screenshot and
drive a screen without building the app. URL parameters set the scenario: `profiles` (0 to 3,
0 opens the first connection screen), `queue` and `agents` for the selected connection,
`sessions` per agent, `labels=same` for duplicate names or `labels=none` for missing names,
`history` for its decided reads, `running=1` for a read already running, `delay` for how long an
approved read runs, `arrive` for how long before the waiting requests come, all together,
`auto=1` for Auto mode, `service` for the service state (`stopped`,
`permission`, `busy`...) and `open` for a menu command sent once the window is up (`settings`,
`agents`, `connect`, `about`). `kev` sets the state of the local model (`download`, `progress`,
`verifying`, `checking`, `ready`, `failed`, `memory`, and with cutoffs `installed` and `stalled`).
`marks=1` adds a column to adjust and a recommendation, and `wait` sets the milliseconds a
database login, a key test or a removal takes.
`preview/frame.html?w=440&h=760` renders it at a fixed size.
Append `#f` to magnify the frame for alignment checks. Use `view=audit` for the
Audit Trail and `view=export&history=93&audit=full` for a month of decisions.
Set `audit` to `empty`, `unavailable`, `cancel` or `error` for an empty week,
a failed read, a cancelled save panel or a failed save. With `audit=writing`,
the save waits until you press Cancel, Close or Escape.
Use `profiles=0&view=test&trust=offer` for a server whose signer is unknown. Other `trust` values are
`blank`, `long`, `self`, `missing`, `unproven`, `change` and `file`. `trusted` starts with a signer already saved.
`health=failed&cause=untrusted` shows a refused opening, and `output` adds what its commands wrote.
Use `profiles=0&view=url&url=verify-full&ignored=sslmode` for a pasted URL, the mode it asks for and the options left out.
Without `url`, the form uses `verify-full`. Use `view=test&add&trust=unproven` to test a new connection alongside saved ones.
Use `profiles=0&imports=standard` for the Beekeeper Studio offer at first launch.
Use `profiles=1&view=import&imports=mixed` for an existing connection, a missing
field and certificate choices. Other `imports` values are `one`, `incomplete`,
`many`, `limited`, `partial`, `blank`, `empty`, `unreadable` and `unknown`.
The preview keeps saved connections until reload.
Port 5199 is held strictly, so a second worktree adds `--port <free port>`. An action the
fixtures do not answer logs `[preview]` and its name in the console. The preview cannot show
what the native host draws: the window frame, the connection editor's native fields, menus
and alerts. The console also shows `libpg-query` failing its default WebAssembly load before
the window hands it the bundled bytes.

### Window captures

`pnpm --filter @gatekeeper/app capture` proves how the window looks. It builds the fixture
preview, draws each screen of `packages/app/captures/screens.json` in WebKit under the policy of
`tauri.conf.json`, and saves the images and their findings in `.scratch/captures/`. It needs
macOS and its command line tools. The window it draws in stays invisible. It reads only the build
and the list, and uses no network.

Name screens or widths to draw only those: `pnpm --filter @gatekeeper/app capture audit 440`.
Without arguments it reads the same words from `.scratch/capture.txt`, if that file exists.

A screen is a line of the list: its fixture parameters, then its steps (`click`, `hover` or `see`,
and a selector). A click is followed by a `see` of what it opens, or the screen fails.

The command fails on what `packages/app/captures/rules.ts` can judge: a style the policy blocks,
empty space in a sheet, content cut by its box, a cut mark, an icon off the centre of its frame.
Add a rule there and every screen is checked against it. `known.json` lists the faults left to
fix, each with its reason and the size it may have, in pixels. A full run also fails when an
entry matches nothing any more. Look at the images too: the rules do not judge the design.

Run `pnpm --filter @gatekeeper/app measure start queue trail` on a quiet Mac before and after
changing launch or list rendering. WebKit times the first frame and navigation. The list
checks fail if selecting a row replaces any row in either tab, even with 1,000 entries.
The measurements are in `.scratch/measure/timings.json`.

### Native read proof

Run `pnpm run native-pass` without arguments from the workspace root on macOS.
Have the dependencies, Cargo cache and `postgres:16-alpine` image available locally
and Docker running. The command builds the ad hoc debug app offline, checks reads
and changes at width 1000 against disposable PostgreSQL on loopback and checks
shutdown. It removes protection in the editor, creates a test table through
Destructive and checks a single UPDATE receipt through the relay. The next
UPDATE still waits. DELETE needs Destructive and Disconnect restores Read.
The app opens a window and takes keyboard focus for about a minute.
Keep the window active and the pointer outside the sidebar.

The proof captures Settings, connection settings, a confirmation over that sheet,
Feedback drafts and enlarged results. With the proof bundle's loopback model
reporting no concerns, it checks that the Rust executor returns `SELECT pg_sleep(0)`
for review and the card names the function.

Compare opening and closing connection settings, the confirmation and enlarged
results with switching to Queue on the dashboard alone. Each line gives the time
from the click to the first settled frame and the number of WebKit frame callbacks
in the next second. This estimates page responsiveness. It cannot measure GPU
presentation. Timing fails only outside 1 to 3000 ms or 8 to 360 callbacks.
The app watchdog allows 90 seconds.

Give the command more than its 10-minute budget so it can clean up on timeout.
It stops the container on exit. If the runner dies, an independent timer stops
PostgreSQL after 15 minutes. Snapshots stay under `.scratch/state/<uuid>/`.

Outside the checkout, the app uses `/private/tmp/gk-<installation-id>` for Unix
sockets and `/private/tmp/gkc-<id>` for each Before connecting command.
A forced exit can leave these directories behind. macOS may keep preferences,
saved window state and WebKit caches for `dev.trygatekeeper.proof`.
Cargo may update cache bookkeeping under `~/.cargo`.

### Manual proofs

For a local snapshot test, run `pnpm run bundle --debug --config src-tauri/proof.json`
from `packages/app`. This builds a separate web bundle, service and test-only identity. Set
`GATEKEEPER_TEST_ROOT` to an existing private directory with an absolute,
canonical path and a fresh UUID as the directory name. Set `GATEKEEPER_TEST_WIDTH`
to `440` or `1000` for a 760 pt tall window, or `1900` for a 1900 × 960 window.
Use `default` for the native launch size or `short` to simulate a 700 pt work area.
Run the executable inside the debug app with `-ApplePersistenceIgnoreState YES`
to skip window restoration from earlier proofs. It reports the available work area and actual window bounds.
It verifies IPC, script blocking, the PostgreSQL parser, a result grid and
the sidebar overlay. It saves WKWebView snapshots in the test directory
and exits. The profile forms use private test storage and simulated connection
outcomes by default. They never access Keychain. Synthetic clients exercise
the bundled relay and local service. Only the debug proof build captures and
answers its own AppKit alerts. At 1200 × 800 the test
also holds startup open, samples the loading animation every 50 ms for a
full cycle and captures the indicator over the panel. Reduced motion gives
one still per indicator. Keep the pointer outside the sidebar and the window
active during the focus check. A failed rail check prints its name before
the app exits. The capture feature refuses release builds.

For the read proof, run a disposable loopback PostgreSQL instance with a
synthetic `gatekeeper_test` login and database. Set `GATEKEEPER_TEST_PG_PORT`
only for the proof process. It saves a test profile in isolated storage,
approves a read and checks the relay result. The single-profile flow also
creates and updates a synthetic table. Always use a fresh disposable database.

To check the [read guarantees](APP-READS.md), build the `conformance` example
first. Run `pnpm --filter @gatekeeper/executor test src/native-read.test.ts`
with `GATEKEEPER_DISPOSABLE_PG_PORT` set to the port of a disposable PostgreSQL
16 instance. The tests create a schema with synthetic data and routines.
`src/native-write.test.ts` checks the native change path the same way, as a login
role it creates and drops. Its observer session confirms each commit or rollback.
Set `max_prepared_transactions` above zero at server startup to exercise the
guard on a server that supports prepared transactions. Destroy the instance
after testing.

Add `GATEKEEPER_TEST_LIFE=1` to the proof environment to exercise restart
deferral, queue contention and disable. Tests and proof builds simulate
login item status. The regular app registers itself with macOS at startup
when the service is enabled. Use a disposable account for that check.

Use `GATEKEEPER_TEST_DESKTOP=1` instead for close, notification click,
second launch, About and quit. Proof builds route simulated menu and banner
actions to the same window and never register a menu bar item or request
notification permission. Verify those system surfaces on a test account.

For the full local acceptance run, start a fresh disposable PostgreSQL
instance with the same login and database. Build the native `conformance`
example first to test the catalog lookup. Set `GATEKEEPER_FRESH_PG_PORT`
only for `pnpm --filter @gatekeeper/executor test src/app-databases.test.ts`.
This creates a second database and seeds distinct tables and markers.
Launch the proof bundle with `GATEKEEPER_TEST_PG_PORT`, a new test root,
width 1000 and `GATEKEEPER_TEST_ACCEPT=fresh`. After exit, repeat with the
same root, width 440 and `GATEKEEPER_TEST_ACCEPT=reuse`. The app checks
session isolation, manual approvals, destination changes, loss of the
service after dispatch, lease expiry and recovery of sealed exports.
The host pauses lease renewals for 32 seconds to simulate sleep. No system
power settings change. Destroy both disposable databases after the run.

For the Auto mode proof use the same seeded databases with a fresh test root,
`GATEKEEPER_TEST_ACCEPT=fresh` and `GATEKEEPER_TEST_MODEL=1`. The proof bundle
redirects the model adapter to a loopback fake. It tests a synthetic credential,
opts in through the connection settings, checks the result over the relay and
verifies that a second request waits for review. Resetting thresholds must
disarm Auto mode. Use width 1000 for this pass.

The Mac app tests install Kev from a tiny fixture: two small files and an ad hoc signed
stand-in for the helper that answers with fixed scores. For the real helper and weights, see
[Kev helper](#kev-helper).

### The lock of Ask

The service suite judges a stand-in agent that misbehaves in each way we know. Only a real agent
proves the lock. Run this by hand before a change to an adapter in `packages/service/src/ask/`,
and before each release:

```bash
pnpm --filter @gatekeeper/service exec node --import tsx evals/ask-lock.mjs codex
pnpm --filter @gatekeeper/service exec node --import tsx evals/ask-lock.mjs claude
```

It runs the app's own adapter, rules and tool definitions on invented data, with your sign-in. It
takes about a minute, saves no conversation, changes no setting and ends with `PASSED` or `FAILED`.

For Claude, run it a second time with `ASK_LOCK_LAUNCHER=1`: Claude then starts through a launcher that
adds hooks, and none may run. The script also looks for a folder of the conversation among the saved
ones, by name. Set `ASK_LOCK_SERVICE` to the `gatekeeper-service` of a built app to run the adapter sealed
there instead of the sources. When you change the version of the adapter, read what changed in it,
run both, and update its lines in `packages/ui/THIRD-PARTY-NOTICES.txt` and in
[Security](../SECURITY.md#desktop-app). In a test or by hand, give a stand-in of Claude an empty `HOME`:
the adapter reads the settings there, and the stand-in refuses to run with yours.

### Decision model calibration

Run `pnpm --filter @gatekeeper/service exec node --import tsx evals/app-jev.ts`
from the root with `--development` to count the 120 synthetic sql-v6 development
cases offline. Without a switch the command uses the historical corpus.
A live run requires the operator's authorization. Append `--live` with
a temporary `JEV_API_KEY` in the environment.
This sends the questions and parameterized SQL to TypeSafe twice per eligible
case. Identifiers remain visible. No database or running app is needed.
The benchmark accepts no external corpus or endpoint.

The report under `.scratch/engine/` contains case IDs, labels, column flags,
timings and scores. It stops on the first unavailable result. Each candidate
threshold uses both development passes. Use the midpoint between the highest
harmless score and the lowest positive score if the groups separate. Otherwise,
subtract five percentage points from the lowest positive score and floor at
zero. Use the same command with
`--development --analyze calibration-<id>.json` to compare a saved development report offline.
Validation counts unnecessary alerts on ordinary reads and missed mandatory
reviews separately. A different concern can
still hold a read, so a miss for one question can coexist with a correct hold.
Use `--holdout` to check the five fixed defaults on 100 independent cases,
including 16 harmless JSON queries and six generating calls with masked bounds or counts. No holdout
score contributes to a threshold. Append `--live` only for an operator run.
All cases must complete twice, with no missed review. A change in decision
fails qualification unless the read is harmless. The action question must
flag every labelled action risk. The separate PostgreSQL routine check is
tested on a disposable database, never inferred from model scores.
Review false alerts per question before adopting defaults.
A clean run cannot establish that future reads will always be classified correctly.

Use `evals/app-models.ts` instead for Gemini Decision. It shares 120
development inputs with the local model, one with a shorter list to fit the
smaller context. Each model has its own 100-case holdout. The first Gemini
evaluation used the Jev rule and flagged every harmless read.
The new Gemini Decision holdout uses different domains and queries.
Reports under `.scratch/decisions/` are created exclusively to prevent
accidental repeats. Never tune from a holdout.

For Gemini Decision, find the highest harmless development score for each
question across both passes. Subtract these five maxima from the scores
of each mandatory example. Keep the largest difference per pass, except
for an action risk where only the action question counts. The smallest
of these differences must be positive. Add half of it to each harmless
maximum and round to six decimals. A different question may hold a
mandatory read even if the primary label does not trigger a finding.
On the fresh set, 28 of 60 mandatory cases raised more than one finding.
The labels specify one required concern per case, so this measurement
cannot establish the accuracy of the additional findings.

* With no arguments the command checks the Gemini inputs offline. For an
  authorized measurement, set `GEMINI_API_KEY_FILE` to the path of a
  private file with mode 0600. Use `--development --live` for two passes.
  Freeze all five cutoffs before `--holdout --live`. Each evaluation sends
  one request with five questions to Google. A missing model echo is null.

### Kev helper

Kev-4B is available only in test and proof builds. It needs macOS 14 and 24 GB of memory.

Use Kev-4B first checks that the model starts. Listing the models or opening its page loads
nothing. The model leaves memory after five idle minutes. It loads again as soon as an agent that
Auto mode covers connects or calls a tool, and when a read arrives. A read waits for the load
up to 60 seconds, and its review starts when the model is ready. The person can approve or
reject it during the wait. If the load fails or takes longer, the read stays with the person.

The Kev scorer runs in a separate helper app with its own Python. Its inputs are pinned in
`packages/app/kev/helper.json`: a standalone CPython build, uv, Kev's scoring sources and
lockfile, the exact wheels and the licence texts some wheels omit. Each has a URL, size and
SHA-256 digest. The full archive of the same CPython build supplies the licence texts that its
metadata lists for each module. The build fails when a shipped module links a non-system
library and lists no licence text. Review link and notice changes when updating that pin.
`packages/app/kev/models.json` pins the model files the app downloads. The helper never
contains model weights.

```bash
pnpm --filter @gatekeeper/app run kev:prepare   # fetch and verify the inputs (network)
pnpm --filter @gatekeeper/app run kev:build     # assemble the helper offline
pnpm --filter @gatekeeper/app run kev:check     # run it from a moved copy (Apple Silicon)
bash packages/app/scripts/sign.sh .scratch/kev-build/out/GatekeeperKev.app
pnpm --filter @gatekeeper/app run kev:archive   # signed inventory and ZIP
pnpm --filter @gatekeeper/app run kev:check --signed   # the sandbox boundary (Developer ID)
pnpm --filter @gatekeeper/app run kev:check --probes   # the same probes, unsigned (control)
```

The build and its tests read zstd archives with `node:zlib`, which needs Node 22.15 or later.

`kev:prepare` contacts only `github.com`, `release-assets.githubusercontent.com`,
`api.github.com`, `files.pythonhosted.org` and `static.crates.io`, and keeps each file in
`.scratch/kev-build/inputs` only if it matches its pin. `kev:build` refuses an unlisted or
changed input and never resolves dependencies or builds from source. It writes
`.scratch/kev-build/out/GatekeeperKev.app`, unsigned, and `inventory.json`, the ordered list of
its regular files with sizes and digests. Two builds from the same inputs, Xcode and macOS
print the same inventory digest, and `inventory.json` records that toolchain. `kev:check`
installs those files the way the app's installer does, runs the copy with an empty
environment, checks a Metal operation, expects it to fail to start a process and to leave with a
parent that is killed while Python is stuck, and runs it again next to hostile
Python files and settings. To change the wheels, take Kev's `uv.lock` at the new revision, run
`node packages/app/kev/lock.mjs <uv.lock>` and review the output before replacing `wheels`.
The build refuses wheels that differ from what the pinned lock gives as of
`kev.wheelsDerivedAt`. It also refuses a bundle whose Mach-O files differ from
`helper.json`'s `code` list, the list `sign.sh` signs: review new native code there.

`sign.sh` signs the helper as [RELEASING.md](RELEASING.md#kev-helper) describes. `kev:archive`
then rewrites `inventory.json` for the signed bundle, with its team, code directory hash and
the ZIP's size and digest, and writes `GatekeeperKev.zip` in inventory order without directory
entries. `pin.json` holds the four values the app checks. `kev:check --signed` installs from that ZIP,
verifies the extracted bundle against its identifier and team, and starts it from a test host
(`kev/host.m`) that it compiles and signs as the app with the model group. The host passes one
end of a socket pair on descriptor 3, the way the app will. The check expects the helper to
answer over it, run sandboxed, read a file the host put in the model group, fail to read or
write a host file, start a process, connect, send or listen, and keep temporary files in its
container. The host also makes a Unix socket and a Keychain item named
`dev.trygatekeeper.kev-check`, which the helper must fail to reach. The host looks the item up
first, the same way, and no prompt may appear on either side. A lookup that finds nothing fails
the check. The host removes all it made, also after Ctrl-C or a timeout. The check also
expects macOS to refuse the helper from Node and from a host signed with another identifier. It needs
`GATEKEEPER_SIGNING_IDENTITY` and a Developer ID helper, so it runs on the owner's Mac. It
leaves the helper's container in `~/Library/Containers` and the group container in
`~/Library/Group Containers`, both tied to the release signature.

`kev:check --probes` runs the same host and probes with an ad hoc helper, which nothing confines.
Each probe must then succeed, except the Keychain one. It needs no identity. Run it after a change
to `host.m`, `check.py` or `check.mjs`, before the signed check.

These checks replace the scorer, `kev/helper.py`, with `kev/check.py` in their own copy, because
the scorer needs the weights. To run the real one, in the app or outside it:

```bash
pnpm --filter @gatekeeper/app run kev:prepare --models   # 9.5 GB from the Hub
pnpm --filter @gatekeeper/app run kev:build --proof
bash packages/app/scripts/sign.sh .scratch/kev-build/out-proof/GatekeeperKev.app
pnpm --filter @gatekeeper/app run kev:archive --proof
pnpm --filter @gatekeeper/app run kev:check --proof --model   # the scorer alone (GPU)
pnpm --filter @gatekeeper/app run kev:proof                   # the proof app (GPU, window)
```

`kev:check --model` needs an ad hoc helper and leaves Metal's shader cache, about 11 MB, in the
per-user cache folder. `kev:proof` builds the proof app and installs Kev from the files above into
a new folder under `.scratch/state`. It scores through the app's own channel, removes Kev, installs it
again and restarts with nothing left to install from. Keep its window focused. With
`GATEKEEPER_SIGNING_IDENTITY`, for the helper and for this command, it proves the sandboxed pair
and keeps the models in the proof app's group container. `--hub` leaves the small model files out,
so the app downloads them itself. The proof app's cutoffs are all zero, which flags every read.

The helper ships every notice in `Contents/Resources/licenses`, indexed by `index.json`, and the
build fails when one is missing:

- CPython's own notices for the software it incorporates, mimalloc included, come from
  `Doc/license.rst` at the release commit. HACL*, which the hash modules link and that list
  omits, gets the MIT notice from its sources at the same commit. Both files are pinned under
  `python.sources`.
- The wheels built from Rust (`tokenizers`, `hf_xet`, `pydantic_core`, `safetensors`) link
  crates statically. Each ships a CycloneDX SBOM that lists crates with their crates.io
  digests, for every target and build step, so more crates than the wheel links: the helper
  carries notices for all of them. `kev:prepare` fetches each crate archive from
  `static.crates.io` and keeps it only if it matches that digest. The build copies the licence
  and notice files each archive carries. For a crate whose archive carries none,
  `crateLicenses` in `helper.json` pins the files from the repository and commit that the
  archive's own `Cargo.toml` and `.cargo_vcs_info.json` record, and the build checks both.
  It fails on a crate left without a licence file, and refuses a pin for a crate that ships
  its own. When upstream only names its licence, the pin lists those licences under `texts`
  and records the gap under `gap`: the build then ships each named licence's text unaltered
  from SPDX's licence list, pinned under `spdx`, refuses a licence the crate's own expression
  does not name, and copies the gap note into the index. No notice is generated from crate
  metadata.

## Commands

```
pnpm build       # build the workspace
pnpm test        # run the workspace test suites
pnpm lint        # biome check
pnpm format      # biome format --write
pnpm ci          # typecheck + build + test
pnpm native-pass # build the proof app and run the native read proof (macOS)
pnpm db:up       # start the PostgreSQL test container
pnpm db:down     # stop it (add -- -v to wipe the data)
```

## Test database

`pnpm db:up` starts the PostgreSQL container in `test-db/compose.yaml` (synthetic data, never a
real target) and waits for it to pass its healthcheck. The host port is deliberately unusual
(`54329`) to avoid colliding with a real local install; it uses `gatekeeper_test` as database,
user, and password. `pnpm db:down` stops it, keeping the volume; add `-- -v` to wipe the data
too. `GATEKEEPER_TEST_PG_PORT=54329 pnpm --filter @gatekeeper/executor test` runs the executor's
conformance suite against it; without the variable it reports as skipped
([The reference executor](EXECUTOR.md)).

## Editing the agent skills

Edit [`skills/gatekeeper/SKILL.md`](../skills/gatekeeper/SKILL.md) for database tasks and
[`skills/install-gatekeeper/SKILL.md`](../skills/install-gatekeeper/SKILL.md) for setup.
Refresh the app’s installed skills with `npx skills update gatekeeper install-gatekeeper`.
Keep the Beekeeper Studio plugin’s skills at the `v1.3.1` tag.

## Repo layout

```
packages/
  app/               desktop app
    src/             local interface and test snapshots
    src-tauri/       Mac host, window policy and installation identity
    preview/         the window in a browser over a fixture host
    captures/        the window's screens drawn and checked in WebKit
  service/           the app's service, transports and decision-model evaluations (bundled into the app)
  sql/               SQL analysis shared by the window and the service
    src/
      classify.ts    risk classifier
      engine.ts      maps a connection to the parser of its engine (PostgreSQL only: pg/)
      sanitize.ts    surfaces bidi/invisible chars in displayed SQL
  ui/                rendering, styles and fonts of the window
    src/
      render/        queue, detail, history and result grid markup
      types.ts       what the renderers read
      style.css
    DESIGN.md        design system
  shared/
    src/index.ts     wire types shared by the window, the service and the landing
    tokens.css       design tokens shared by the window and the landing
  executor/          reference PostgreSQL executor for a host that holds the connection (private)
    src/
      contract.ts    the executor's JSON contract
      pg.ts          the reference executor on pg
      conformance.ts the suite any executor runs
legacy/
  beekeeper-plugin/  the frozen Beekeeper Studio plugin, 1.3.2
landing/             marketing site (not part of the shipped product)
skills/              app skills for database tasks and setup
docs/                architecture, app reads, executor, release runbook
.github/workflows/   CI and release-please
biome.json           lint + format
SECURITY.md          trust boundaries, data handling and supply-chain policy
```

## Tech stack

The Mac build uses Rust, Tauri 2 and WKWebView with a static TypeScript and Vite frontend. Its
service is TypeScript on Node 26 with `@modelcontextprotocol/sdk` and `better-sqlite3`, built
into a single executable. SQL is read with PostgreSQL's own grammar, `libpg-query` compiled to
WebAssembly. Tooling: Biome (lint + format), Vitest, pnpm workspaces with an exact-pin,
quarantined supply-chain policy.

## Releasing

Releases are conventional-commit driven. See [`RELEASING.md`](./RELEASING.md).

## References

- MCP: https://modelcontextprotocol.io
- Tauri: https://tauri.app
