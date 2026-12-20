# Development

## Build from source

Prerequisites: Node >= 22, pnpm, and Beekeeper Studio >= 5.4 to run the plugin.

```bash
pnpm install
pnpm build
```

On macOS `pnpm build` also builds and signs the notification helper, which needs the Xcode
command line tools; it is skipped with a printed reason when they are absent or when you are
on another platform, and rebuilt only when its sources change. If the helper is missing the
server says so at startup rather than staying quiet.

The Beekeeper plugin uses the npm server built from `packages/server/src`. Each agent
starts its own server over stdio. One of those processes runs the plugin's HTTP broker.

The service suite (`pnpm --filter @gatekeeper/service test`) tests the standalone app's
[shared service transports](ARCHITECTURE.md#shared-service-transports-standalone-app-only)
in `packages/service/src/transports.test.ts`. The HTTPS and socket listeners,
`relay.swift`, `AccessRegistry` and `ServiceSessions` stay outside the npm build.

The HTTPS tests need OpenSSL 3 or newer on `PATH` to issue temporary certificates.
Without it, local runs skip those tests and CI fails. The native relay tests run
on macOS with the Xcode command line tools.

## Mac app

The workspace build produces only web assets for the unpublished Mac app.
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
build paths and start the packaged service on disposable state. The native build exports Node's
bundled roots, compiles libpq, OpenSSL and the Swift relay, and builds
`better_sqlite3.node` against the service headers in a separate directory.
The app needs neither Node nor the workspace at runtime.

Run `cargo test --locked --offline` from `packages/app/src-tauri`.
Run `cargo test --locked --offline --lib service::tests:: -- --ignored`
from `src-tauri` to exercise the service and built relay on private Unix sockets.
After a release build, run
`GATEKEEPER_TEST_NATIVE=1 pnpm --filter @gatekeeper/executor test src/native.test.ts`
from the workspace root to check the native connection probe against a temporary
loopback peer with generated certificates.

### Fixture preview

`pnpm --filter @gatekeeper/app preview:fixtures` serves the app window at
`http://127.0.0.1:5199/preview/index.html` in any browser, over a fixture host
(`packages/app/preview/`) that answers the window's `shell` calls from synthetic data. It
starts no service, opens no socket and reads no Keychain item, so an agent can screenshot and
drive a screen without building the app. URL parameters set the scenario: `profiles` (0 to 3,
0 opens the first connection screen), `queue` and `agents` for the selected connection,
`history` for its decided reads, `running=1` for a read already running, `delay` for how long an
approved read runs, `auto=1` for Auto mode, `service` for the service state (`stopped`,
`permission`, `busy`...) and `open` for a menu command sent once the window is up (`settings`,
`agents`, `connect`, `about`). `preview/frame.html?w=440&h=760` renders it at a fixed size.
Port 5199 is held strictly, so a second worktree adds `--port <free port>`. An action the
fixtures do not answer logs `[preview]` and its name in the console. The preview cannot show
what the native host draws: the window frame, the connection editor's native fields, menus
and alerts. The console also shows `libpg-query` failing its default WebAssembly load before
the window hands it the bundled bytes.

### Native read proof

Run `pnpm run native-pass` without arguments from the workspace root on macOS.
Have the dependencies, Cargo cache and `postgres:16-alpine` image available locally
and Docker running. The command builds the ad hoc debug app offline, runs the read
proof at width 1000 against disposable PostgreSQL on loopback and checks shutdown.
The app opens a window and takes keyboard focus for about a minute.
Keep the window active and the pointer outside the sidebar.

Give the command more than its 10-minute budget so it can clean up on timeout.
It stops the container on exit. If the runner dies, an independent timer stops
PostgreSQL after 15 minutes. Snapshots stay under `.orch/state/<uuid>/`.

Outside the checkout, the app uses `/private/tmp/gk-<installation-id>` for Unix
sockets. A forced exit can leave that directory behind. macOS may keep preferences,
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
approves one proposal and checks the relay result.

To check the [read guarantees](APP-READS.md), build the `conformance` example
first. Run `pnpm --filter @gatekeeper/executor test src/native-read.test.ts`
with `GATEKEEPER_DISPOSABLE_PG_PORT` set to the port of a disposable PostgreSQL
16 instance. The tests create a schema with synthetic data and routines.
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
The host pauses heartbeats for 32 seconds to simulate sleep. No system
power settings change. Destroy both disposable databases after the run.

For the Auto mode proof use the same seeded databases with a fresh test root,
`GATEKEEPER_TEST_ACCEPT=fresh` and `GATEKEEPER_TEST_MODEL=1`. The proof bundle
redirects the model adapter to a loopback fake. It tests a synthetic credential,
opts in through the connection settings, checks the result over the relay and
verifies that a second request waits for review. Resetting thresholds must
disarm Auto mode. Use width 1000 for this pass.

Only the separate test service registers local models. For an installer check,
use a fresh private test root with width 440 and `GATEKEEPER_TEST_MODEL=installer`.
Keep the proof window focused. The test opens Decision model, installs two tiny
embedded files and an ad hoc signed helper archive, then removes them. It never
runs the helper. The fixture has no adapter, cutoffs or activation.

For a real local model pass, move the calibration example's
`laya-multilingual-573da8e67f7c` folder into a fresh private test root on the
same volume. The installation record checks directory identity, so use a
disposable download and preserve its inodes. Set `GATEKEEPER_TEST_MODEL=laya`.
The proof uses the real local model. It checks two reads in sequence with
the default cutoffs, approves the first by hand and leaves the second pending.
Removing the model file must disarm Auto mode. This removes the disposable download.

### Decision model calibration

Run `pnpm --filter @gatekeeper/service exec node --import tsx evals/app-jev.ts`
from the root with `--development` to count the 120 synthetic sql-v6 development
cases offline. Without a switch the command uses the historical corpus.
A live run requires the operator's authorization. Append `--live` with
a temporary `JEV_API_KEY` in the environment.
This sends the questions and parameterized SQL to TypeSafe twice per eligible
case. Identifiers remain visible. No database or running app is needed.
The benchmark accepts no external corpus or endpoint.

The report under `.orch/295/engine/` contains case IDs, labels, column flags,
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

Use `evals/app-models.ts` instead for Gemini Decision and Laya. They
share 120 development inputs with one shorter list to fit the smaller
context. Each model has its own 100-case holdout. The first evaluation
used the Jev rule for both models and flagged every harmless read.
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
* On macOS 14 or newer, build the local example with
  `cargo build --locked --manifest-path packages/app/src-tauri/Cargo.toml --example laya`.
  An explicit `packages/app/src-tauri/target/debug/examples/laya --download`
  fetches the pinned files into `.scratch/`. Use `--laya` on the evaluation
  command to verify input lengths offline. Append `--development` or,
  after freezing the cutoffs, `--holdout`. Each complete evaluation makes
  five local predictions. The input check loads the model before timing begins.

### Kev helper

The Kev scorer runs in a separate helper app with its own Python. Its inputs are pinned in
`packages/app/kev/helper.json`: a standalone CPython build, uv, Kev's scoring sources and
lockfile, the exact wheels and the licence texts some wheels omit. Each has a URL, size and
SHA-256 digest. The full archive of the same CPython build supplies the licence texts that its
metadata lists for each module. The build fails when a shipped module links a non-system
library and lists no licence text. Review link and notice changes when updating that pin.
`packages/app/kev/models.json` pins the model files the app downloads later. The helper never
contains model weights.

```bash
pnpm --filter @gatekeeper/app run kev:prepare   # fetch and verify the inputs (network)
pnpm --filter @gatekeeper/app run kev:build     # assemble the helper offline
pnpm --filter @gatekeeper/app run kev:check     # run it from a moved copy (Apple Silicon)
bash packages/app/scripts/sign.sh .scratch/kev-build/out/GatekeeperKev.app
pnpm --filter @gatekeeper/app run kev:archive   # signed inventory and ZIP
pnpm --filter @gatekeeper/app run kev:check --signed   # the sandbox boundary (Developer ID)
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
environment, checks a Metal operation, and runs it again next to hostile
Python files and settings. To change the wheels, take Kev's `uv.lock` at the new revision, run
`node packages/app/kev/lock.mjs <uv.lock>` and review the output before replacing `wheels`.
The build refuses wheels that differ from what the pinned lock gives as of
`kev.wheelsDerivedAt`. It also refuses a bundle whose Mach-O files differ from
`helper.json`'s `code` list, the list `sign.sh` signs: review new native code there.

`sign.sh` signs the helper as [RELEASING.md](RELEASING.md#kev-helper) describes. `kev:archive`
then rewrites `inventory.json` for the signed bundle, with its team, code directory hash and
the ZIP's size and digest, and writes `GatekeeperKev.zip` in inventory order without directory
entries, the layout the app's installer expects. `kev:check --signed` installs from that ZIP,
verifies the extracted bundle against its identifier and team, and starts it from a test host
(`kev/host.m`) that it compiles and signs as the app with the model group. The host passes one
end of a socket pair on descriptor 3, the way the app will. The check expects the helper to
answer over it, run sandboxed, read a file the host put in the model group, fail to read a host
file, connect, send or listen, and keep temporary files in its container. It also expects
macOS to refuse the helper from Node and from a host signed with another identifier. It needs
`GATEKEEPER_SIGNING_IDENTITY` and a Developer ID helper, so it runs on the owner's Mac. It
leaves the helper's container in `~/Library/Containers` and the group container in
`~/Library/Group Containers`, both tied to the release signature.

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
pnpm dev         # test databases + Vite hot reload + Gatekeeper server with watch
pnpm dev:server  # take over the broker and restart the server on source changes
pnpm dev:link    # point Beekeeper's plugin, the skill and the agents' MCP entries here (builds first)
pnpm dev:unlink  # undo dev:link and stop repo-build servers
pnpm dev:status  # show what points where (plugin, skill, agents, broker port owner, token)
pnpm dev:reset   # clear the pairing token (add -- --all to also wipe the results DB)
pnpm db:up       # start the Postgres and MySQL test containers
pnpm db:down     # stop them (add -- -v to wipe the data)
```

## Dev wiring

The repo ships its dev wiring, so a clone is ready without hand-editing config:

- **Full development:** `pnpm run dev` waits for the test databases, then uses pnpm's
  parallel runner to start Vite and the Gatekeeper server watcher together. Keep this
  terminal open. Stop any separately launched Vite instance first. Server takeover
  stops other detected Gatekeeper instances and may require reconnecting agent MCP
  sessions. The terminal server serves the plugin's broker requests, while each agent
  still needs its own configured MCP connection.
- **Server, live:** run `pnpm run dev:server` from the checkout you want to test.
  It stops other detected Gatekeeper servers and watchers, then runs the local TypeScript
  sources with the installed `tsx watch`. Saving an imported source file restarts the
  server without a build. Keep the terminal open. Agent sessions whose server it stopped
  need an MCP reconnect. This command does not start Vite or change the plugin link. It
  fails if process discovery is blocked or the broker port remains occupied. See
  [tsx watch](https://tsx.is/watch-mode).
- **The dev server keeps the broker until you stop it.** `scripts/dev-server.mjs` (behind
  both commands above) listens on the broker port itself for as long as it runs and relays
  each connection to the watched server over a private Unix socket. A save restarts the
  server behind it without ever freeing the port, so no other Gatekeeper server (a published
  one in another project, a build in another worktree) can take the plugin over in between;
  during the restart the plugin's requests fail briefly, as before. To switch checkouts, stop
  it and run `pnpm dev` (after `pnpm dev:link`) in the other one; starting it there without
  stopping the first one replaces it, so the last one started wins. `pnpm dev:status` names
  the process holding the port. macOS and Linux only.
- **Claude Code, OpenCode and Codex** read the committed `.mcp.json` / `opencode.jsonc` /
  `.codex/config.toml` when you run the agent inside the repo. All three run
  `scripts/mcp-server.mjs`, which starts this checkout's `packages/server/dist/index.js`
  (Claude Code prompts once to trust the workspace). Codex reads its project config only in a
  project you trust, a linked worktree taking its main checkout's trust, and merges that entry
  into the user-level `gatekeeper` one key by key: a key the project leaves out, such as `env`
  or `cwd`, still comes from the user entry. Leave `cwd` unset there: Codex would run the
  launcher in that folder, and the primary checkout's one shares its state. Start Codex at the
  checkout root or point `-C` at it: a session opened in a subfolder gets no Gatekeeper tools.
  The agent gets the branch's last build, not its current sources, so an MCP change needs
  `pnpm build` and a reconnect; a checkout with no build has no Gatekeeper tools.
  - **In the primary checkout** (the one that holds the shared `.git` folder, as
    `pnpm dev:status` names it; every standalone clone with its `.git` folder inside is the
    primary of its own repository) the server takes over nothing: next to a dev server it runs
    MCP-only on the shared `~/.gatekeeper/requests.db`, and it takes the broker only when
    nobody holds the port. Builds share the database on purpose; a build that changes its
    schema incompatibly needs every other server stopped.
  - **In any other checkout** (a linked worktree, any checkout whose `.git` is a file, or a
    copy git cannot place) the launcher
    keeps the server off the shared state, whatever `GATEKEEPER_*` variables the agent
    inherits: a database in the checkout's gitignored `.gatekeeper/`, a new token at each
    start, desktop alerts off, and no broker (`GATEKEEPER_BROKER_PORT=off`). The plugin only
    talks to port 9999, so nothing could approve that checkout's queries: every tool answers
    `ISOLATED`. To try a branch with the real plugin, use the primary checkout, or
    `pnpm dev:link` and an agent session outside the repo.
- **Agents in other projects** run the server of their user-level config (`~/.claude.json`,
  `~/.codex/config.toml`), usually a published version. `pnpm dev:link` points each
  `gatekeeper` entry at this checkout's `packages/server/dist/index.js`, run by the Node that
  ran `dev:link` (an absolute path, so a client's version manager cannot pick another one). It
  changes the command and its arguments only, and keeps the original in
  `~/.gatekeeper/dev-link.json` (owner-only) until `pnpm dev:unlink` puts it back. An entry
  edited by hand since the last link is left alone by both, which then say how to undo it by
  hand. Claude Code is changed through
  `claude mcp remove/add-json --scope user`, since running sessions rewrite `~/.claude.json`;
  Codex by rewriting the `command` and `args` lines of `[mcp_servers.gatekeeper]` (adding an
  `args` line a global binary has none of), refused
  when the file does not parse back to the same config with only those changed. `CODEX_HOME`
  is honoured; keep it outside the checkout, where its `config.toml` would be the tracked
  project config. With `CLAUDE_CONFIG_DIR` set, Claude Code is left to you. A client with no
  entry gets none. OpenCode is reported only: its global config is JSONC, edit it by hand.
  Agent sessions inside a checkout keep its build, since its project config outranks the user
  one, and in a linked worktree that build is isolated (see above). A Codex session in a project
  it does not trust ignores the project config, so it follows the link too.
- **Agent sessions to restart:** `dev:link` then stops the published servers still running
  and lists the sessions they belonged to, read from their parent processes, plus the sessions
  still on another checkout's build from an earlier link's entry (listed, not stopped);
  `dev:unlink` stops and lists repo builds. Restart those sessions (`claude --continue`, `codex resume`): a
  stopped server does not come back on the new entry by itself. Claude Code marks it failed
  ([docs](https://code.claude.com/docs/en/mcp)); Codex does not restart it at once but may
  recreate it later from the session's old config.
- **Order:** `pnpm dev:link`, then `pnpm dev` (or `pnpm dev:server`) in the same checkout if
  the broker must stay on it, then restart the agent sessions, then `pnpm dev:status`. Started
  after the sessions, `pnpm dev` stops their new servers again. Without it the broker goes to
  whichever surviving server takes the port first, possibly another worktree's build;
  `dev:status` names it and warns. From a linked worktree, check with an agent session started
  outside the repo: agent sessions inside it stay isolated.
- **Plugin:** `pnpm dev:link` symlinks `packages/plugin/` into Beekeeper's plugins folder, so
  a rebuild is picked up without reinstalling. Run it from any checkout or worktree; it
  targets that one. An installed release in the slot is moved to
  `gatekeeper-plugin.pre-dev` next to the plugins folder (outside it, so Beekeeper never sees
  two `gatekeeper` plugins) and put back by `dev:unlink`, so switching between the release
  and your checkout is one command each way. To also symlink the skill for live editing, list agent skills dirs in a
  gitignored `.dev-skills` at the repo root (one path per line), or set
  `GATEKEEPER_SKILLS_DIRS` to override; a real folder at a target is moved aside to
  `gatekeeper.pre-dev` and restored on `dev:unlink`. With neither, `dev:link` leaves skills
  alone.
- **Plugin UI, live:** `pnpm dev` starts Vite alongside the server watcher after the test
  databases are ready. Vite provides hot reload inside Beekeeper Studio, so UI work needs
  no `pnpm build` at all. The manifest keeps
  pointing at `dist/index.html`; in dev the Vite plugin rewrites that file into a shim whose
  assets resolve to `http://localhost:<port>`, with the HMR client injected. A CSS edit lands
  without even reloading the tab. Caveat: that shim stays on disk when the dev server stops,
  and it is inert without it, so run `pnpm build` before packaging or testing a real install.
- **Dev builds say so:** every plugin bundle and server `dist/` is stamped by
  `scripts/build-identity.mjs`. Only the release workflows set `GATEKEEPER_RELEASE_TAG`, so
  any local build (`pnpm build`, `dev:link`, Vite) shows as `dev` in the plugin's bottom-left
  indicator, with its commit and branch in the indicator's tooltip and in Settings > Version,
  and gets no update advice.
  The commit is the checkout's HEAD, not a fingerprint of uncommitted changes. A server
  watched from its sources (`pnpm dev`, `pnpm dev:server`) runs from `src/` and never reads
  the `dist/` stamp, so `scripts/dev-server.mjs` hands it a dev stamp at launch: its commit
  is HEAD when the launcher started. `dev:link --no-build` keeps whatever stamp the existing `dist/` carries.
- **Test databases:** `pnpm db:up` starts the Postgres and MySQL containers in
  `test-db/compose.yaml` (synthetic data, never a real target) and waits for both to pass
  their healthcheck, so nothing connects to a half-initialised server. Host ports are
  deliberately unusual (`54329`, `33069`) to avoid colliding with a real local install; both
  use `gatekeeper_test` as database, user, and password. `pnpm db:down` stops them, keeping
  the volumes; add `-- -v` to wipe the data too. `pnpm dev` runs `db:up` first, so use
  `pnpm --filter @gatekeeper/plugin dev` to start Vite alone when Docker is not running.
- **Executor conformance:** `GATEKEEPER_TEST_PG_PORT=54329 pnpm --filter @gatekeeper/executor
  test` runs the executor's conformance suite against the Postgres test database; without the
  variable it reports as skipped ([The reference executor](EXECUTOR.md)).
- **Auto mode catalog fixture:** `test-db/auto-catalog/` holds SQL applied by hand in
  Beekeeper to the synthetic Postgres database, never run automatically. It backs the
  human-driven "Real catalog check" in [Auto mode](AUTO-MODE.md). `cleanup.sql` removes it.

## Editing the agent skill

The skill is a single model-agnostic `SKILL.md` under
[`skills/gatekeeper/`](../skills/gatekeeper/SKILL.md), distributed through the
[skills.sh](https://skills.sh) CLI. To change it: edit `skills/gatekeeper/SKILL.md`, commit,
and re-sync installed copies with `npx skills update`. `pnpm dev:link` can symlink it into
your agents' skills folders for live editing (see Dev wiring above).

## Repo layout

```
packages/
  app/               unpublished Mac app
    src/             local interface and test snapshots
    src-tauri/       Mac host, window policy and installation identity
    preview/         the window in a browser over a fixture host
  service/           the app's service, transports and decision-model evaluations (bundled into the app)
  server/
    test/beekeeper.test.ts  plugin compatibility with the npm server
    src/
      index.ts       npm entry, stdio and process shutdown
      runtime.ts     shared queue, broker, token, cleanup and MCP session factory
      broker.ts      loopback HTTP endpoints
      mcp.ts         MCP tools
      pairing.ts     pairing gate on every tool, agent-facing notice
      pairing-page.ts  the CORS-free page that shows the code
      service.ts     submit / get / cancel, ticket shaping, read-only preflight
      store.ts       durable SQLite lease queue + audit trail
      connection.ts  non-sensitive connection snapshot
      policy.ts      server-side advisory risk classifier (blocks empty input, a non-final `;`, a lone CR)
      config.ts      environment and constants
  sql/               SQL analysis shared by the app and the plugin
    src/
      classify.ts    risk classifier (the execution gate), per engine
      engine.ts      picks the parser per engine among those the host registers (pg/, nsp/)
      sanitize.ts    surfaces bidi/invisible chars in displayed SQL
      lex.ts         the display's cut per grammar where no scanner runs (colour, marks, bidi runs)
  ui/                rendering, styles and fonts shared by the app and the plugin
    src/
      render/        queue, detail, history and result grid markup
      result.ts      result cap (what the agent is sent, and the history keeps)
      style.css
    DESIGN.md        design system
  plugin/
    manifest.json
    index.html
    src/
      app.ts         UI, polling, lease renewal, approve / reject, history
      archive.ts     seals and opens kept results (key in Beekeeper's encrypted storage)
  shared/
    src/index.ts     wire-contract types shared by server + plugin
    tokens.css       design tokens shared by plugin + landing
  executor/          reference PostgreSQL executor for a host that holds the connection (private)
    src/
      contract.ts    the executor's JSON contract
      pg.ts          the reference executor on pg
      conformance.ts the suite any executor runs
landing/             marketing site (not part of the shipped product)
skills/gatekeeper/   the agent skill, installed with `npx skills add`
docs/                architecture, MCP tools, configuration, release runbook
.github/workflows/   release-please, plugin release assets, npm publish
.mcp.json.example    MCP client stub
biome.json           lint + format
SECURITY.md          supply-chain policy + DB boundary
```

## Tech stack

The Mac app uses Rust, Tauri 2 and WKWebView with a static TypeScript and Vite frontend.

- **Plugin:** TypeScript, Vite, `@beekeeperstudio/plugin`, `libpg-query` and `pgsql-deparser`
  (PostgreSQL), `node-sql-parser` (other engines). Requires Beekeeper
  Studio >= 5.4. Beekeeper cannot fetch a plugin's own files, so the plugin bundles
  `libpg-query`'s WASM in its JavaScript and hands it over with `loadModule({ wasm })`
  (libpg-query 18.2.2 and later). The library still tries its default load at import, which
  fails in Beekeeper and logs to the console before the bundled bytes replace it.
- **Server:** TypeScript, `@modelcontextprotocol/sdk`, `better-sqlite3`, Node's built-in
  `http`. Published to npm as `@gldywn/gatekeeper-mcp-server`. Requires Node >= 22, the floor
  at which `better-sqlite3` ships a prebuilt binary so `npx` needs no C++ toolchain.
- **Tooling:** Biome (lint + format), Vitest, pnpm workspaces with an exact-pin, quarantined
  supply-chain policy.

## Releasing

Releases are conventional-commit driven. See [`RELEASING.md`](./RELEASING.md) for how a
version reaches the Beekeeper plugin manager and npm.

## References

- Beekeeper plugin API: https://docs.beekeeperstudio.io/plugin_development/api-reference/
- Beekeeper plugin architecture: https://docs.beekeeperstudio.io/plugin_development/
- MCP: https://modelcontextprotocol.io
