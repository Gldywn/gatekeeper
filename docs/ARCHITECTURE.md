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
private Unix socket. The service keeps the queue and the
audit trail; it never connects to a database. The native host holds the connection profiles,
shows each proposal in the window, claims the work under a lease and runs an approved statement in a
separate driver process.

## Desktop app

`packages/app` embeds a static Vite build in one local Tauri window. The title bar
supports drag and double-click zoom. Navigation away, new windows and downloads
are disabled. On first launch it shows Add connection. The chooser stays available until a connection is saved. The app capitalizes the first letter of the saved name and of each tag without changing database identifiers. Profiles refer to one optional shared tag by ID. The app saves the tags and their assignments together. A label combines the name, tag and read-only protection. The native shell handles profile changes and connection tests.
The webview receives profile summaries and opaque edit identifiers.
The registry remembers the last profile shown in the sidebar by ID. On launch,
the window selects that profile if it still exists, otherwise the first in the
directory. This changes neither the order nor access. If Ask opens first and
the selected connection has Schema access, suggestions can read its catalog
and send table and column names to an agent.
The saved database stays the default. The native host checks the active
account's database list, opens the selection on the same route and verifies
the exact database before publishing it. A switch reuses the running setup.
The directory retains each database's revision and settings. Disconnecting
or reopening the app returns to the default. Automatic retries stay on the
same database. A new activation invalidates stale views and agent references. A URL import
returns a temporary handle for the password. Only Save commits the draft.
Test uses a disposable libpq process. New connections default to `verify-full`.
On a new connection, **Use require instead** retries a verification error in `require`.
In `verify-full`, when the signer of a certificate is unknown, that process reads
what the server presents and closes before the login. The native host keeps the certificate and gives
the webview an identifier for one click on that draft. See [Security](../SECURITY.md#desktop-app).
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

Only the first profile keeps a setup step. A new profile starts at Schema
access (1) until the person answers. Both answers save Time limit (2) as
the resume point because closing Permissions accepts the defaults.
Saving the limit advances to Connect an agent (3). Done clears the step.

Rust claims work
and maintains leases for every ready profile, even outside the selected view.
The focused local view sends a review reference and a decision. A separate
WebKit content world reports the click. Rust consumes it once for the exact
action. For unparsed SQL, Approve issues a single-use review token and Run
statement consumes it. Both clicks must agree on `withoutAutoStop`.
Only a manual approval can carry this choice. Rust sets the job and
the running card to the same effective limit. The service records the
exception on that attempt and clears it on withdrawal. A mode change invalidates pending change and unknown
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

A fixed read probe checks a connected profile every 15 seconds while someone can see the window,
while Write, Destructive or Auto mode is on, or while a request waits. After a pause, it runs every few
seconds until it succeeds, and only then can a change run. The PostgreSQL
adapter checks recovery. The first three failures warn the user. A further
failure returns the connection to Read and starts retries every three seconds.
Disconnect also resets the mode. Returning to the default from a temporary
database clears Auto mode. A health reset on the same route preserves it.
The service stores dismissal of the Schema access suggestion per profile and database revision.
Enabling sharing also dismisses it permanently.
See [PostgreSQL reads](APP-READS.md) for what the database enforces
and which effects can survive rollback.
Ordered fields and array rows preserve duplicate column names. Rust caps the
response once for the agent and the sealed archive. The grid uses column
positions internally. If the PostgreSQL syntax tree confirms an unnamed
expression, the grid displays an italic `Column N` using its original position.
Ambiguous labels, copies and exports keep the names returned by PostgreSQL.
The same grants guard agent requests for connection information and schema.
The local Schema tab uses the native Permissions catalog check independently
of agent access. Its reply stays between the host and the window. The host
checks the profile, edit, destination revision, activation, route and service
owner on both sides of each catalog read. Disconnect changes a per-profile
identifier even on a direct connection without a route. The host rejects
a reply carrying the previous identifier even after reconnection.

A first visit can read a direct database. A saved setup needs an open route.
Disconnect pauses window reads across views and service restarts until the
person chooses Connect or quits Gatekeeper. On the next launch, a first
visit can read a direct database again. An authorized agent can still open the database.
In that case Connect resumes window reads on the existing connection.
A correction in Queue still depends on the live request and its lease.
Saved rules and pending proposals remain available locally. The window
checks the target and rules revision again before enabling Save or Accept.

Only the native host reads the catalog. Review annotations use a fixed query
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
When a data mark is saved, or a No on a table the read names, a check of the
decision model waits up to 15 seconds for the driver to match the saved settings
with the read. A mark that certainly applies settles the read there. The service
then asks no model. It records the hold for Remember mode if Auto mode covers the
read. Otherwise the host gives the service the places in the SQL that show only
excluded columns, with the settings revision. `models.ts` turns them into one text
per settled question, using only what `postgres-input.ts` can prove by parsing the
result again. The approval keeps the places and the revision. The service compares the revision at
the reservation and at dispatch, and the driver must find the same places in the
execution session. After those 15 seconds the model gets the whole statement.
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

## Shared service and relay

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
The native app receives only a count and, when it must ring, the id of the oldest
request concerned. The notification carries that id and no detail. Requests
and reminders use the default macOS notification sound unless Alert sound is
off in Settings > General. macOS controls permission, volume and Focus. A click opens
that request in Queue if it still waits, on its own connection. Quitting ends the app and service, with confirmation if a
read is in progress.

Each authenticated relay stream gets a fresh MCP server. Open sessions share one
heartbeat timer. Disconnecting ends the session, its waits and its presence.
`ServiceSessions` allows 32 sessions per registration and 128 in total, including
incomplete handshakes. Each session owns its label, proposals, results and
idempotency keys. A new session starts empty even with the same registration.

`AccessRegistry` stores a random `registrationId`, the channel and, for a relay,
a digest of the secret in SQLite. Only a relay can authenticate or renew.
An internal Ask registration has no secret. The host grants it access to a
conversation's destination. Each tool checks the original grant generation.
The host can list and revoke older registrations under their
original channel. Renewal keeps the ID. Both renewal and revocation close all
streams for that ID. A registration alone grants no database access.

The bundled relay gets its pinned Ed25519 public key and credential from the
host over `access.sock`. Tests supply them on descriptor 3. The relay checks
the private directory, socket and peer owner on every connection.
It sends `Gatekeeper/1 <version> <nonce>` on its own line. The service signs
that line and its PID, separated by a space. The relay verifies the signature using
the peer PID from the kernel before sending its credential. The service checks access
before creating a session and again for every message.
The service confirms with `Gatekeeper/1` or rejects an unknown protocol with
`Unsupported`. On `Denied` from the verified service, the relay exits. A new launch
must supply a valid credential. Preserve the service signing key across updates.
Replacing it requires relaunching each relay with the new public key. Until then,
the relay treats the service as unavailable.

The protocol number determines compatibility.
The version is informational and defaults to `Unknown`. Protocol 1 carries client
requests, client notifications and service replies with stdio framing. A service
must not initiate requests over this protocol. The service requires `initialize`
and negotiates only MCP revisions `2025-06-18` and `2025-11-25`.

When the service disappears, the relay fails pending calls and keeps stdio open. It
repeats only `initialize` and `notifications/initialized`, checking the negotiated revision
and capabilities before resuming. The new session needs a new label. The old session's
proposals can still be approved. Reusing an idempotency key in a new session creates
another proposal. Check the Audit Trail before submitting again.

## Ask

Ask lets a person question a database through an agent already installed on their Mac. The
service owns the conversation, its turns and the agent's process (`packages/service/src/ask/`).
The Ask tab calls `Host::ask_command` to open a conversation or change it. The window
keeps drafts and reading positions in memory. It uses the same pending requests as Queue
and reads each outcome and result by request ID, as in Audit Trail.

After a minute without mouse or keyboard in Ask, the window opens the oldest waiting request of
the open connection in Queue (`packages/app/src/absence.ts`). It decides on a snapshot it has just
read, and never twice for the same request. A hidden window reads nothing, except in Ask once that
minute is over. It then reads every two seconds at most, after a notice, and tells the host that
nobody is looking, so the host does not check the connections for it. The registry keeps the choice of the first tab.

```
 window ──ask──► native host ──private channel──► service ──stdio──► agent
                 checks the click,                 turns, sealed text
                 finds agents,                     tools ──► one MCP session per conversation
                 runs approved SQL                 queue and history, as for any agent
```

**One interface.** `agent.ts` says what Ask needs from an agent: start it closed, send one text,
read the reply, interrupt, close. `session.ts` holds the life of one process, the same for every agent.
`codex.ts` is the only file that knows `codex app-server`, and `claude.ts` the only one that knows the
Agent Client Protocol.
The rules every agent gets are in `rules.ts`.

**Finding the agents.** On the first look at Ask, once for each launch, the host starts the
login shell as for Before connecting and reads its environment between two random marks, in ten
seconds at most. It looks for `codex` and `claude` in that `PATH` and gives the service the paths
and the environment. An agent gets that environment whole, since a proxy or a sign-in can live
there. Claude is `claude` in Ask, and `claude-code` stays the one a person connects from the terminal.
An agent is `found`, `notFound`, `signedOut` or `unsupported`, which means too old. The last two come from its
start: no version number is read.

**The lock.** [Security](../SECURITY.md#desktop-app) describes it. It is checked at each start.
`evals/ask-lock.mjs` [checks it on a real agent](DEVELOPMENT.md#the-lock-of-ask).

**Claude's adapter.** Claude Code speaks to its own SDK, not a protocol of ours. The published adapter,
`@agentclientprotocol/claude-agent-acp`, translates. `bundle.mjs` makes one script of it and seals it
in `gatekeeper-service` as an asset. `child.ts` runs that script, and nothing of the service, when the
executable gets `claude-adapter` as its argument. The 230 MB copy of Claude Code that the SDK can bring
is left out for the whole repository (`ignoredOptionalDependencies` in `pnpm-workspace.yaml`).

```
 service ──stdio──► gatekeeper-service claude-adapter ──stdio──► the person's claude
    ▲                              ▲ 127.0.0.1, one key a session     │
    └────── mcp/message ───────────┴──────────── our tools ───────────┘
```

**Sending.** When a connection is missing, Send keeps the question in the
composer and opens the conversation. The first message creates no history
entry until the person sends again. The host checks window access before
enabling Schema access or granting a conversation.

**Suggestions.** On a new conversation screen with Schema access, the host uses the
permissions catalog to read visible table and column names without starting a saved
command. The service checks the destination and Schema access before starting an
agent, giving it names and saving the result. It starts with no tools and has one
minute to return three plain questions or none. It leaves its place to a Send.
The window checks the catalog again before showing the result. A keyed fingerprint
of the sorted names and destination binds the sealed questions to this connection.
It ignores column order and the choice of agent. Failed or interrupted attempts
wait 24 hours. A completed reply can carry one more question on its last line.
The service separates it from the answer when reading the message.

**Tools.** Each conversation has one ordinary MCP session on an in-memory transport. The service
fills in the connection. The session keeps its ID when the agent or the service starts again, so
the next process can read the requests of the one before. One delivery holds at most
40,000 characters of a result, in whole rows, and then says `truncated`.

**Turns.** A conversation runs one reply at a time. A request that waits ends the reply. When a
decision brings something the agent may read (a shared result, a failure, an unknown outcome or
the person's words), the service starts a reply that names the request. An expiry, a refusal
without words and a result that is not shared start nothing. `requests.told` keeps what the agent
knows: it is set when the agent reads the outcome, or when the reply about it ends. Several
decisions that wait give one reply. A service that stops in the middle leaves the decision for
the next one, for ten minutes. After a Stop, only a decision the person takes later starts a
reply, never Auto mode.

**Share this result** starts one reply immediately or returns busy without recording a share.
The prompt names only the request. The service records the time in `requests.policy_json.sharedAt`
with the new reply. This records when the result became available, even if the agent never reads it.
There is no pending delivery to resume after a restart.

| Bound | What happens past it |
| --- | --- |
| One line of 1 MiB from the agent | Its process ends, and the reply as `failed` |
| 256 KiB in one reply, 20 queries for one question | The reply ends as `tooLong` |
| Four agents | The one idle for longest leaves. If all reply, a question gets `busy` and a decision waits |
| Five minutes without a reply or an open request | The agent leaves. The next one gets the end of the conversation as text, 40,000 characters at most |
| Access withdrawn, revoked or a new destination | The reply stops and the agent leaves |

**Processes.** Each agent leads its own process group, under a small guard: the app's executable
with `--watch-agent`. The group ends when the agent leaves, or when the service lets go of the
guard's socket, even by crashing. An agent that ignores the end of its input for a second is killed.

**Conversations.** `conversations` holds the connection, the agent, the title and the sharing
switch. `messages` holds each text, sealed. Text is saved at each request, once a second while it
arrives, and at the end. A conversation stays until the person deletes it, and cannot be deleted
with an open request. Its requests stay in the Audit Trail.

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

## Who learns what, and how

Whoever changes something says so, and nothing more. The service writes one line on its private
channel after a change the host did not ask for. The host sends the window an empty event. An agent
that waits gets an empty signal. The other side then reads the state, with the checks it always
makes, so nobody can approve, run or recover anything from a notice.

An event is never the only way to learn something. The host, a visible window and a waiting agent
each look again after two seconds at most, whatever they were told, unless they are busy. A lost
notice costs that time, and two lost in a row cost it twice. It never gives a wrong answer. The host
tests lose a notice on purpose
(`a_request_wakes_the_host_and_a_lost_notice_only_delays_it`), and so do the window's
(`reads on its own clock when an event is lost`).

The clocks also limited what an agent could cost. Two limits replace them. The host leaves 50 ms
between two looks the service asks for, and a person's command does not wait for it. With a selected
model, it takes up to sixteen requests to check at once and gets one place back every 450 ms, whether
the others have answered or not.

Do not add a regular clock without the reason written beside it. A test counts those of the window
(`has one clock for the state`). The service has one, for expiry. The host has the look above, a
shorter one while an opening, a prompt or a retry is under way, and the renewal of its lease.

## The loop (non-blocking)

1. The agent calls `get_connection_info` with the exact connection label as
   `target`. After checking `databaseName` it prepares a query and calls
   `submit_query` with the same label and `databaseRef` as `database_ref`.
   The service enqueues the proposal and returns its `requestId` immediately.
2. The native host claims the proposal under a lease and shows it in the window.
3. The person approves or rejects it, or Auto mode approves an eligible read. On approval the
   host runs the statement through its driver.
4. The agent reads the outcome with `get_query_result(request_id)`, optionally waiting up to a
   bounded window.

Because submit and read are separate, an agent can keep several proposals in flight and
collect each result as its decision lands. Approval is **pre-execution**, on the SQL text.

When a decision, cancellation or expiry commits, the store wakes local tool calls
with an empty signal. Each call reads its own session again. A decision in another
session cannot end its wait. Calls also read again every two seconds. Disconnecting a call stops its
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
and saved results show released decisions for the exact revision only. A
return to the same database restores its history. Unknown revisions stay
separate. Removing the profile closes access to its history.

The host and service serialize a database switch with approval and dispatch.
A switch waits for sent work to settle. On success the service refuses every
unsent request on the old database and records the new activation in the same
transaction. The next child reports that activation before attaching, so a
lost reply cannot publish the wrong database. Affected relay sessions see a
notice after their usual tool result until they present a fresh reference.

The Audit Trail export uses the same visibility rule as the list. The service
counts decisions and distinct sessions over the selected local days. It keeps
ordering and grouping information for the file and reads each statement as it
writes the next chunk. The host releases its lock between chunks and replaces
the chosen file only after the service has finished. The window receives counts,
never file contents or a filesystem path.

## Compatibility

**Standalone app only.** Bundle the native relay and the shared service together.
A running relay can outlive a service update. From the first public release of the app on, keep
the previous minor's relay protocol
working on the next service. The service must support a new protocol before any relay
requires it. On rollback, restart incompatible relays with the matching bundle.

## Retention

The agent-facing technical audit records the lifecycle (decision, timestamps, SQL digest,
row count) with no raw SQL and no rows. Those events expire after 24 hours. Decided requests
remain indefinitely in the local store, including SQL, intent, state, timestamps, session
metadata and Auto mode records; the store itself refuses to delete a request
(`requests_keep`). Referenced sessions survive cleanup.

An approved result shared with the agent has two copies.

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
`results` table. Only the host can open this copy. A relay gets fixed failure
text and SQLSTATE when known. For a shared Ask failure, the primary message
can also enter `requests.result_json` for the same ten minutes as shared rows.
The detail stays in the sealed copy.

At dispatch the service freezes the Ask conversation's sharing choice in
`requests.withheld`. If sharing is off or uncertain, the host sends only the
sealed copy, status and counts. No agent copy is created. Reads, retries and
polls report a settled request. An unknown execution outcome stays explicit.

For a later share the host opens the saved rows or the primary message sealed separately
from the full note. The service checks the request against the conversation and the original
grant and revision. It keeps one bounded tool reply in memory for ten minutes from the click.
Only an authorized `get_query_result` in that conversation can receive it. Polls and submission
retries still report a settled request. Neither `withheld` nor `result_json` changes.
