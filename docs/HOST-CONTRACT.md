# Host contract

Gatekeeper's approval UI does not hold a database connection. It runs on top of a **host**:
the program that owns the connection, runs approved SQL, and provides storage and a few
services (clipboard, links, file save). Today the host is a database client plugin (Beekeeper
Studio). The contract below is what any other host has to provide.

The core is everything in `packages/plugin/src` outside `host/`: the queue, the review, the
risk gate, Auto mode, the load check, the audit trail. It never imports a host's SDK. It
imports `host` from `#host`, and each build selects one adapter.

Why it is shaped this way is in [ARCHITECTURE.md](ARCHITECTURE.md#the-host-seam).

## The contract is messages

The contract is a set of **operations** (a request, then one answer) and **events** (sent by
the host), all carrying JSON data. Nothing in it is a function, a class instance or an HTTP
response, so a host does not have to be TypeScript or live in the same page.

A host outside the page exchanges these messages over whatever transport it has (an IPC
bridge, a worker channel):

```
request       { "id": 12, "op": "execution.run", "params": { "attemptId": "a-7", "stoppable": true } }
answer        { "id": 12, "ok": true, "result": { "fields": [...], "rows": [...] } }
error         { "id": 12, "ok": false, "error": { "message": "...", "data": { ... } } }
event         { "event": "schema.changed", "payload": null }
cancellation  { "cancel": 12 }
```

`packages/plugin/src/host/contract.ts` is the TypeScript binding of the same thing: one method
per operation, taking `params` and resolving with `result`; a rejected promise is an error
answer; `host.on(event, handler)` subscribes to an event; an `AbortSignal` is a cancellation.
`HOST_OPS` and `HOST_EVENTS` in that file list every name, and the file fails to compile when
the lists and the interface differ.

No transport is implemented in the repository yet: both existing adapters run in the page.

## Rules a host must keep

1. **A statement runs only when two copies of it agree.** An approved request is executed by
   id, from the text the host itself received from the broker, and only if that text is
   identical to the one the core's gate classified and showed to the reviewer. Fixed reads
   (schema, catalog, read-only check, stop) are named operations, and the host builds their
   SQL.
2. **No broker operation gives the core the broker's address or token.** A host with a side
   the UI cannot read keeps both there. An adapter that lives in the page, like the two in
   this repository, cannot: its protected store is reachable from the same page.
3. **Secrets go to the host's protected store** (`storage.*` with `secret: true`). The host
   never returns a database credential through any operation.
4. **An answer the host cannot give is an error or the documented empty value**, never a guess.
   The core treats both as "unknown" and falls back to manual review.

## Operations

### Connection

| Operation | Params | Result |
|---|---|---|
| `connection.get` | none | `{ id, connectionName, databaseType, databaseName, defaultSchema?, readOnlyMode, hostKind?, profileId? }` |
| `connection.probeReadOnly` | none | `{ readOnly: { replica, sessionReadOnly }, version? }`, `{ error }`, or `null` when the engine has no check |

`id` identifies the connection for as long as it stays the same connection. It is a string or
a number, compared for strict equality: an armed access mode never carries over to another id.
`databaseType` is the engine name the core keys its SQL dialect on (`postgresql`, `mysql`,
`sqlite`, and so on). The core reads `connection.get` every few seconds to detect a switch.

`hostKind` and `profileId` keep a queue and its history apart: the core and the server key
both on the connection's name, engine and database, and either field adds two more segments.
A host whose connections can share those three names with another host's sends a `hostKind`
(`^[a-z0-9][a-z0-9-]{0,31}$`); a host with profiles sends a `profileId` (1 to 128 printable
ASCII characters, no space). Both are opaque and carry no connection detail. The server
refuses a malformed one rather than dropping it. Without either, a key keeps the bytes of
every key stored before them.

### Executing an approved request

| Operation | Params | Result |
|---|---|---|
| `execution.commit` | `{ requestId, leaseId, sql, access?, approval?, sensitivity?, heavy? }` | `{ ok: true, attemptId }` or `{ ok: false }` |
| `execution.run` | `{ attemptId, stoppable }` | `{ fields: [{ name }], rows: [{ column: value }], affectedRows?, truncated? }` |
| `execution.withdraw` | `{ attemptId }` | `boolean` |
| `execution.stop` | `{ attemptId }` | `{ kind: "sent" }`, `{ kind: "notFound" }` or `{ kind: "error", message }` |

The sequence is: the core's gate approves, `commit`, the core checks once more that nothing
changed (connection, lease, access mode, Auto mode), then `run`, or `withdraw` if that check
failed.

- `commit` records the decision with the broker and reserves an **attempt** on the request's
  text. `sql` is the text the core's gate classified; the host never runs it, it compares it
  with its own copy. It answers `{ ok: false }`, and contacts nobody, when the host holds no
  text for that request (never received, already run, or dropped after its deadline) or when
  the two texts differ. The comparison is made once, here,
  against the text of the latest delivery; the attempt then holds that text. The broker issues
  the `attemptId` with the reservation, and the lease deadline as it stands.
- `run` refuses, before it consumes or sends anything, once the attempt's deadline has passed:
  the request's lease deadline, moved by every renewal the broker acknowledged under that
  lease, never past the proposal's expiry. It reads the clock once the statement is built,
  right before handing it to the host's driver: that hand-off is the boundary it guarantees,
  not the moment the database runs it. Otherwise it consumes the attempt before it sends
  anything, so an attempt runs at most once. It rejects with the database's own error message
  when the statement fails.
- `withdraw` revokes the attempt first, then tells the broker, naming the attempt. A refused
  withdrawal leaves nothing runnable.
- `stop` asks the database to cancel the statement of a running attempt. For an attempt that
  is not running it answers `notFound` and sends nothing.
- `access` (`read`, `write` or `destructive`) is the highest class the request may carry: the
  class the core's gate computed, or `destructive` for a statement no parser read that the
  human confirmed. A host that enforces access itself treats it as an upper bound and refuses
  above what it allows. A host that reserves through the broker passes it on: the broker
  reserves an automatic approval only for `read`, and, when the host declares nothing, only
  while the reported mode is Read.
- `stoppable` tells the host whether the core will offer Stop for this run, so a host that
  must prepare a statement to make it stoppable does so only then.
- `truncated: true` says the host stopped reading at its own cap: `rows` is a prefix, at least
  one more row existed, and the total is unknown. The core then reports no row count to the
  agent or the history, and tells the human the total is unknown; it never takes the length
  of `rows` for the total. Absent or false, `rows` is the whole result. Before a host may set
  it, every server process that shares the store runs this version or later, the agents'
  MCP-only sessions included, and none is downgraded before the agents' copies of cut results
  are purged (about ten minutes after their decision). An older process takes the length of the
  rows for the total: in the result it serves its agent, and in the record its purge writes,
  where the false total stays for good.

### Fixed reads

| Operation | Params | Result |
|---|---|---|
| `schema.schemas` | none | `string[]` |
| `schema.tables` | `{ schema? }` | `[{ name, schema? }]` |
| `schema.columns` | `{ table, schema? }` | `[{ name, type }]` |
| `schema.primaryKeys` | `{ table, schema? }` | `[{ columnName, position }]` |
| `schema.outgoingKeys` | `{ table, schema? }` | `[{ fromColumn, toTable, toSchema, toColumn }]`, columns as a string or a list |
| `schema.indexes` | `{ table, schema? }` | `[{ columns: [{ name }], unique, primary }]` |
| `catalog.searchPathSafe` | none | `boolean`; an error when the read fails |
| `catalog.loadStats` | `{ relations: [{ schema, table }] }` | one `{ schema, rows, kind?, rls }` per relation, or `null` |
| `catalog.describe` | `{ relations, operators, functions, types }` | catalog rows, or `null` when the request cannot be described |

A host that cannot list indexes rejects `schema.indexes`; the load check then treats the
indexes as unknown.

`catalog.*` serve the load check and Auto mode and exist for PostgreSQL only. They stay three
operations because the core re-checks, between two of them, that the proposal is still the
one being decided. `catalog.describe` returns the rows of the reference query in
`packages/plugin/src/sql/pg/catalog.ts`, which the core validates field by field; a host that
is not TypeScript ports that query.

### Broker

The host carries the dialogue with the Gatekeeper server. The host knows the server's address
and adds the token to every authenticated request. Five operations differ. `broker.paired` and
`broker.clearToken` only read and clear the host's stored token. `broker.probe` and
`broker.exchange` call routes that take no token, since they run before pairing.
`broker.openPairingPage` opens the server's pairing page in a browser window, as a plain
navigation with no token: the page is not readable by a cross-origin request.

| Operation | Purpose |
|---|---|
| `broker.probe` | is a server listening |
| `broker.paired`, `broker.exchange`, `broker.clearToken`, `broker.openPairingPage` | pairing: is a token stored, trade a code for one, forget it, open the page that shows the code |
| `broker.pending` | claim the next proposal; answers `{ status, serverIdentity, proposal?, unreadable?, generation?, standby? }` |
| `broker.inflight` | proposals this host still holds a lease on |
| `broker.renew` | extend a lease |
| `broker.result` | post an outcome |
| `broker.sessions`, `broker.activity`, `broker.resultArchive` | connected agents, the audit trail, the kept rows of one request |
| `broker.postConnection`, `broker.postSchema`, `broker.touchSchema` | publish the connection context and the schema |
| `broker.evaluate`, `broker.checkEvaluator` | Auto mode's evaluator relay; `evaluate` can be cancelled and its error carries the diagnostic in `error.data` |

The two routes that reserve and release an execution are not here: only `execution.commit` and
`execution.withdraw` reach them. A host that needs no pairing answers `broker.paired` with
`true`: with `BrokerClient`, it stores its token in its protected store, under the client's
token key, before the core starts.

One host at a time claims, executes and reports its connection: the one that holds the
server's **host lease** ([details](ARCHITECTURE.md#one-active-host)). The host's client does
this below the operations:

- It names its host on every authenticated request, with an id it creates once per
  installation and keeps in its plain storage, so a reload or a second tab is the same host.
- Before the first call only the holder may make, it asks for the lease, carrying the last
  connection reported through `broker.postConnection` and a display name: the name the agent
  is told approval happens in. The server keeps that connection only when it hands the lease
  over, so once the call grants a generation the client posts the connection under it before
  it returns, ahead of the first claim. It keeps the generation only once that post is
  accepted: a refused post is the answer to the call that needed the lease, and a failed one
  leaves no generation, so the next call leases and posts again. The core therefore reports
  the connection before it polls.
- `broker.pending` answers `standby` while another host holds the lease; the core then drops
  what it cannot finish, disarms, and keeps polling. When only requests no host holds any more
  stand in the way, it answers like an empty poll instead. It answers a `generation` with every 200
  or 204: the first one under a generation starts the queue (live cards, connection, schema),
  and another one than before means another host held the lease meanwhile.
- `broker.postSchema` takes the generation the collection started under, and drops the post
  when the lease changed hands since.
- A host that needs no pairing says so on its requests (`X-Gatekeeper-Pairing: none`), so its
  presence does not withhold the pairing code from a host that does. `BrokerClient` sends it
  when the host creates it with `pairing: "none"`, which only the host's own code sets; such a
  client never pairs by code: `broker.exchange` answers a failure without any request and
  `broker.openPairingPage` opens nothing.

In this version the broker operations are not message-shaped yet. Their binding is the HTTP
client's own methods (`BrokerClient` in `packages/plugin/src/net/broker.ts`), with positional
arguments, and that file is their reference for params and results. A message host maps each
method's arguments to `params` in order. `broker.evaluate` fails with an error that carries
the evaluator's diagnostic as `failure` (`{ stage, status? }`), which is `error.data` on the
wire.

### Storage and services

| Operation | Params | Notes |
|---|---|---|
| `storage.get` | `{ key, secret? }` | the stored JSON value, or `null` |
| `storage.set` | `{ key, value, secret? }` | `secret` selects the host's protected store |
| `clipboard.writeText` | `{ text }` | |
| `openExternal` | `{ url }` | opens a page in a browser |
| `saveFile` | `{ data, fileName, encoding?, filters? }` | the host shows its save dialog |
| `setTitle` | `{ title }` | the tab or window title |
| `log.error` | a message | the host's own log |
| `theme.get` | none | `{ css }`: custom properties applied to `:root`, may be empty |
| `broadcast.post` | `{ message }` | to the other UI instances of the same host |

### Events

| Event | Payload | When |
|---|---|---|
| `schema.changed` | none | tables changed on the connection |
| `theme.changed` | `{ css }` | the host's theme changed |
| `broadcast.message` | `{ message }` | another UI instance posted a message |

## Adapters in this repository

| Adapter | File | Role |
|---|---|---|
| Database client plugin | `packages/plugin/src/host/beekeeper.ts` | the shipped plugin; the only module that imports the client's SDK |
| Fixture preview | `packages/plugin/preview/host.ts` | answers from synthetic data, for UI work |

`packages/plugin/package.json` maps `#host` to the shipped adapter; the preview build aliases
it to the fixture adapter.

`packages/plugin/src/host/execution.ts` holds the bookkeeping of the execution operations,
shared by every TypeScript host: the text each request was delivered with, the deadline as
renewals move it, single use and withdrawal (`reservedExecution`). A host supplies only a
**runner**, which gets each attempt's id, request id, text, deadline and `stoppable`:

- `prepare(attempt)` builds the statement and returns its hand-off, both synchronously. The
  bookkeeping then reads the clock, consumes the attempt and calls the hand-off at once, which
  gives the statement to the driver before it returns, or to a process that checks `deadline`
  again where it dispatches.
- `stop({ attemptId })` cancels a running attempt, or answers `notFound`.

`packages/plugin/src/host/sql.ts` holds the runner and the catalog operations of a host that
can only run SQL (stop by tagged statement), which both adapters use.

The demo on the marketing site (`landing/public/plugin-demo/`) is not an adapter: it is a
compiled build of the shipped adapter over an in-page stand-in for the client's SDK.

`packages/executor` is not an adapter either: it is a reference executor for PostgreSQL, for a
host that holds the connection itself, and the conformance suite another executor runs. It
would sit behind `execution.run` and `execution.stop` as a runner
([The reference executor](EXECUTOR.md#composing-it-with-the-host-contract)). No adapter uses it
yet.

`packages/plugin/src/host/host.test.ts` checks that both adapters serve every name in
`HOST_OPS`, and pins the execution rules above. `packages/plugin/src/host/execution.test.ts`
runs one bookkeeping suite (delivery, renewal, deadline, single use, withdrawal) against the
shipped adapter and against a small host on the reference executor.

## Known limits of this version

- **The rule for offering Stop lives in the core** (`sql/stop.ts`: engine, minimum server
  version, a read-only connection that refuses the cancel statement). The host only receives
  `stoppable`. It moves to the host once a host owns the server version and the access facts.
- **An attempt is bound to its request, its lease and its reservation, not to a connection.**
  The broker issues it, and a result or a withdrawal settles nothing under another attempt.
  The core's check between `commit` and `run` covers a connection switch. The guarantee holds
  for a host with one executor that holds the attempt exclusively, to consume or to withdraw:
  a host that hands it to another process gives that process this exclusive right, since the
  broker does not arbitrate between two holders of one attempt.
- **The deadlines read one wall clock.** The host and the server compare absolute times; a
  clock that steps backwards after a hand-over can make a stale host's deadline look live
  again, as it can for the core's own check.
- **A host kind is not an installation.** Two installations of one host kind, with the same
  profile id (or none) and the same name, engine and database, share a scope key, so a queue
  and a history.
- **One host approves at a time.** A second host waits on standby until the first one's lease
  and request leases end: no take-over, no release before that, no way for an agent to target
  a host. Two tabs or windows of one installation are one host: the tab election, not the
  server, chooses between them.
- **The broker operations take positional arguments**, as described above; every other
  operation takes one `params` object.
- **Rows are keyed by column name**, so two result columns with the same name collapse into
  one. Cells are whatever the host's driver returns; a message host sends JSON values.
- **Pairing failures are display text** (`broker.exchange`), because one of them is the
  server's own message.
- **A host that needs no pairing has no recovery path in the core.** With no stored token at
  start, or after a 401 (which also clears the stored token), the core shows the pairing
  screen, where such a client refuses to pair. The host provides a valid token again and the
  page reloads.
- **The history does not record that a host cut a result.** Its entry keeps no row count; once
  the kept rows are gone or cannot be opened, it says the rows are not available, without the
  note that the total is unknown.
- **The runner does not receive `access`.** A runner on the reference executor runs reads only;
  a runner that can write needs the class the gate declared.
- **The access mode is armed in the core.** `access` lets a host enforce it, but no operation
  arms a mode on the host side.
- **Two things bypass the host**: the release lookup (a direct request to the public GitHub
  API) and the Web Crypto availability check.
