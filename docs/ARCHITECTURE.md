# Architecture

Three components, two independent channels.

```
  MCP client                     Gatekeeper server (127.0.0.1)          Beekeeper Studio
 ┌────────────────────┐   MCP    ┌───────────────────────────┐  fetch   ┌────────────────────┐
 │ submit_query(sql)  │ ───────► │ MCP server + HTTP broker  │ ◄─────── │ Plugin (iframe)    │
 │ get_query_result() │ ◄─────── │ SQLite lease queue + audit│  poll    │ 1. show SQL        │
 │ cancel_query()     │          │ /pending /executing       │ ───────► │ 2. human approves  │
 │                    │          │ /result  /lease/renew     │  result  │ 3. runQuery()      │
 └────────────────────┘          └───────────────────────────┘          │ 4. post result     │
                                                                        └────────────────────┘
```

## Two channels (the core mental model)

The plugin runs inside a sandboxed iframe. It cannot *receive* inbound connections (it can
never be a server), but it can *initiate* outbound ones like any web page. There are two
separate pipes, and the plugin glues them:

- **Channel 1, plugin to Beekeeper** (`postMessage`): the `@beekeeperstudio/plugin` API.
  `runQuery`, `getConnectionInfo`, `appStorage` live here. Fully internal to Beekeeper.
- **Channel 2, plugin to broker** (`fetch` over `http://127.0.0.1`): a plain web request.
  The plugin is the **client** and **pulls** work by polling the broker. Nothing is ever
  pushed into the iframe, which is what makes the design sandbox-compatible.

Each agent starts its own MCP server from npm and talks to it over stdio. The processes
share a SQLite queue. One holds the loopback HTTP broker port and another can take over
when it exits. The Beekeeper plugin pairs by code.

## Mac app (unpublished)

`packages/app` embeds a static Vite build in one local Tauri window. The title bar
supports drag and double-click zoom. Navigation away, new windows and downloads
are disabled. On first launch it shows Add connection. The chooser stays available until a connection is saved. The profile stores a display color and capitalizes the first letter of the saved name without changing database identifiers. The native shell handles profile changes and connection tests.
The webview receives profile summaries and opaque edit identifiers. A URL import
returns a temporary handle for the password. Only Save commits the draft.
Test uses a disposable libpq process.
The native host starts `gatekeeper-service` next to its own executable in
`Contents/MacOS`. The Node 26 single executable embeds the JavaScript entry,
its V8 code cache and the PostgreSQL grammar. It ignores `NODE_OPTIONS` and disables inspector
startup via `SIGUSR1`. It loads the SQLite addon
directly from `Contents/Frameworks` relative to the executable. The working
directory remains the private app root.

The native host controls the child over a private socket pair. It
provides connection names, IDs and revisions. It checks grants across all
profiles and prompts once per new generation in a native alert. A granted
profile with pending work gets a disposable readiness check. With Before
connecting, the native host first runs one ordered list for that profile
and revision. AppKit owns the text of the commands and the output. The
webview supplies layout and ordinary draft fields. The service receives
only the destination identity and the outcomes for unsent requests.

Each Wait command has five minutes. Keep commands stay under native
supervision. After the last row starts or finishes as configured, the host
waits up to 30 seconds for the saved address. It pins the answering address
before checking TLS and the database with the disposable driver.
A local test tears down its own groups. A live opening can serve multiple
sessions until Disconnect, a destination change, route loss or shutdown.
Pending requests keep their own deadlines. A failed opening settles only
unsent work. Retry opens the connection without repeating any request.

Rust claims work
and maintains leases for every ready profile, even outside the selected view.
The focused local view sends a review reference and a decision. The service
reserves the original SQL only on a live grant. PostgreSQL enforces the
read-only restriction. Auto mode also requires a complete model decision
and a catalog check of calls in the execution session. Rust checks the returned statement and attempt against
the claim. It authorizes dispatch under the same lock as profile changes,
withdrawal and Stop. A child process runs one statement on a fresh connection.
See [PostgreSQL reads in the Mac app](APP-READS.md) for what the database enforces
and which effects can survive rollback.
Ordered fields and array rows preserve duplicate column names. Rust caps the
response once for the agent and the sealed archive. The grid uses column
positions internally and the original labels for display and export.
The same grants guard connection information and schema requests. Only
the native host reads the catalog. Review annotations use a fixed query
with relation names bound separately. The service rechecks the grant
and Schema access before returning structure. A destination change resets
the settings and revokes existing grants.
See [service control](../packages/server/app-only/SERVICE.md).
The app-only service stores permission settings under the profile and
destination revision. Agent proposals reference an existing grant generation.
The host supplies the agent label and rechecks the catalog outside its
lease lock before saving. The driver resolves references for the review
card and repeats the check for Auto mode on the execution connection.
Only reference names go into the catalog query. The driver matches rules
locally. See [Permissions](APP-READS.md#permissions).
The script
policy permits WebAssembly for the PostgreSQL grammar. The style policy allows local
stylesheets and keeps Tauri's nonce protection.

The app prepares the window before inserting its title bar and content.
For changes that need several reads, call `revealTogether` on their common
container in `packages/app/src/readiness.ts`. Prepare the data together and
return a synchronous function that updates the whole region. The indicator
appears after 160 ms and stays for at least 360 ms once shown. The call
returns true after painting. A newer request for that region or a replacement
view discards the old result, including errors, and the old call returns false.
A current failure leaves the previous view intact and passes the error to
the caller. During a database switch, use the same panel element for every
request and commit the selection with the panel. This keeps the title and
Connections available while the new content loads.

The native host locks the `dev.trygatekeeper.desktop` application data directory.
It requires owner-only permissions and no extended ACL on that directory and the
installation UUID. A second launch exits. Invalid state stops startup without
replacing the identity. Each launch has its own nonce. `Launch::start_child`
rotates the child generation, invalidating earlier owners. The service and the
Beekeeper broker have separate state, credentials and transports.

Updates go through Tauri's updater plugin from Rust only (`src-tauri/src/update.rs`). The
window has no updater permission and asks the shell command instead. A Developer ID build
checks the release manifest at launch, then once a day by the wall clock, and on Check for
Updates…. Install and restart downloads the archive, only from this repository's release
downloads, and lets the plugin verify its minisign signature and announced version. Rust
then unpacks the same bytes the way the plugin will and requires the bundle to carry the
app's own identifier and team. Only then does the
service drain as for a restart: a running read keeps everything as it is. The plugin swaps
the bundle, shutdown releases the data directory lock, and Tauri relaunches the app through
LaunchServices. A copy on a read-only volume, such as the disk image or App Translocation,
never checks.

## Shared service transports (standalone app only)

The shared MCP service, its HTTPS listener, native relay and per-client registrations
are for the standalone app only. They live in `packages/server/app-only/` and
stay out of the npm package. Only the test harness enables HTTPS.
The signed app must provision credentials and the service identity through a trusted channel.

The app requests login registration through `SMAppService.mainAppService`.
Registration failure leaves the local service running. After removal in
System Settings, registration requires an explicit retry. Disabling the service
persists across launches and removes that registration. The child owns the
local history store. While stopped, history and exports are unavailable.
Restarting the service restores access to the saved entries.
On a confirmed restart or disable, the child stops admitting work before it
checks the queue. An active execution or a read preparing to run defers the
change. So do waiting requests when an update has not asked the person yet.
Otherwise the child commits pending refusals, retains existing grants
and closes sessions before the host replaces it. Retrying a failed startup
cannot drain a recovered service. Only a SQLite lock reports a busy queue.

Closing the only window hides it. A second launch connects to a private
socket that accepts no data and asks the original app to show the window.
The host continues to renew leases and count human reviews while hidden.
The service stamps alert stages and the halfway reminder in its own queue.
The native app receives only a count and a flag for notifications. A click
opens the queue. Quitting ends the app and service, with confirmation if a
read is in progress.

In the tests, each Streamable HTTP session and each private Unix stream gets a fresh MCP
server from the same runtime. Neither inherits a project from the working directory.
Open sessions share one heartbeat timer. A private stream ends on disconnect.
HTTP sessions end on DELETE or after 30 minutes without a tool call. Heartbeats and open
event streams never extend this deadline. Closing a session stops its waits and presence.
The history and retention rules still apply.

Both listeners require authentication. `ServiceSessions` keeps each registration ID
in memory and allows up to 32 open sessions per registration, including incomplete
handshakes. Each session owns its label, proposals, results and idempotency keys.
A new session starts empty even with the same registration.

One service owns an `AccessRegistry` in a private SQLite database. Each client setup has
a random `registrationId` and a separate random secret for HTTPS or the relay. The
registry stores only the digest of the secret. The plugin's broker token has no role
here. The secret lasts until renewal or revocation. Renewal replaces it for every
holder and preserves the ID. Revocation closes the sessions. Proposals already
recorded can still be approved. A new registration gets a new ID. Neither the ID
nor the name in `clientInfo` proves access. No registration grants database access
or ownership of another session's requests.

Streamable HTTP uses HTTPS on `127.0.0.1` at `/mcp`. The listener requires its exact
Host and port and refuses every Origin, including `null`. It checks a single bearer
credential on every request and checks it again after reading a POST. The transport
session must belong to that registration. Clients can repeat submissions after 401
or 404. Both refusals precede dispatch. Tool failures travel in MCP responses.
After a lost reply, check the original session or ask the user to check the Audit Trail.
An empty session after reconnect tells you nothing about an earlier submission.

The test issuer `issueIdentity` runs OpenSSL from `PATH`. The Mac package must issue
certificates without relying on an installed tool. The issuer creates a local CA,
signs one certificate for the loopback IP and discards the encrypted CA key and
its temporary passphrase. The CA has no name
constraints because Claude Code rejected the IP restriction in testing. Clients need
the public root before connecting. Renewal requires a new root and client restart.
Never add the root to system trust. Use the private relay when the launcher cannot
pass `CODEX_CA_CERTIFICATE` to Codex at startup.

`headers-fixture.mjs` models the JSON output of `headersHelper` and `http_headers_helper`.
The test supplies the secret over a pipe. The fixture has no credential store. A signed
helper must authenticate its caller and verify the approved registration and destination
before releasing a short-lived credential. That requires separate expiring credentials
per registration. Calling `renew` on each launch would invalidate other clients.
Verify which registration the service actually receives. A project can inherit
a competing account credential such as
`bearer_token_env_var`. Reject conflicting sources during setup. These protections do
not isolate processes that can read the same user's private files.

Tests supply the relay with a pinned Ed25519 public key and its own credential on
descriptor 3. The relay checks the private directory, socket and peer owner on every
connection. It sends `Gatekeeper/1 <version> <nonce>` on its own line. The service signs
that line and its PID, separated by a space. The relay verifies the signature using
the peer PID from the kernel before sending its credential. The service checks access
before creating a session and again for every message. Renewal closes the stream.
The service confirms with `Gatekeeper/1` or rejects an unknown protocol with
`Unsupported`. On `Denied` from the verified service, the relay exits. A new launch
must supply a valid credential. Preserve the service signing key across updates.
Replacing it requires relaunching each relay with the new public key. Until then,
the relay treats the service as unavailable.

No relay has shipped yet. The protocol number determines compatibility.
The version is informational and defaults to `Unknown`. Protocol 1 carries client
requests, client notifications and service replies with stdio framing. A service
must not initiate requests over this protocol. Both transports require `initialize`
and negotiate only MCP revisions `2025-06-18` and `2025-11-25`.

When the service disappears, the relay fails pending calls and keeps stdio open. It
repeats only `initialize` and `notifications/initialized`, checking the negotiated revision
and capabilities before resuming. The new session needs a new label. The old session's
proposals can still be approved. Reusing an idempotency key in a new session creates
another proposal. Check the Audit Trail before submitting again.

## The loop (non-blocking)

1. The agent calls `submit_query(sql, intent)`. The server enqueues the proposal and returns
   its `requestId` immediately; it does not block.
2. The plugin polls `GET /pending`, claims the oldest proposal under a lease, and renders the
   SQL.
3. The human approves or rejects, or explicitly enabled Auto mode approves an eligible read.
   On approval the plugin calls `runQuery(sql)` (Channel 1);
   Beekeeper runs it on the user's connection.
4. The plugin posts the outcome to `POST /result` (Channel 2).
5. The agent reads the outcome with `get_query_result(request_id)`, optionally waiting up to
   a bounded window.

Because submit and read are separate, an agent can keep several proposals in flight and
collect each result as its human decision lands. Approval is **pre-execution**, on the SQL
text.

When a decision, cancellation or expiry commits, the store wakes local tool calls
with an empty signal. Each call reads its own session again. A decision in another
session cannot end its wait. Calls also check every 250 ms because another process
can commit to the same queue. Disconnecting a call stops its wait and leaves its
proposal in the queue.

## Desktop alerts

On macOS a proposal alerts only when a human is needed ([details](CONFIGURATION.md#desktop-notifications-macos)).
Each request carries an alert stage in the shared SQLite file: owed to the plugin, alerted, or
reminded. Every `/pending` poll names the requests the plugin leaves to a human
(`attention=`, sent even empty), once nothing else will decide them (the load check done while
auto-deny is on, Auto mode done with them). The broker stamps such a poll with the connection
scope, and any request submitted under a live stamp is stored as owed and stays silent,
whatever its SQL: the submitting process never judges what Auto mode will do, since it may run
an older server than the one serving the plugin. The broker alerts for the named requests
still owed. A submission with no live stamp (no plugin, one too old to send `attention`, or
another connection) alerts at once from the submitting process. The broker owner's sweep
alerts for owed requests the stamp no longer covers (no report for 15 seconds, another
connection) or still owed at half a proposal's life, and plays the one reminder at that point
for those already alerted. First alerts share one 10-second cooldown, so requests due together
ring once; a reminder waits until 10 seconds after any sound but keeps a window of its own, so
it never swallows a new request's alert.

## Access modes

Approval is manual by default; Execution mode decides which risk classes may run:

- **Read** (default): of the statements Gatekeeper reads, only reads can be approved. Writes
  and destructive statements show but their Approve button is blocked until the matching mode
  is armed.
- **Write**: an `INSERT`/`UPDATE` can be approved, with a second confirmation by default.
- **Destructive**: a `DELETE`/`DROP`/`TRUNCATE`/`ALTER` can be approved, with a second
  confirmation by default.
- A statement no parser can read has no class. In any mode, its Approve shows the SQL
  again, and Run statement runs that one request. It arms nothing. The armed mode does not
  limit it, so it can change data in Read mode too. The person who reads it decides.

The armed mode is in-memory only, never persisted, and resets to read-only on a connection
switch or a re-pair. The plugin re-classifies and re-checks the mode at the moment of
execution, so arming and disarming take effect immediately. Read is not a guarantee of zero
side effects: a `SELECT` can call a volatile function, so the human approval on the visible
SQL is the real backstop. See [`SECURITY.md`](../SECURITY.md).

Auto mode is a separate ephemeral toggle, independent of the armed mode: it approves reads
only whatever is armed, and arming or disarming a mode leaves it as it is. Its PostgreSQL-only subset requires successful parsing, complete catalog
metadata, local sensitivity checks and an evaluation by the chosen evaluator. Provider errors or concerns
leave manual controls available. The plugin and broker revalidate authority after awaited
operations. See [Auto mode](AUTO-MODE.md) for the supported subset and sharing boundary.

## Connection check

Beekeeper's plugin API has no connection event, so the plugin checks itself. It re-reads
`getConnectionInfo()` every 5 seconds (switches, Beekeeper's read-only mode) and, on
PostgreSQL, MySQL and MariaDB, runs one fixed scalar read-only probe every 15 seconds while
Beekeeper's window is visible and the Gatekeeper view has a size on screen, never two at
once. `runQuery` takes no connection id, so each check re-reads the connection first and
picks its SQL from the engine it gets back. The probe's verdict feeds the endpoint
read-only layer and the card gates; its outcome (passed, failed, three failures in a row) is
the dot on the header's database icon. A failure says only that the check failed, not why.
See [`SECURITY.md`](../SECURITY.md).

## Where the risk gate lives

The plugin is the only component that can call `runQuery`, so the gate lives there. It
parses each query with a parser picked per engine in `packages/sql/src/engine.ts`: PostgreSQL's grammar
(`libpg_query`, bundled as WebAssembly, loading attempted before the plugin starts) for a
PostgreSQL connection, `node-sql-parser` for every other engine, in the engine's grammar
when the library has one and in its PostgreSQL grammar otherwise. If PostgreSQL's grammar
fails to load, the failure is logged and every PostgreSQL statement is unknown. Each engine
module (`packages/sql/src/pg/`, `packages/sql/src/nsp/`) answers the same questions from its
own tree: the risk class, the tables and columns for the annotation, what the statement
returns for the reviewer's flags, the sensitive literals, the receipt, the load check's
reading. Where node-sql-parser's tree is not the statement the engine runs (a MySQL `/*!`
body, a lone carriage return, a SQL Server batch it reads as one statement), that engine
module answers nothing. Each host registers the engine modules it ships (`registerEngines`):
the plugin both, the Mac app's window PostgreSQL's alone, so node-sql-parser stays out of the
app. The gate classifies each query read / write / destructive
(escalating on any embedded modify node, and leaves a statement it cannot parse unknown),
and only lets the human approve a class the armed mode allows, or an unknown statement through
its own confirmation. Auto mode exists only on
PostgreSQL, so only `packages/sql/src/pg/` builds evaluator input. The server also preflights with a
regex to block empty input, a `;` past the leading comments anywhere but at the end, and a lone
carriage return, before enqueueing.

The plugin also runs a local load check on each proposal (`packages/sql/src/load.ts`, host calls in
`annotate.ts`). It never runs or explains the proposal. It reads the SQL with the engine's own
walker (`packages/sql/src/pg/load.ts` on PostgreSQL's tree, `packages/sql/src/nsp/load.ts` on node-sql-parser's) into a
plan no parser shapes (`packages/sql/src/load-plan.ts`) and, on PostgreSQL, one Gatekeeper-built catalog
query for row estimates. Its alert gates neither a manual approval nor Auto mode, which waits
for the check only so that Auto-deny heavy queries, the one thing that blocks a flagged
proposal, rejects it on arrival first. A decision posted while the card showed the alert
records `heavy` (below). See [`SECURITY.md`](../SECURITY.md#load-check).

## The host seam

Everything the plugin needs from the program that holds the database connection goes through
one contract, the host contract ([reference](HOST-CONTRACT.md)). The core (queue, review, risk
gate, Auto mode, load check, audit trail) imports `host` from `#host` and nothing else;
`src/host/beekeeper.ts` is the only module that imports Beekeeper's SDK, and the fixture
preview is a second adapter of the same contract.

**Context.** The plugin used to import the SDK from a dozen modules, and the preview replaced
the SDK module at build time. That worked, but the contract was whatever the SDK happened to
export: a free `runQuery(sql)`, numeric connection ids, an HTTP client in the page holding the
broker token. Any program that holds the database connection should be able to host
Gatekeeper, including one whose UI and the process that runs SQL are separate. Such a host
cannot adopt an API shaped by one client.

**Decision.**

1. The contract is operations and events carrying JSON data. The TypeScript interface is a
   binding of it, so a host that is not TypeScript, or not in the page, can serve it.
2. An approved request is executed by id, from the host's own copy of its text:
   `execution.commit` reserves a single-use attempt on the text the host received from the
   broker, after checking it is identical to the text the gate classified, and
   `execution.run` consumes it. The two stay separate operations because the core
   checks once more, between them, state the host cannot see (tab ownership, Auto mode, the
   armed mode); `execution.withdraw` undoes the reservation when that check fails.
3. Every fixed query is a named operation whose SQL the host builds: the schema reads, the
   read-only check, Stop, the load check's catalog reads and Auto mode's catalog query. No
   operation takes free SQL.
4. The broker dialogue is a set of bounded host operations, so a host can keep the broker's
   address and token out of its UI. The Beekeeper adapter still holds them in the page, since
   the page is all it has.
5. The adapter is chosen at build time: `#host` in `packages/plugin/package.json` points to the
   shipped adapter and the preview build aliases it.

**Consequences.** The shipped plugin behaves as before: the Beekeeper adapter maps each
operation to the SDK call the core used to make, and the reference implementation for a host
that can only run SQL (`src/host/sql.ts`) is shared with the preview. A new host implements
the contract without touching the core. The contract's known limits (who decides whether Stop
is offered, what an attempt is bound to, name-keyed rows) are listed in the reference. The
broker issues the attempt (see [Durability](#durability)); binding it to a connection is
still open.

## One active host

Two hosts can be connected to the server at once; one at a time claims, executes and reports
its connection. Every authenticated request names its host (`X-Gatekeeper-Host`, an id the
host creates once per installation); a request without one is refused with `HOST_REQUIRED`,
which is how a plugin from before this is turned away, with one log line a minute. Such a
request still counts as present for pairing, as a host that pairs by code.

**The lease.** The server keeps one row, `host_lease` (host id, display name, generation,
deadline), in the shared SQLite file, so it survives a broker failover. A host asks for it with
`POST /host/lease { name?, connection? }`, in one IMMEDIATE transaction with one clock read:

1. Held by the caller, live or lapsed (nobody took it meanwhile): extended under the same
   generation. A reload, a second tab and a frozen tab that wakes up all resume this way. The
   connection the call carries is not written: the call has no generation, so a late one would
   put back an older connection. A resuming host reports it through `/connection`.
2. Absent, or lapsed while **no request is leased or executing** after the sweep of expired
   leases, whoever claimed it: handed over, `generation + 1`.
3. Otherwise not held, first come, first served: `{ held: false }` while another host's
   tenure is in the way (its lease is live, or its lapsed lease still holds one of those
   requests), `{ held: false, settling: true }` when only requests no host holds any more are
   (one a server from before the lease claimed). The plugin shows its standby screen for the
   first answer only.

The holder's `/pending` extends the lease, at most every 5 seconds. Nothing else does: rule 2
waits for the last request lease of the old holder, so a hand-over never cuts work in flight,
whatever the clocks. A holder that crashed mid-execution keeps the lease until that request's
lease lapses and the sweep fails it as `execution_unknown`. There is no release route: a host
that goes away is noticed by its silence.

**The generation** changes on a hand-over only. Holder routes (`/pending`, `/inflight`,
`/connection`, `/schema`, `/schema/touch`, both checks of `/evaluate`) and request routes
(`/lease/renew`, `/executing`, `/execution/withdraw`, `/result`) carry it in
`X-Gatekeeper-Generation` and run only when host and generation match the row, checked in the
mutation's own transaction; a refusal is `NOT_HOLDER` and changes nothing. A write a host
queued in an earlier tenure (A, then B, then A again) is turned away. Reads (`/sessions`,
`/activity`, `/results/:id`, the evaluator checks) need the host id only. Notifications, cache
writes and answers wait for the commit.

**The context follows the holder.** A hand-over replaces the connection snapshot, deletes the
schema snapshot and clears the Auto mode report, in its own transaction. A new holder must
send a snapshot with a non-empty `databaseType` (`SNAPSHOT_REQUIRED` otherwise); a resuming
host keeps the one on file. `get_connection_info` and `get_schema` read lease, connection and
schema from one snapshot of the store, and `get_connection_info` names the holder's display
name as `approvalHost` while its lease or one of its request leases lives. A request submitted
while no host is live is stamped with the last snapshot on file, and offered only to a host
with that scope; one submitted before any snapshot exists is unstamped and claimable by any
holder.

**The plugin** leases before its first holder call, with the connection it reported first, and
posts that connection under the granted generation before its first claim; it holds the
generation only once that post is accepted. The first answer
under a generation starts its queue: the live cards from `/inflight`, the connection, the
schema. Another generation than the one it held disarms the mode and Auto mode
first. While another host holds the lease it shows a standby screen and keeps polling; cards
whose SQL was not dispatched are dropped, and a running one ends as a lost lease does.

## The reference executor

**Context.** A host that only runs SQL through its client (`src/host/sql.ts`) inherits that
client's session, transaction and settings. A host that holds the connection itself needs
its own code to run an approved statement, and nothing in the repository showed what that code
must guarantee.

**Decision.** `packages/executor` is a private Node package with a reference executor for
PostgreSQL on `pg` and a conformance suite written against its JSON contract only
([reference](EXECUTOR.md)). The reservation stays in the host: `execution.run` hands the
executor the attempt's id, text and deadline, `execution.stop` calls its cancel. Each run gets
a new session and a read-only transaction that is rolled back, so PostgreSQL refuses writes
to table data and DDL. It lets some maintenance commands run (`ANALYZE`, `CLUSTER`,
`REINDEX`), and part of their effect outlives the rollback: the gate never classifies them as
reads, and the role's rights are the backstop. The executor adds single use, the deadline at
the hand-off, caps, explicit connection settings and a cancel request over the run's own TLS
settings.

**Consequences.** Nothing shipped changes: neither the plugin nor the server imports the
package. A host runs the executor in its own process, since a broken or hostile server can end
or freeze the process that decodes its messages. Another executor, native or in another process, proves itself by running the same
suite through an adapter, and proves by its own tests what the contract cannot show. CI starts
the synthetic PostgreSQL of `test-db/` to run the suite.

## Durability

Proposals live in a SQLite queue with a lease state machine
(`pending -> leased -> executing -> terminal`). A claimed proposal is leased to one host
for 30 seconds and renewed while its card is open; a renewal never shortens a lease. If a host
dies mid-decision the lease expires and the proposal is re-offered; if it dies mid-execution
the proposal is failed as `execution_unknown` and never re-run, so a query is never silently
executed twice.

`/executing` issues an **attempt** with the transition and answers its id and the lease
deadline. The plugin posts the class its gate computed (`access`); the broker reserves an
automatic approval only when that class is `read`, or, when no class is posted, only while the
reported mode is Read. A result of an execution (`approved`, with or without `error`) is accepted only on an
`executing` request under that attempt, and a rejection only on a `leased` one; any other
status is refused. If final authority checks stop a reserved execution before `runQuery`, the
plugin uses `POST /execution/withdraw`, naming the attempt, to return it to `leased`; the
attempt dies there, so a late answer from it settles nothing. The host never dispatches SQL
past the attempt's deadline: the lease deadline, moved by every acknowledged renewal, never
past the proposal's expiry. Available evaluation and approval attribution are kept in
`policy_json`, independently of result-row retention.

## Stopping a running query

The plugin API has no cancel, so on PostgreSQL and MySQL the approved statement runs behind a
comment tag and the human's Stop (or their auto-stop limit) sends a second, fixed `runQuery`
that asks the database to cancel the session running the tagged statement. The broker sees
no new state: a query that fails after a stop request ends `failed` with an error starting
"Stop requested", and one that completes anyway returns its result. Details and the
residual case are in [`SECURITY.md`](../SECURITY.md#stopping-a-running-query).

## Result caps

The plugin caps the rows it forwards to the agent (10,000 rows, 8 MiB counted in UTF-8 bytes over
the whole result) so a bulk read never floods the agent context or the LLM provider. The agent
still learns the true size: `terminal.truncated` says it capped and `terminal.rowCount` is the
true pre-cap total. A host may also stop reading at its own cap
([host contract](HOST-CONTRACT.md#executing-an-approved-request)): then no one knows the total,
so `rowCount` is absent and the history records none. The kept copy (see Retention) is this same
capped result.

## Versions

Every build is stamped by `scripts/build-identity.mjs`: a release only when a release
workflow built it (`GATEKEEPER_RELEASE_TAG`), otherwise dev, with its commit and branch when
git can tell. The server sends its stamp on every authenticated broker answer as the
`X-Gatekeeper-Server` header (URI-encoded JSON, set after the bearer check, so an unpaired
caller never sees it). The plugin reads it off its 1 Hz `/pending` poll, so a new broker
owner shows within a second. A release build of the plugin also asks GitHub once per start
for the latest release (see [`SECURITY.md`](../SECURITY.md), Network).

The bottom-left indicator and Settings > Version compare the three. A side outside the
compatibility window of the other (see Compatibility) is a warning, with what to do. A side
behind inside the window, or both sides behind the latest release, is only news. A dev build
on either side gets no advice. A server that sends no header, or one the plugin cannot reach,
shows as unknown.

The agent sees the server's version too: `get_connection_info` returns it as
`gatekeeperVersion`, the package version without the dev stamp, so a dev build reports the
version in its `package.json`. The `gatekeeper` skill states its own version in its body,
bumped with every plugin route release up to the last one, 1.3.1, and compares the two. When the server is newer, the agent tells
its user once per session to update the skills. Otherwise, or with an older server that
sends no field, it says nothing.

## Compatibility

**Standalone app only.** Bundle the native relay and the shared service together.
A running relay can outlive a service update. Keep the previous minor's relay protocol
working on the next service. The service must support a new protocol before any relay
requires it. On rollback, restart incompatible relays with the matching bundle.
Never fall back to the npm server.

**The Beekeeper plugin and the npm server** are deprecated and ship no new release, so the
rules below only describe the copies already installed (1.3.1 and earlier). Each side
updated on its own schedule: Beekeeper updated the plugin when it started, the server reached
npm after the plugin release, and `pnpm dlx` could take up to two more days to start it. A
running agent session keeps the server it started with.

A plugin and a server of the same major version, at most one minor version apart, keep
working in both directions. A patch counts as its minor and never changes what one side
says to the other in a way the previous minor cannot read. The rule holds from 1.2 on
(1.2 with 1.3, and so on). Versions 1.1 and 1.2 do not work together
(see [The host lease](INSTALL.md#updating) under Updating). A pair outside
the window is not supported, and the version display only advises on it.

**Server first.** A change the older side cannot read ships over three successive minor
versions of the same major:

1. Minor N: the server accepts the old and the new form, completely (routes, the CORS
   preflight's header list, every handshake, every guard it enforces), from N's first patch on.
   It keeps answering a request in the old form the way an older plugin reads it, and gives the
   new answer only to a request in the new form. The plugin still sends the old form.
2. Minor N+1, never a patch, and at least two days after npm started serving N: the plugin
   switches to the new form, which every server in the window reads. Sooner, `pnpm dlx` with
   its default settings can still start a server from before N.
3. Minor N+2: the server drops the old form and the old answers.

The server carries both forms because it is the side that lags. For a staged change the plugin
never has to detect what the server supports. The price is that a feature reaches people one
release later.

When an answer must change and the request cannot tell an older plugin from a newer one, the
order turns around: plugin N reads both answers, server N+1 sends the new one, and plugin N+2
stops reading the old one, each from its minor's first patch on. Plugin N+2 then depends on
server N+1 as step 2 depends on server N: it ships at least two days after npm started serving
N+1.

What needs the three releases, and what does not:

- A new optional field in a JSON body the server reads leniently, or a new field in an
  answer: no staging, as long as an older reader that ignores the field still behaves safely.
  A field that carries a restriction the other side must honour is staged, so that the oldest
  server in the window already enforces it.
- A new field in a body the server parses strictly (the evaluator routes): staged, since an
  older server answers 400. Keep those parsers strict where an ignored field could change what
  is authorised, disclosed or sent.
- A new request header: staged. An older server's CORS preflight does not list it, so the
  browser blocks the request and the plugin sees a server it cannot reach. Prefer a body or
  query field. `PLUGIN_REQUEST_HEADERS` in `packages/shared` lists each header the plugin sends
  with the release whose server first allowed it; tests on both sides fail when the plugin sends
  an unlisted header, when a header is newer than the first patch of the last released minor,
  or when the server stops allowing one. They assume the plugin starts sending a header in a
  minor release (a `feat` commit); a patch must reach the previous minor's server, which the
  tests cannot check.
- A new optional route: the caller reads a 404 as "this server predates it" and keeps the
  feature off with a message, as the evaluator check does, only when the route never answers
  404 for another reason. The broker answers an unknown route and a missing resource
  (`/results/<id>`) with the same 404. Otherwise the feature stays off without claiming the
  server is old. A failed fetch, a timeout or a blocked preflight proves nothing about the
  other side.
- A value both sides must match exactly (the Auto mode policy, the built-in model and its
  cutoffs): staged, and the server checks the older value with the checks that went with it.
  Until both sides match, the server refuses the evaluation and Auto mode hands every read back
  to a person.
- A new mandatory step, a changed meaning (the host lease, attempt ids) or a new guard the
  plugin relies on: staged.
- The store: migrations stay additive, and a new column's default keeps the old meaning. An
  older server can take the broker port over and serve rows a newer one wrote, so it must still
  read them the safe way. Additive SQL alone is not enough. Where an older server would act
  wrongly, the store makes it fail instead, as the `requests_keep` trigger does (see Retention).

  In `requests.connection`, text and NULL belong to the current protocol. A request ID, a
  lease or a retry key never grants access to a row with another SQLite storage class. The
  broker also skips its alerts. Expiration, result purging and host handover still account
  for all rows. The column has TEXT affinity, so a numeric value can become text. The
  compatibility tests use a BLOB with the same bytes as a text scope to check this boundary.
  No writer uses that format yet.

  Servers that predate `LEGACY_SCOPE` in `packages/server/src/store/db.ts`, including
  1.2.0, can still raise alerts for such rows and act by ID under a lease issued by a
  newer broker. Ship the guard in the first patch of a minor. Before writing other scopes,
  verify that every server in the compatibility window enforces it. A writer must also
  keep a long-running older broker from acting on such rows if it takes over the port.

**Security.** The safe side wins whenever the two sides disagree:

- A declaration an older peer does not send gives it no added authority. Without `access`,
  `/executing` keeps the older rule and lets an automatic approval through only while Read is
  armed.
- A guard the server enforces is staged like any other change, so every server in the window
  has it before the plugin relies on it. The plugin cannot tell from the wire whether an
  existing route enforces a guard.
- A 404, a network failure, a blocked preflight or a missing field never opens a path that ends
  in execution. An incompatible peer is never answered with 401, which makes the plugin drop its
  pairing.
- The plugin is the execution gate, and no server can raise an older plugin's gate. Inside the
  window, the older plugin's gate applies.

**Breaking changes.** Only a new major version, or a security release that closes a real
bypass and refuses older versions on purpose, may break the window. Either one says so in its
release notes, with the order to update the two sides in and how to check, without the plugin
(which may not be able to read it), the version of the server that holds the broker. The side
that refuses says which side to update, rather than looking connected with nothing to approve,
or unreachable; versions released before that refusal exists cannot show it.

## Retention

The agent-facing technical audit records the lifecycle (decision, timestamps, SQL digest,
row count) with no raw SQL and no rows. Those events expire after 24 hours. Decided requests
remain indefinitely in the local store, including SQL, intent, state, timestamps, session
metadata and Auto mode records; the store itself refuses to delete a request
(`requests_keep`) once a current server has opened it, so a server from before 0.3.0 cannot
purge them. Referenced sessions survive cleanup.

Every approved result is kept twice, for two readers.

- **The agent's copy**, in `requests.result_json`, in clear, is what `get_query_result` reads.
  Agent reads and retries with the same idempotency key withhold rows and fields once the
  decision is over 10 minutes old. The broker strips them on its next successful sweep.
  It sweeps every five seconds, on taking ownership and on `SIGCONT`. After sleep without
  that signal, the next timer tick catches up. The remaining result contains
  `purged: true` and any known `rowCount` (returned rows) and `affectedRows` (changed rows).
  Late agent reads still receive those scalars. Missing counts remain unknown, including for
  results purged by older versions. A known zero remains zero. This window is the agent's whole
  access: no MCP tool reads the kept copy below.
- **The kept copy**, in the `results` table, is the same result sealed by the plugin and kept
  for good. The plugin gzips it and encrypts it with AES-256-GCM under a key that lives only in
  Beekeeper's encrypted plugin storage, bound to the request id, and posts it with the decision
  (`/result` field `archive`). A sealed copy the server accepts is stored in the same transaction
  as the decision, so an accepted copy never goes missing; one it refuses (malformed, or over
  9 MiB) is dropped and the decision still lands. If sealing fails, the agent still gets its rows
  and only the kept copy is missing. The server cannot read it; the plugin
  fetches it with `GET /results/:id` (same scope as `/activity`, approved requests only) and
  opens it. A Beekeeper whose plugin page has no `crypto.subtle` (6.1.6 registers its schemes so
  that the page is not a secure context; 6.2.0 fixes it) seals nothing and fetches nothing, and
  the detail says to update Beekeeper. The kept copy holds exactly what the agent was sent: at most 10,000 rows and 8 MiB, counted in
  UTF-8 bytes over the whole result, so the history never shows a row the agent did not get.
  Decisions from before this copy existed have none, and rows already stripped cannot be
  recovered. A server from before this copy ignores it, so results decided while such a server
  holds the broker port keep none: update the server with the plugin, or before it.

Keys are written once each under their own id (`gatekeeper.history.key.<id>`) and a pointer names
the one to use, so two tabs creating a key at once leave two valid keys, never a lost one. Every
envelope carries the id of its key. What this protects, and what it does not, is in
[`SECURITY.md`](../SECURITY.md#data-at-rest-and-in-flight).

The host-side Audit Trail reads the retained history in pages of 200 entries, scoped to the
current connection plus unscoped requests. `GET /activity` answers `{ activity, more }`, and
`?before=<decidedAt>&beforeId=<id>` continues strictly older than that entry, as an index range
seek in both scopes, so a deep page costs the same as the first. The plugin shows whole days
only: it holds back the oldest day of a page until a later page or the end of history proves it
complete, and loads the next days as the list end scrolls into reach. A folded day ships as its
header only; its rows are built the first time it opens. The PII, Value and Client flags come
from `policy_json.sensitivity`, three booleans the plugin freezes from its card analysis when
`/executing` or `/result` records the decision (while the request is executing, a later
`/result` never overwrites the `/executing` one), or from the SQL text alone when nothing was recorded, so opening the trail
never queries the connected database. Flags computed now describe what the statement returns
(`packages/sql/src/output.ts`); a decision whose output could not be fully traced records the flags it found,
or none when it found none, and Value is always false since literals stopped being flagged. Stored records are never rewritten, so
an older one keeps the PII, Client and Value its rules computed, filters included; the detail
recomputes the legend with the current rules. Each entry says whether its sealed rows were kept
(`kept`) and, for a decline, who declined (`declinedBy`: a person, the plugin's gate refusing to run
an approved statement, or the load check turning down a heavy query) and whether a person's reason
starts with words they typed (`reasonTyped`), since the reason is what the agent received, load
check hints included; an unmarked older decline names no one. `heavy: true` says the load check
had flagged the query when a decision was posted (`/executing` or `/result`, only a literal
`true`): it is never cleared, even by a withdrawn attempt or a recheck, and holds no estimate or
table name; absent means not recorded, never light. An entry opens in the same
detail as Recently resolved, its kept rows fetched and opened on demand. A separate partial index
covers results awaiting purge.

Recently resolved is the newest end of the same history: `GET /activity?limit=<count>` (clamped
to 1..200), read on load, after each decision, on return to the Queue and every 5 seconds while it
shows. A decision this tab just made is listed at once, without its rows, from the moment the
server acknowledges it until the server's page lists it; an ending the server did not acknowledge
(a lost lease, a result whose delivery is unconfirmed) stays in the open pane only, until the
server's own record of that request replaces it. The plugin holds rows only for what is open:
the selected entry of each list and a result being opened. See [`SECURITY.md`](../SECURITY.md)
for local data handling.
