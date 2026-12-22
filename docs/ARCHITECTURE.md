# Architecture

Gatekeeper has three parts. The agent never holds database credentials.

```
  agent (MCP client)        relay (per agent)       service (Node)           native host (Rust)
 ┌──────────────────┐ stdio ┌───────────────┐ socket ┌──────────────────┐ pair ┌──────────────────┐
 │ submit_query     │ ────► │ gatekeeper-   │ ─────► │ MCP tools        │ ◄──► │ window, profiles │
 │ get_query_result │ ◄──── │ relay         │ ◄───── │ SQLite queue and │      │ grants, leases   │
 │ cancel_query     │       └───────────────┘        │ audit trail      │      │ driver ──► database
 └──────────────────┘                                └──────────────────┘      └──────────────────┘
```

The agent talks MCP to the relay the app installs for it, which forwards to the service over a
private Unix socket (or, for tests, an HTTPS listener). The service keeps the queue and the
audit trail; it never connects to a database. The native host holds the connection profiles,
shows each proposal in the window, claims the work under a lease and runs an approved statement in a
separate driver process.

## Desktop app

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
The focused local view sends a review reference and a decision. A separate
WebKit content world reports the click. Rust consumes it once for the exact
action. For unparsed SQL, Approve issues a single-use review token and Run
statement consumes it. A mode change invalidates pending change and unknown
references. The mode stays armed after an approval. The service
classifies the original SQL again and reserves it only on a live grant. Until
a connection is armed in Write or Destructive it reserves only reads and
confirmed unknown statements, and PostgreSQL enforces the read-only restriction. Auto mode also requires a complete model decision
and a catalog check of calls in the execution session. Rust checks the returned statement and attempt against
the claim. It authorizes dispatch under the same lock as profile changes,
withdrawal, mode changes and Stop. A child process runs one statement on a fresh connection.
A read rolls back. A writable attempt prepares its receipt before the parent
allows COMMIT. The decision uses the executor's attempt state without waiting
for the host mutex. Losing the commit reply leaves the outcome unknown.

A fixed read probe checks connected profiles every 15 seconds. The PostgreSQL
adapter checks recovery. The first three failures warn the user. A further
failure returns the connection to Read and starts retries every three seconds.
Disconnect also resets the mode. Neither reset clears the Auto mode setting.
The service stores dismissal of the Schema access suggestion by profile ID.
Enabling sharing also dismisses it permanently.
See [PostgreSQL reads](APP-READS.md) for what the database enforces
and which effects can survive rollback.
Ordered fields and array rows preserve duplicate column names. Rust caps the
response once for the agent and the sealed archive. The grid uses column
positions internally. If the PostgreSQL syntax tree confirms an unnamed
expression, the grid displays an italic `Column N` using its original position.
Ambiguous labels, copies and exports keep the names returned by PostgreSQL.
The same grants guard connection information and schema requests. Only
the native host reads the catalog. Review annotations use a fixed query
with relation names bound separately. The service rechecks the grant
and Schema access before returning structure. A destination change resets
the settings and revokes existing grants.
See [service control](../packages/service/SERVICE.md).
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
rotates the child generation, invalidating earlier owners.

Updates go through Tauri's updater plugin from Rust only (`src-tauri/src/update.rs`). The
window has no updater permission and asks the shell command instead. With the public key
configured, a signature with a team identifier enables Check for Updates… and automatic
checks at launch and once a day by the wall clock. This includes team-signed development
builds. Unsigned, ad hoc and proof builds have neither the menu item nor the checks.
On a read-only volume, such as the disk image or App Translocation, checks stop.
The menu item stays visible and explains how to move the app.

Install and restart downloads the archive, only from this repository's release
downloads, and lets the plugin verify its minisign signature and announced version. Rust
then unpacks the same bytes the way the plugin will and requires the bundle to carry the
app's own identifier and team. Only then does the
service drain as for a restart: a running read keeps everything as it is. The plugin swaps
the bundle, shutdown releases the data directory lock, and Tauri relaunches the app through
LaunchServices.

The native host handles [usage data](USAGE-DATA.md). The window can request
the one-time invitation and change the preference. It cannot supply an event
body or destination. With consent, the private `usage` command returns only
daily request counts and setup flags from the local service. Rust converts
counts into ranges before sending them. The daily version ping runs separately
and never consults the service.

## Shared service transports (standalone app only)

The shared MCP service, its HTTPS listener, native relay and per-client registrations
are for the standalone app only. They live in `packages/service/src/`.
Only the test harness enables HTTPS.
The signed app must provision credentials and the service identity through a trusted channel.

The app requests login registration through `SMAppService.mainAppService`.
Registration failure leaves the local service running. After removal in
System Settings, registration requires an explicit retry. Disabling the service
persists across launches and removes that registration. The child owns the
local history store. While stopped, history and exports are unavailable.
Restarting the service restores access to the saved entries.
On a confirmed restart or disable, the child stops admitting work before it
checks the queue. An active execution or a statement preparing to run defers the
change. So do waiting requests when an update has not asked the person yet.
Otherwise the child commits pending refusals, retains existing grants
and closes sessions before the host replaces it. Retrying a failed startup
cannot drain a recovered service. Only a SQLite lock reports a busy queue.

Closing the only window hides it. A second launch connects to a private
socket that accepts no data and asks the original app to show the window.
The host continues to renew leases and count human reviews while hidden.
Each running query holds a macOS activity to prevent idle system sleep.
After a forced sleep, the same control stream gets one renewal interval to
reattach and keep the original dispatched attempt for settlement only.
Losing the stream or the grant prevents recovery.
The service stamps alert stages and the halfway reminder in its own queue.
The native app receives only a count and a flag for notifications. Requests
and reminders use the default macOS notification sound unless Alert sound is
off in Settings > General. macOS controls permission, volume and Focus. A click opens
the queue. Quitting ends the app and service, with confirmation if a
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
registry stores only the digest of the secret.
The secret lasts until renewal or revocation. Renewal replaces it for every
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

The protocol number determines compatibility.
The version is informational and defaults to `Unknown`. Protocol 1 carries client
requests, client notifications and service replies with stdio framing. A service
must not initiate requests over this protocol. Both transports require `initialize`
and negotiate only MCP revisions `2025-06-18` and `2025-11-25`.

When the service disappears, the relay fails pending calls and keeps stdio open. It
repeats only `initialize` and `notifications/initialized`, checking the negotiated revision
and capabilities before resuming. The new session needs a new label. The old session's
proposals can still be approved. Reusing an idempotency key in a new session creates
another proposal. Check the Audit Trail before submitting again.

## Feedback drafts

The MCP tool `propose_feedback` stores a suggestion in `feedback_drafts` in
`app.sqlite`. It uses the agent name supplied by the host. A separate table,
`feedback_receipts`, keeps the registration, time and original content digest
for 24 hours to enforce the limit and ignore duplicates. The regular sweep
clears old receipts. Drafts have no timeout and never enter the SQL queue,
notifications or Audit Trail.
Removing an agent leaves its drafts on the device until the person discards
them or continues to GitHub.

The window reads the count with the roster. Opening the feedback bubble
loads titles through the private `feedback` command, then the selected draft.
Closing the sheet saves edits to an agent draft. A personal draft lives in
the window only. Discard or a successful browser handoff clears the draft.
The native host builds the new issue link from the reviewed title and body.
If the encoded link exceeds 1,800 bytes or a previous attempt failed, the next
click copies the full text and opens a blank issue. A failed copy or launch
keeps the sheet open. Only GitHub knows whether the person published.

## The loop (non-blocking)

1. The agent calls `submit_query` with a saved database name as `target`. The service enqueues
   the proposal and returns its `requestId` immediately; it does not block.
2. The native host claims the proposal under a lease and shows it in the window.
3. The person approves or rejects it, or Auto mode approves an eligible read. On approval the
   host runs the statement through its driver.
4. The agent reads the outcome with `get_query_result(request_id)`, optionally waiting up to a
   bounded window.

Because submit and read are separate, an agent can keep several proposals in flight and
collect each result as its decision lands. Approval is **pre-execution**, on the SQL text.

When a decision, cancellation or expiry commits, the store wakes local tool calls
with an empty signal. Each call reads its own session again. A decision in another
session cannot end its wait. Calls also check every 250 ms. Disconnecting a call stops its
wait and leaves its proposal in the queue.

## The reference executor

**Context.** A host that only runs SQL through its client inherits that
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

**Consequences.** Nothing shipped imports the
package. A host runs the executor in its own process, since a broken or hostile server can end
or freeze the process that decodes its messages. Another executor, native or in another process, proves itself by running the same
suite through an adapter, and proves by its own tests what the contract cannot show. CI starts
the synthetic PostgreSQL of `test-db/` to run the suite.

## Durability

Proposals live in a SQLite queue with a lease state machine
(`pending -> leased -> executing -> terminal`). A claimed proposal is leased to one host
for 30 seconds and renewed while the host holds it; a renewal never shortens a lease. If a host
dies mid-decision the lease expires and the proposal is re-offered; if it dies mid-execution
the proposal is failed as `execution_unknown` and never re-run, so a query is never silently
executed twice. `packages/service/src/lifecycle.test.ts` checks this, with the rest of the
request lifecycle, on random command sequences.

The service is the only process that opens its queue, `app.sqlite`, under an exclusive lock.
Its schema is one ordered list of migrations in `packages/service/src/store/db.ts`, and
`PRAGMA user_version` records how many have run. A schema change adds a step. A step a release
has shipped is never edited, since every store that release opened has already run it.
A file from an unknown version, newer or from before versions, is refused at startup. The version
comes from the file header, read before SQLite opens the file, so the file stays unchanged
apart from SQLite's own recovery after a crash.
Each request records its destination (profile ID and revision) in typed columns and
whether a grant released it. Claims require that exact destination. The person's Audit Trail
and saved results include released decisions across all revisions of the saved profile.
The host and service check the current revision before opening either. Removing the profile
closes access to its history.

The Audit Trail export uses the same visibility rule as the list. The service
counts decisions and distinct sessions over the selected local days. It keeps
ordering and grouping information for the file and reads each statement as it
writes the next chunk. The host releases its lock between chunks and replaces
the chosen file only after the service has finished. The window receives counts,
never file contents or a filesystem path.

## Compatibility

**Standalone app only.** Bundle the native relay and the shared service together.
A running relay can outlive a service update. Keep the previous minor's relay protocol
working on the next service. The service must support a new protocol before any relay
requires it. On rollback, restart incompatible relays with the matching bundle.

## Retention

The agent-facing technical audit records the lifecycle (decision, timestamps, SQL digest,
row count) with no raw SQL and no rows. Those events expire after 24 hours. Decided requests
remain indefinitely in the local store, including SQL, intent, state, timestamps, session
metadata and Auto mode records; the store itself refuses to delete a request
(`requests_keep`). Referenced sessions survive cleanup.

Every approved result is kept twice, for two readers.

- **The agent's copy**, in `requests.result_json`, in clear, is what `get_query_result` reads.
  Agent reads and retries with the same idempotency key withhold rows and fields once the
  decision is over 10 minutes old. The service strips them on its next sweep: every five
  seconds and on `SIGCONT`. The remaining result contains `purged: true` and any known
  `rowCount` (returned rows) and `affectedRows` (changed rows). Late agent reads still receive
  those scalars. A known zero remains zero. This window is the agent's whole access: no MCP
  tool reads the kept copy below.
- **The kept copy**, in the `results` table, is the same capped result sealed by the native
  host, which the window opens from the history. What this protects, and what it does not, is
  in [`SECURITY.md`](../SECURITY.md#desktop-app).

For a failed statement the host seals the database message and detail in the same
`results` table. Only the window can open this copy. The agent gets the fixed failure
text and SQLSTATE when known. Neither the database message nor the detail enters
`requests`, technical events or model inputs.
