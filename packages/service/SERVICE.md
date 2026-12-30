# Standalone service

The app starts `gatekeeper-service` beside its own executable with a private
duplex socket on descriptor 3. Its fixed entry point is `child.ts`.
The first frame supplies the launch identity, private directories, app
version, Ed25519 seed and the key that seals conversations. The host checks the
child PID, protocol, owner and pinned public key before attaching. The child
checks the version against the one embedded at build time. It has no
profile passwords. Its working directory is the private app root.

The bundled relay takes `--access` and a public local reference. A new
setup replaces any unused reference. It expires after 15 minutes. Only an
attachment from the verified bundled executable can turn the current choice
into a registration. Registration credentials and the signing seed stay in
the native credential store across launches. A revoked reference never
registers again. Client names and versions on the MCP connection are display
data. Anyone under the same account who can start this relay with the same
reference can use that access. This does not isolate applications or projects.

`startAppService` runs only when called. Give it canonical absolute paths to two
existing owner-only directories, an Ed25519 private key, the app version and a
dedicated duplex stream from the native host. Pass the expected native identity
as `launch` with three UUIDs. Keep `installationId` for the installation, change
`launchNonce` on each app launch and `childGeneration` on each service start.
The directories may be the same.
The host owns the lifetime of the service. Closing the stream stops it.
The host must also exclude ACLs granting other users access to either directory
or its contents. The service checks ownership and mode bits only.

`stateDir/app.sqlite` holds the queue and registration digests on one exclusive
SQLite connection. `socketDir/relay.sock` accepts authenticated relay streams.
`PRAGMA user_version` counts the schema steps applied to the file. Startup
applies the missing steps in one transaction. It refuses a file from an unknown
version, including one created before versions. It reads the version from the
file header before SQLite opens the file, so the refused file and its folder stay
unchanged. The exception is a file a crash left with a journal or WAL frames whose
newer state is the unsupported one: SQLite recovers it before the refusal, and
keeps its data.
Startup waits for migration, the first sweep and the private listener. A busy
store or socket fails startup immediately. Wait for the previous child to exit
before relaunching. Control EOF alone does not mean shutdown has finished.
After a crash, the launcher must verify ownership and exclude concurrent starts
before removing a stale socket. Never unlink a live or unidentified endpoint.

Each stream gets a new MCP session. Call `set_session_label` before proposing SQL.
A restart preserves registrations and drops unreferenced sessions. Sessions
referenced by history keep their attribution and cannot reconnect.

## Feedback

`propose_feedback` takes exactly `kind` (`Bug report`, `Feature idea` or `Feedback`),
a single-line `title` and a `description`. Both texts are required. The limits are
200 and 8,000 UTF-16 code units respectively. The service refuses leading or
trailing whitespace and hidden characters, including formatting characters
used in some emoji sequences. Use single spaces in the title. The description
allows indentation and at most one blank line between paragraphs.
No connection or grant is involved.
Each registration can propose three drafts in a rolling 24 hours across sessions.
The only reply field is `status`, one of `pending_review`, `invalid` or `rate_limited`.
Repeating an accepted proposal during those 24 hours returns `pending_review`
without adding a draft or using another slot, even after edits or removal.
There is no MCP operation to read a draft or check what happened to it.

## Targeted requests

Call `get_connection_info` with the exact connection label in `target` (up to
256 UTF-16 code units). Check `databaseName` before preparing a request.
Supply the returned `databaseRef` as `database_ref` alongside `target` on
`submit_query`, `get_schema` and `propose_permissions`. The reference is
opaque and belongs to this session, registration, connection, database
activation and grant. It grants no access. Missing or stale references
cannot create a ticket, permission proposal or access prompt.

`submit_query` also takes one `sql` statement and optional `intent` and
`idempotency_key`.
When PostgreSQL's grammar is available, the service checks statement
boundaries at submission. Several statements, or one whose boundaries depend
on a server setting, get the same refusal as an empty statement.
Without the grammar, several statements can reach review as one unknown
request. Even after confirmation, PostgreSQL's extended protocol rejects
the request before any statement runs.

Use the name followed by the tag and protection in parentheses, for example
`Billing`, `Billing (Prod)`, `Billing (Prod, read-only)` or `Billing (read-only)`.
Only a complete match selects a connection. A label with a suffix cannot match
another connection’s name or label. If the supplied name matches no
label, the service can return labels for that name already granted to this
registration. This refusal reserves no ticket or idempotency key.
A change of database, reconnection or change of access invalidates the old
reference. This includes a switch back to the same database. Affected
sessions receive a generic notice in a second text item on the next tool
reply. The first item keeps its usual format. The notice carries no database
name and continues until the session presents a fresh reference. There is
no push notification. Check the database again and prepare a new request.
Never reuse the old SQL, filters or permission proposals with a new reference.

The reservation and its `request_targets` row commit together. The row records
the installation, registration, original label, profile ID, destination revision
and generation for a match. The request keeps the same profile ID and revision,
and whether a grant released it. Only a released request can be claimed, and
only for its own destination. A retry in the same session must match the SQL,
label and stored binding, including the original `database_ref`. The same key
cannot move to another activation or be reused after a reconnect.
Only the user can arm a mode. The agent cannot supply an execution class.
If a reply is lost or `poll_results` reports failure, look up the original
ticket with `get_query_result` while authorized. On `execution_unknown`,
stop and ask the user to check the Audit Trail and the database. A lost
grant can hide a result without undoing a commit. An `idempotency_key` is
scoped to one session. Never resubmit after uncertainty or a reconnect.

The host runs the proposed SQL. A grant releases proposals for review. On a
connection with Auto mode enabled, eligible reads can run immediately.
Every change needs its own approval. Only INSERT and UPDATE classified as
writes fit Write mode. Other changes, including CREATE, require Destructive.
The user confirms an unparsed statement separately in the current mode.
When the grammar is unavailable, every statement is unknown. Each needs
both clicks. Auto mode approves nothing and the model receives no SQL.
Each session can have 32 open requests. Proposals expire after 15 minutes.
`poll_results` and `get_query_result` can wait up to 25 seconds. With 32 calls
already waiting in the session, further calls return immediately. Disconnecting
stops the wait. A poll returns every open ticket and the latest 200 decisions
from the last ten minutes. If `truncated` is true, use `get_query_result` for
older tickets. Agents can use `cancel_query` for pending or leased requests.
Approved rows are available for up to ten minutes, including on retries.
On rejection, `terminal.reason` contains the user's note, if any, or the
reason Gatekeeper refused a waiting request on a database switch. A
previously completed request can appear as `settled` without its result.
An unknown execution outcome still reports `execution_unknown`.
`terminal.gatekeeperWarnings` lists any messages from Gatekeeper. A warning
of `Database unavailable.` can hide an earlier outcome after access changes.
Never infer that a change did not run from this warning.
For a confirmed statement failure, `get_query_result` can include the
five-character PostgreSQL `sqlstate`. Server messages stay private for relays.

Internal Ask sessions expose only `set_session_label`, `submit_query`,
`poll_results`, `get_query_result`, `cancel_query` and `get_schema`.
They omit `target` and check the host's grant generation on every call.
Dispatch returns `withheld` for Ask. With sharing off the host sends counts
and status alongside the sealed copy. Reads report `settled` with
`shared: false` for both success and failure, except for `execution_unknown`.
With sharing on, the agent can read the primary database error message
for up to ten minutes. The detail stays sealed. A later share of one result is described under [Ask](#ask).

Use the exact connection label as `target` with `get_connection_info`
or `get_schema`. Only `get_connection_info` can request access.
The first returns the database, engine and default schema, with the saved
protection (`readOnly`) and the connection's current `mode` as they are at
delivery. Both describe the app's controls, never database privileges.
The second also requires Schema access for this destination. Filter with
an optional schema and up to 100 unqualified table names. Each call times
out after 25 seconds without stopping an authorized opening, so another
request can join it. If `get_connection_info` says it is still waiting, call it
again in the same session. A refusal ends the request. The session, grant generation, label and revision must
still match at delivery. No metadata survives a restart.

For inserts, a `required` column needs a value. An `automatic` column has a
default, an identity or a generated value. Both flags are omitted when false.
Default expressions stay in the database.

An enum column lists its type's labels in `enum.values`, in declaration order.
This includes arrays of enums and domains over enums. Any other column lists
there the values of its `CHECK`, or of its domain's, as text and in the order
written. The `CHECK` must be validated and list at least two constants for that
column alone, with `IN`, `= ANY (ARRAY[...])` or `=` joined by `OR`. Otherwise
the column has no `enum`. A partition, or a table that inherits from another,
gives only the values of its domains. The host sends the definitions in `checks`, and the
service keeps only their values. A list longer than 100 values has
`enum.incomplete` set to true. The response omits lists that
would displace tables and says how many in `hint`.

`propose_permissions` needs an existing grant to the exact connection
label. It accepts a reason and up to 50 proposed changes to table or column
settings. It never grants access or applies a change. Removing a grant drops
its pending proposals.

## Native control

Only the inherited stream accepts commands. The native peer is in-process in
tests. Send one JSON object per line (up to 21 MiB) with `owner`, `input` and
`ownerLease` (omit the lease only for the initial `attach`). Each
`owner` must match `launch` exactly. Read one reply per line, in order. A
rejected command returns `null`. An oversized line closes the channel.

Between two replies the service can write `{"changed":true}`, alone on its line. It means that
rows changed for another reason than a command of the host, or that a model answered. It says
nothing else: read the state again with the commands below. At most one is outstanding until the
next command, and a notice can be lost, so also read the state on a clock. Any other line without a
command is an error. Close the channel.

Send `attach` only after loading the complete directory. Check the echoed owner. No session or
other command is admitted until reconciliation commits. One native owner
covers all profiles. Echo the returned `ownerLease` on every command.
Renew with `maintain` before the 30-second deadline. It extends the owner's lease and those of
the listed requests in one transaction, with one timestamp, so that a sleep cannot end one
without the other. List every open review: a request left out loses its running check and, in
time, its lease. On wake, send `maintain` first. `null` means that the lease has expired. The
service refuses a repeat `attach` while the lease is live. If the lease has
expired, the same owner can repeat `attach` with its last lease and the full
directory.
This preserves live sessions and issues a new `ownerLease`. Discard commands
from the previous lease. Keep unconfirmed revocations and withdrawals for
retry as described below. On loss of the stream, start a new child with fresh
sessions.

Every successful `attach` releases all review leases, even on the same stream.
Drop open reviews and call `claim` again. Only the same live control stream can
resume settlement of a dispatched attempt after sleep. The first sweep on wake
allows one lease interval to reattach. The original grant must still apply.
The same attempt and SQL can settle once. A second dispatch is always refused.

Each profile supplies `profileId`, `destinationRevision` and `name`
(nonblank strings up to 200 UTF-16 code units) and optional `tag` (up to 16 characters), `schemaAccess`
(off by default) and `readOnly` (on when omitted). Changing only `tag` or `readOnly`
keeps the revision. IDs must be unique. The native
host must preserve both ID and revision across launches and child restarts.
The host includes the current `activation` UUID and the exact `revisions`
belonging to this saved connection. Omitting a profile or removing a
revision from the directory deletes the corresponding grants, pending
permission proposals and saved permission settings. Use a distinct revision
for each database. Change the saved destination revision on changes to
host, port, user, database, TLS, verified server name, CA and the
ordered Before connecting list with its wait choices. Keep it on rename
and reordering profiles. Serialize directory changes on the stream.

After verifying the new database, send `switchDatabase` with `expected`
set to the current activation and `profile` set to the new target.
A stale activation returns `null`. Work already sent for execution returns
`{"busy":true}`. Only `{}` confirms the switch. In the same transaction the
service rejects outstanding unsent proposals for that profile, resets its
mode to Read and records the activation. If the reply is lost, check
`lastActivation` in the next child's startup reply before sending `attach`.
`renewPreparation` takes the current destination and invalidates references
on reconnection without changing the database.

For a closed profile with commands, use `opening` to page through authorized
requests before launch. The reply contains no SQL. Each page marks its pending
tickets in the same transaction. Pass `opened: true` on claims for a route
with commands so later arrivals get the same protection. If the stream is
lost, the next child fails
those tickets on attach after expiry and reconciliation. Reattaching the
same stream after sleep preserves the native opening. Metadata calls are
ephemeral. The native owner shares one opening per profile and revision.
Wait for readiness before `claim` or `collect`. Send `end` on failure,
Cancel or Disconnect. This settles live pending and leased tickets, reserved
attempts that have not been sent and unanswered metadata for that revision.
A dispatched attempt keeps its own settlement path. A fresh authorized submission can open the same revision
again. No command, output or driver credential crosses the service channel.

| `input.command` | Other input fields | Reply |
| --- | --- | --- |
| `attach` | `profiles`, optional `agents` | `owner`, `ownerLease`, `deadline` (epoch ms) |
| `attention` | `ready` activation IDs for connections the host can claim | `count`, `alert`, `active` or `null` |
| `model` | `input` for `list`, `test`, `status`, `drop` or `clear` | Model declarations, test token, status or `{}` |
| `permissions` | `input` for `pending`, `get`, `save`, `correct`, `accept`, `reject`, `memory`, `forget`, `resume` or `undo` | Pending proposals, `revision` and `marks` for a destination, or `{}` after rejection |
| `autoMode` | Destination, `revision` of the model settings and `activation` (null to disarm) | `{}` |
| `mode` | Destination, `mode` (`read`, `write` or `destructive`) and optional `expected` generation | `mode` and a new `generation`, or `null` on a stale generation, an unknown profile or a raise on a protected one |
| `dismissSchema` | Destination | `{}` after dismissal, `null` for a stale destination |
| `setProfiles` | `profiles` (full replacement) | `{}` |
| `roster` | None | `sessions` with registration ID, session ID, version, label, active and seen timestamps, plus `drafts` and per-profile `modes` with `generation` and schema suggestion `offer` |
| `feedback` | `input.action` of `list` (optional `after`), `get`, `save` or `discard` by draft ID | `page` of summaries and `more`, one draft, or `{}` after a change |
| `grants` | Optional `after` and `retained` | `grants` with registration, profile, revision, generation and flags, optional `next` |
| `decide` | `generation`, `decision` (`allow`, `decline`, `withdraw` or `ensureWithdrawn`) | `{}` |
| `opening` | `profileId`, `destinationRevision`, optional `after` or `end` (`failed` or `cancelled`) | `pending`, `metadata`, optional `next` or `{}` after settlement |
| `claim` | `profileId`, `destinationRevision`, optional `opened` and `model` | Proposal, `verdict`, the current `mode` and `modeGeneration`, registration, generation, lease, deadline, `permissionPlan`, `revision`, `marks` and optional evaluation plan or `null` |
| `collect` | Optional `checking` list of up to four profile IDs in readiness checks | Destination, `batch` and `structure` or `{}` |
| `collected` | Destination, `batch` and `result` | `{}` or `null` for a stale batch |
| `maintain` | Up to 256 request, lease and attempt IDs | The owner's `deadline`, `deadlines` in order with `null` for each lost lease, and `reviews` with the verdicts that have come |
| `review` | Bound `action` | Evaluation status, reservation (including `routineCheck` and fresh `marks` for automatic reads), dispatch deadline, acknowledgment or `null` |
| `history` | `profileId`, `destinationRevision`, optional `before` cursor or `labelsFor` (up to 256 request IDs) | `page`, `more`, and optional `labelRevision` after a rename. With `labelsFor`, only session IDs and labels of released decisions on this profile |
| `audit` | Destination and `input.kind` of `days`, `count`, `file`, `next` or `stop` | Day summaries, totals, a file chunk, completion or `null` |
| `archive` | `profileId`, `destinationRevision`, `requestId`, optional `conversationId` to check eligibility for `shareResult` | Base64 sealed rows or database message, or `null` |

These three commands require the current destination and include only
released decisions for that revision. Switching back restores the history
of that database. Earlier records with no matching revision stay in the
store. For `audit`, `days` returns the latest
decision time and query and session counts per local day. Both `count`
and `file` take sorted, disjoint `ranges` of decision times in milliseconds
with exclusive ends. The host supplies the expected `queries`, `format`
(`md`, `csv` or `json`), the window's `locale` and `timeZone` for Markdown,
and a fresh `token` on `file`. Concatenate each
`data` reply, requesting `next` with that token until `done` is true.
Stop an interrupted export with `stop` and the token. Discard partial files.

Resolution carries at most 8 MiB of ordered fields and array rows, plus an
optional 9 MiB sealed copy encoded as base64. Only the archive reply allows
12 MiB of base64. Other control replies stay within 1 MiB. The service records
the number of rows the host retained after applying the cap (`sentCount`) and
any cut alongside the decision. History marks an unshared Ask outcome with
`shared: false`, even when sharing was on but sealing failed. After a later share
of one result, history returns `sharedAt` in milliseconds instead. An unknown total
stays unknown after the retained rows expire.

If the permission plan would take a claim over the reply limit, the
service sends the original proposal and marks with a null plan. It drops
the evaluation and automatic activation for that lease. The read requires
manual review and cannot contribute to Remember mode.

For `permissions`, send the full destination except on `pending`. Include
the current settings `revision` (initially null) on `save` and `accept`.
Send `changes` on `save` and the proposal `id` on `accept` or `reject`.
The host verifies the named targets in the catalog before applying any
edit or accepting the entire batch. It must not start a connection command
to display the catalog.

For a correction the host verifies the review reference and column, then
sends the request and lease IDs, revision and one column change. Only the
driver can report a resolved permission hold on automatic withdrawal.
A human decision may include an observation with the resolved columns and
settings revision. Rejection observations include only direct references.
For an approval, include the original `heldRevision` and only columns that
were both resolved in the hold and unchanged since. The host includes an
indirect column only for an editable data mark that held the read.
The service counts it inside the decision transaction.
The host pages local recommendations in groups of 128 by ID with `after`
on `pending` and `memory`. Agent batches appear only on the first page.
The `get` and `save` replies include `hasMemory` so the tables list can
show the history link when there are partial counts or mutes.
Use `mute` on rejection to suppress a recommendation. History actions
`forget`, `resume` and `undo` use the entry ID.

The model credential travels only over the inherited stream and to the
selected provider. The service keeps it in memory. A claim can plan a check
once. Send `evaluate` with the original binding. Table annotations are independent.
A passing check can approve a read for 30 seconds from the claim. For the local
model those 30 seconds start at `evaluate`, because the host first waits for the
model to load on the same lease. An `evaluate` more than 60 seconds after the claim
only informs the person. `active` in the `attention` reply is when an agent that
Auto mode covers last connected or called a tool. The host starts loading on it.
Before requesting automatic dispatch, the native driver must check
`routineCheck` and resolve the claim's `permissionPlan` against the
reservation's `marks` on the execution connection. If either check fails,
a reference is unresolved, a mark applies or the read names a view,
withdraw the attempt and show the hold for human review. The service rechecks the settings revision
at dispatch. Use `drop` with
lease IDs to release individual checks. Changing model settings requires
`clear`, which also disarms every connection. See the [read guarantees](../../docs/APP-READS.md).

The service checks the original SQL, live grant and approval inside the
reservation transaction. Automatic approval also requires an active delegation
with a passing decision on that lease.

The classifier's verdict (`read`, `write`, `destructive`, `unknown` or
`blocked`) is computed again at claim and at reservation, never taken from the
host. Only a read can be evaluated, approved automatically, held for Auto mode
or counted by Remember mode. Each connection starts in Read. `mode` raises it
on a profile saved with `readOnly: false`, or lowers it. The mode lives in
memory: a restart, every `attach`, an `opening` with `end`, a destination change
and any protection change return the connection to Read. Every change and
reset, Read included, gets a new `generation`.

| Verdict | Approval and mode | Bound `access` |
| --- | --- | --- |
| `read` | `approve` in any mode, or `auto` | `read` |
| `write` | `approve` in Write or Destructive | `write` |
| `destructive` | `approve` in Destructive | `destructive` |
| `unknown` | `approve` with `confirmed: true` | the current mode |
| `blocked` | none | none |

A change and every unknown statement need the approval to name
the current `modeGeneration`. The binding carries the verdict, the bound access
and that generation, and dispatch is refused once that generation is no longer current. A sent attempt still settles.
An approved resolution may include `affectedRows`, never for `read` access.
The request keeps its verdict, bound access and armed mode for history, and the
approval of an unknown statement records its confirmation. A withdrawal clears
the confirmation, bound access and armed mode. Keep the returned binding intact through
dispatch and resolution. A withdrawal is possible only before dispatch.
On approval or rejection, the optional `marks`, `check` and `heavy` fields
record the findings. They do not determine the verdict or authorize SQL.
During setup the host renews the lease to settle a known refusal even if the
proposal expires. The original expiry still prevents dispatch.
An interrupted dispatched attempt expires as `execution_unknown`. Never replay it.

Roster entries come from a live session's authenticated registration. Version
and label are display data. A closed or idle session disappears without
changing the grant or any outstanding request.

Read `grants` for permission prompts and profiles to open, up to 256 grants
at a time. Pass `next` as `after` until omitted.
Start each refresh from the first page to pick up concurrent changes.
A generation groups one registration's requests for the same installation,
profile and revision. Ask once when `allowed` is 0. Only that prompt accepts
an answer. Declining rejects this group. A new proposal may ask again.
When `allowed` and `pending` are both 1 the native host can open the
profile on demand, even after relaunch. No foreground selection is required.
Roster inactivity, disconnect and registration renewal preserve grants.
Use `retained: true` only for the owner to review or withdraw access, including
on inactive databases. An inactive grant cannot authorize a request.

Withdrawal, deletion or a changed revision rejects unsent work and prevents
delivery of metadata for the old grant. `policy_json.targetRejection` keeps the cause of an access
refusal for local history. An agent without access gets the same refusal for all targets.
A sent attempt can still settle for history. Agent reads,
polls and retries check the original generation at transport handoff. A new
grant never restores access to old results. Revoking a registration withdraws
all its grants in the same transaction before closing its streams. The
transport-only fixture in `transports.test.ts` uses `AccessRegistry` without
this queue transaction. Its revocation rules do not apply to `startAppService`.

## Access administration

These commands use the same envelope and owner. Keep a pending revocation
or withdrawal until acknowledged. A `null` reply never confirms removal.
After a lapse, reattach and retry the revocation by registration ID or use
`ensureWithdrawn` with the original generation. It also succeeds if the grant
has already been removed, even when another database is active. Access can
resume between reattachment and the removal transaction. Confirm removal
before reporting success.

| `command` | Other fields | Reply |
| --- | --- | --- |
| `register` | Optional `agent` with its `harness` and `project` names | `registrationId`, `secret` |
| `registerAsk` | `agent` | `registrationId` |
| `grantAsk` | `registrationId`, `conversationId`, destination and, to start a conversation, `share`. A retry after the first question can turn sharing off but cannot turn it back on. | `generation` or `null` |
| `ask` | `input` with an `action` | See [Ask](#ask) |
| `list` | None | `accesses` with each `registrationId` and `channel` |
| `renew` | `registrationId` | `secret` |
| `revoke` | `registrationId` | `{}` even if already absent |

Only a digest survives issuance or renewal. Renewal keeps the ID. Renewal and
revocation close every stream for that ID. A new registration gets a new ID.
Ask has no secret and can hold a grant only from the host. Registrations
saved for channels other than `relay` and `ask` remain visible to `list` and can be
revoked. They cannot authenticate or renew. Attaching the host drops their
grants and rejects unsent requests.

### Ask

`agents` and the names in `suggest` come from the host alone, never from the window. The host checks the person's click
before `send`, before `share` turns sharing on and before `shareResult`.

| `input.input.action` | Other fields | Reply |
| --- | --- | --- |
| `agents` | `paths` by agent (null when not found), `env`, `guard` (the command that runs an agent) | `{}` |
| `suggest` | Destination, `agent`, `tables` (each with `table` and `columns`), `checkOnly` to skip starting an agent | `questions`, the agent `preparing` them, or `{}` |
| `list` | `profileId`, optional `before` (`at` and `id` of the last one) | `agents` with their state, optional `preparing`, 100 `conversations`, newest first, and `more` |
| `open` | `conversationId`, optional `from` or `before` message ID | `conversation`, `messages` oldest first, and `more` when older ones are left |
| `requests` | `conversationId`, up to 64 `ids` | `requests` as in `history`, open ones included. Ask again for those that did not fit |
| `send` | `conversationId`, `registrationId`, `generation`, `text` | `{}`, or `busy` when a reply runs or four agents reply |
| `stop` | `conversationId` | `{}`. The reply ends as `stopped` |
| `rename` | `conversationId`, `title` | `{}` |
| `share` | `conversationId`, `share` | `{}`. It applies to every query not yet sent |
| `shareResult` | `conversationId`, `requestId`, `profileId`, `destinationRevision`, `result` supplied by the host | `{sharedAt}`, `{busy: true}` as for `send`, or `null` on refusal |
| `delete` | `conversationId` | `{}`, or `null` with an open request |

For a withheld request with its original grant and destination, the host sends the approved
result or `{status: "failed", error}` with only the primary database message. A new reply
names the request. Only that conversation can read it through `get_query_result`, for ten
minutes from `sharedAt`. The service keeps at most 40,000 characters in memory and marks
a cut with `truncated`. No copy goes to `result_json`.

A conversation has `agent`, `title` (or `question`, its first words, until it has one), `share`, `at`,
`waiting` (open requests), `replying` and `current` (false once the connection leads elsewhere).
The list also carries `lastQuestion`, the first 80 characters of the latest question, or null.
A message has `author`, `at`, `parts` and `end`. A part is a `text` or a `request` ID, in the order they
came. `parts` is null when the text no longer opens. `end` is null on a question and on a running
reply, whose `tool` names what the agent uses now. Otherwise it is `done`, `stopped`, `failed`, `limit`
(the agent's own usage limit), `tooLong`, `signedOut`, `unsupported` or `notClosed`.
A completed answer can include `next`, one suggested question.

When a conversation has more to read, the service writes `{"changed":"ask"}` on its own line, ten
times a second at most. The rules of `{"changed":true}` apply. The host passes it to the window
and reads nothing itself.
