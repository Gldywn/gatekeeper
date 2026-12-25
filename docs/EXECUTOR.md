# The reference executor

`packages/executor` runs one approved read on PostgreSQL for a host that holds the database
connection itself, and ships the conformance suite any other executor must pass. It is an
internal, unpublished package: nothing shipped imports it.

The executor sits on the privileged side of a host, never on the side a UI can reach.

## Native reads

The desktop app has a separate implementation in `packages/app/src-tauri`.
Only the Cargo example `conformance` accepts raw statements. The native parent
starts a process with a private socket pair for each run. After a read-only
transaction opens, the child waits for permission to hand the
unchanged statement to libpq. Single-row mode counts text bytes before copying
each cell. The first excess row triggers a cancel before the session closes without draining it.
The conformance adapter keeps SQLSTATE but suppresses server text. The app alone
receives the primary message and detail on its private pipe, capped at 16 KiB each.
It seals them for the person's history alongside the code. A read-only
transaction cannot prevent external effects of functions. Use least privilege.

The parent consumes valid attempt IDs once. It checks both deadlines before
dispatch, samples resident memory against 256 MiB and kills a stalled child.
A lost child after permission to send leaves the attempt uncertain. A stop in
setup closes the session. After handoff, the child uses libpq's cancel handle
for this session only. A sent cancel does not confirm that the statement stopped.

## Native changes

The native executor also runs a change the app's service bound to `write` or `destructive`.
The contract's `run` never accepts one: the host calls a separate entry point, and the
child starts with its own argument, so a read child cannot open a writable transaction.

The session keeps the read-only startup default and opens `BEGIN TRANSACTION READ WRITE`
with the same timeouts and `WITH HOLD` cursor. Before dispatch, `session_user` and
`current_user` must both match the user saved for changes, or the login when
no other user was saved. The statement goes out once through the
extended protocol. Rows past the caps are drained, not kept, so the statement completes
and its total is known. Before it asks to commit, the child finalizes the receipt (fields,
counts and cut) within the byte limit, measured as JSON the way the host measures it, and
keeps at most 10,000 rows. If even a receipt without rows cannot fit, it rolls back instead.
The child then asks the parent for leave to commit. Under the stop
lock, any stop requested before that point makes the parent require a rollback. After leave,
a stop answers `committing`. The child sends `COMMIT` and reports success only on
PostgreSQL's `COMMIT` tag with the session back to idle.

A statement error, a rejected commit with severity `ERROR`, or a confirmed `ROLLBACK`
is a known failure (`rolledBack` marks the last two). A lost connection, a commit that
never answers or a fatal error during the commit is uncertain: the host records
`execution_unknown`. If the approved statement is itself `COMMIT` or `ROLLBACK`, it ends
the transaction and the executor sends no second commit. `affectedRows` counts the rows
an `INSERT`, `UPDATE`, `DELETE` or `MERGE` changed, never what a modifying CTE under an
outer `SELECT`, a trigger or a cascade did.

The example needs the [service Node distribution](DEVELOPMENT.md#mac-app) for TLS roots,
including on Linux. CI builds it with `cargo build --locked --manifest-path packages/app/src-tauri/Cargo.toml --example conformance`.
On Linux, `GATEKEEPER_TEST_NATIVE=1` adds the libpq adapter to the same authenticated
fixture as the reference suite. On macOS, the native test files exercise TLS,
wire messages, result limits and cancellation against private loopback peers.

The native executor also accepts `require`. It uses libpq's `sslmode=require`
without a root file and ignores **Server name**. Both `require` and `verify-full`
refuse a server that declines TLS and send cancellation requests over TLS.
Only `verify-full` checks the server's identity.

## The contract

`src/contract.ts` holds the types; every value is plain JSON, so an executor in another
process or another language can serve the same calls behind an adapter.

| Call | Params | Result |
|---|---|---|
| `run` | `{ attemptId, sql, access: "read", deadline, timeoutMs, maxRows, maxBytes }` | `{ ok: true, fields: [{ name, typeOid }], rows: [[cell]], truncated }` or `{ ok: false, kind, message, code?, dispatched }` |
| `cancel` | `{ attemptId }` | `{ kind: "sent" }`, `{ kind: "notFound" }` or `{ kind: "error", message }` |
| `close` | none | resolves once every run and cancel transport has settled |

- `run` resolves for every expected failure and never rejects.
- **Cells** are PostgreSQL's text output, by position: two columns with one name both stay.
  `null` is SQL NULL, `""` an empty string. Type OIDs are unsigned 32-bit numbers.
- **`dispatched`** is true from the moment the executor hands the approved statement to its
  driver, whatever happens next: the statement may have reached the server. An executor in
  another process decides it in the process that owns the connection, never in a wrapper that
  only forwarded the request.
- **`code`** is the SQLSTATE of the server's error when it sent one, with one exception: a run
  that fails because the server switched to another client encoding carries none. With a code,
  `message` is the server's text, except where the executor names what it did: `cancelled`,
  `timeout`, and a run cut off by `close()`, which answers `connection` with the executor's
  closed text. Every other message is the executor's own fixed text, never the runtime's,
  which names addresses and certificates. A host applies its own redaction above it.
- **Kinds** name what the executor did, not what caused an interruption:

| Kind | When |
|---|---|
| `refused` | The request is invalid, the attempt was already used, the deadline passed before dispatch, or the executor is closed. Nothing was dispatched. |
| `connection` | Connecting, TLS, authentication or the opening of the transaction failed (with `dispatched: false`), or after dispatch: the session was lost, the executor closed, the server ended the session with an error (its SQLSTATE in `code`), switched to another client encoding, or answered without completing the statement exactly once. |
| `cancelled` | A stop was applied to this attempt and the run did not complete: during setup (`dispatched: false`), or a cancel request was sent and the statement then ended with SQLSTATE 57014 or the executor's guard. |
| `timeout` | The statement ended with SQLSTATE 57014, or the executor's guard fired, with no stop applied. An interruption from elsewhere, such as an operator cancelling the backend, reads as `timeout`. |
| `database` | The server refused the statement with any other SQLSTATE. |

A statement that completed answers `ok`, even when a stop arrived meanwhile. Once the statement
has settled, nothing that happens during cleanup changes the outcome.

**`cancel`** answers `sent` when a stop was applied: during setup the run is stopped before
dispatch; after dispatch the write of a cancel request completed locally, which does not mean
the server received it. The server never confirms a cancel request either, so `sent` does not
claim the statement stopped. `notFound` means no approved
statement of that attempt is running: unknown, finished, or already in cleanup. `error` means
the cancel connection failed. Both executors close the session if the statement has
not answered three seconds after the first Stop. The outcome is unknown. One cancel is in
flight per attempt at a time: a second call made meanwhile joins it and gets its answer.

## One run

1. **Before anything is sent**, the request is validated (`sql` non-empty, well-formed
   Unicode, no NUL; `access` exactly `read`; integer bounds), then the attempt id is claimed.
   A request that fails validation claims nothing. Ids are kept for the life of the executor
   instance, so an attempt runs at most once there; across instances, the host stays the
   single owner of an attempt.
2. **A new session** per run, never reused, never pooled.
3. **The transaction** opens with `BEGIN TRANSACTION READ ONLY`. A positive
   `timeoutMs` sets a local limit only if the server allows more time.
4. **One synchronous step** checks the stop mark, the closed state and the deadline, then
   hands the approved text to the driver through the extended protocol, unchanged. Nothing
   can slip in between the check and the hand-off.
5. **The statement settles**: all its rows, a cap reached, or an error.
6. **Cleanup**: an awaited `ROLLBACK`, then the session is closed and the run waits for the
  socket to close. A cap, the guard or `close()` request cancellation of a running
  statement before destroying the socket.

**Invariant:** the approved statement is the last statement that can have an effect. After it
the executor sends only `ROLLBACK` and the protocol's Terminate. That is why a statement such
as `COMMIT` or `SET TRANSACTION READ WRITE` sent as the approved text gains nothing; a future
write path must keep it.

The `deadline` is a number taken when `run` is called. A renewal during setup is not seen, so
the executor can refuse earlier than the host would, never later.

## Who enforces what

| Guarantee | Enforced by |
|---|---|
| Writes to table data, DDL, `nextval`, `SELECT ... FOR UPDATE`, a write inside a function call | PostgreSQL, through the read-only transaction (SQLSTATE 25006) |
| One statement per run | PostgreSQL: the extended protocol refuses a second statement (42601) |
| Notifications from `NOTIFY` | PostgreSQL delivers them only when a transaction commits; every run rolls back |
| Single use of an attempt, no dispatch after its deadline, caps, the connection settings below | The executor |
| The approval, the reservation, that the text is the one the gate classified, lease renewals, offering Stop | The privileged caller (the host) |
| Maintenance commands, effects outside the transaction | The gate above, and the database role's rights |

A read-only transaction lets some maintenance commands run: `ANALYZE`, and `CLUSTER` or
`REINDEX` on a table. Part of what they change, such as the planner's statistics and estimates
for the table, is not undone by the rollback, and they lock the table while they run. The
risk classifier (`packages/sql/src/classify.ts`) never classifies these commands as reads, so they reach the executor only through
a host that skips it; then the role's rights decide whether they run.

A read-only transaction does not sandbox functions either. Depending on the role, a statement can
still act outside the transaction: on another server through `dblink` or a foreign table, by
signalling other backends of the same role, on server-side files, or through a prepared
transaction where the server enables them (`PREPARE TRANSACTION` detaches the transaction from
the session). It can hold locks, session advisory locks included, for as long as the run
lasts. Use a dedicated login with only the table and routine rights it needs,
including inherited and `PUBLIC` rights, and no path through privileged routines.
PostgreSQL allows a statement to switch to roles available to the login.
The executor keeps no list of function names.

## Connection settings

The executor is created with `{ host, port, database, user, password, tls, connectTimeoutMs,
applicationName? }`, validated and copied once; a bad value throws. No connection string.

- **The environment cannot change the connection a run uses.** The driver reads `PG*`
  variables and a password file for any value left empty, so every value it receives is set:
  the password as a function (an empty password stays possible), TLS on or off explicitly,
  `options` set to `-c default_transaction_read_only=on -c
  idle_in_transaction_session_timeout=5000`, `replication` set to `false`, an
  application name (`gatekeeper` by default). The driver's own client module is loaded
  directly, so `NODE_PG_FORCE_NATIVE` cannot swap in the native driver. Some variables are
  still read, into values the session never uses.
- **`pg.defaults` is process-wide.** Code in the same process that changes it (its `binary`
  flag, for one) changes this executor's sessions. The host's process is trusted with that.
  The executor clears the driver's inherited `query_timeout` on its own client.
- **TLS** in the reference executor has two modes. `disable`, or `verify-full`: the CA you pass, or else the runtime's
  bundled roots, never the operating system's store and never what `NODE_EXTRA_CA_CERTS`
  adds; `rejectUnauthorized` always on; a DNS name is sent as SNI and checked, an IP address
  is checked against the certificate's IP entries with no SNI. A server that declines TLS is
  refused, never used in plaintext. `disable` is for loopback or a trusted link: a peer on the
  path can ask for the password in the clear, and reads and can change the whole session.
  Which mode a given host may use is the host's policy.
- **The host is a DNS name or an IP address.** A Unix-socket path is refused.
- **A proxy in front of the server.** A pooler that refuses the `options` or `replication`
  startup values fails the connection visibly. A transaction-pooling proxy breaks the
  one-session-per-run assumption and is outside these guarantees.

## Results and caps

- `maxRows` and `maxBytes` stop the run at the first row that would go past either cap: the
  rows before it are kept and `truncated` is true. Exactly `maxRows` rows is a complete result.
  `maxBytes` counts the UTF-8 bytes of kept cells; NULL counts nothing.
- The caps bound what is kept, not memory or bytes on the wire: the driver reads a whole row
  before the executor sees it, so one very large row is read whole. The memory bound belongs to
  the process the executor runs in (see below).
- After a cap, nothing the server sends next is used in the outcome: a later row, error or
  change of the client encoding goes unseen. The driver may still finish decoding data it had
  already received.
- The driver decodes UTF-8 whatever the server reports. A run whose session reports another
  client encoding fails (`connection`), since its text could be garbled.

## Run it in its own process

The driver decodes the server's messages inside its socket handler, where the executor cannot
catch a failure. A server that asks for an authentication method the driver does not know
(GSS or SSPI, as a Kerberos setup does), or a malformed message from a compromised server or
from the network path when TLS is off, can end or freeze the process. One very large row is
also read whole before any cap applies. So a host runs the executor in its own process, with
its own memory limit and a watchdog: a crash or a freeze then costs that process and reads as
a failed connection. A crash or a freeze after the host forwarded the request reads as
`dispatched: true`: the statement may have reached the server. That wrapper belongs to the
host, not to this package.

## Stop and timeouts

- **Server side:** zero leaves `statement_timeout` untouched. A positive `timeoutMs`
  can shorten the server's limit or set one if the server has none.
- **Idle in the transaction:** every session starts with `idle_in_transaction_session_timeout`
  at 5 seconds. It bounds the time between two commands of a run: a link lost between them no
  longer leaves the transaction, its snapshot and its locks open on the server, and a host
  stalled longer than that between two commands loses the run as a failed connection. It does
  not end a backend blocked while sending a large result to a peer that is gone; only the
  server's TCP settings (`tcp_user_timeout`) bound that. It is set at startup, not in the
  transaction, because a value set with `SET LOCAL` is undone when the transaction aborts, as
  it does after an interruption. A pooler that drops startup options drops this limit too.
- **Client side:** for a positive timeout the reference executor uses one guard per run, from the call to the end of cleanup, of
  `connectTimeoutMs + timeoutMs` plus a fixed margin, clamped to the largest delay a Node timer
  accepts. It covers a server that never answers. The connect itself is bounded by
  `connectTimeoutMs`. With zero both executors remove the running deadline at dispatch.
  Setup, cancellation and cleanup stay bounded and TCP keepalives check for a lost peer.
- **Cancel** sends PostgreSQL's cancel request on a new connection to the address and port the
  run's session actually reached, never resolving the name again. Under `verify-full` it
  negotiates TLS first, with the same trusted roots and the same identity check as the run,
  accepts exactly one `S` byte in answer, and writes the request only on an authorized TLS
  socket. The stop counts only once the operating system accepted that write; an interruption
  seen meanwhile waits for it before being named. Every wait of the cancel (the connection,
  the answer, the handshake, the write) ends within two seconds or `connectTimeoutMs`, whichever
  comes first, or as soon as its socket
  fails or closes. After a sent cancel the run keeps its session, reads the server's answer
  and rolls back as usual.
- **Disconnection.** Both executors request cancellation before abandoning a running
  statement. The native child also cancels on loss of its parent. PostgreSQL 14 and
  later check the connection every two seconds where supported. A savepoint
  isolates a server refusal of this transaction-local setting. If cancellation
  fails and a tunnel hides the disconnect, the backend may keep working until
  the network fails or a server limit fires. Session advisory locks are released when the backend exits. On the
  usual path the run answers after the server acknowledged the `ROLLBACK` and closed the
  session.

## Tests

```
pnpm --filter @gatekeeper/executor test
```

- `src/pg.test.ts` needs no database. It runs the executor against a fake peer on loopback
  (`src/fake-peer.ts`) and checks what reaches the wire: every message in order, the startup
  values and password, the TLS identity checks, the cancel request inside TLS with the
  session's own key, a stop or an expiry during setup with no statement sent, a cap that stops
  the run while the server is still sending, the timers, the encoding check, cleanup failures.
  A child process (`src/env-probe.ts`) runs with a hostile environment, a password file and
  `NODE_EXTRA_CA_CERTS` set. The test certificates are generated at run time with the
  `openssl` command line, which must be installed.
- `src/conformance.ts` is the suite, run against the reference executor by
  `src/pg.conformance.test.ts`. It needs a PostgreSQL seeded with the current
  SQL files under `test-db/postgres/`, including `02-permissions.sql` for the native view
  and partition checks. It reports as skipped unless `GATEKEEPER_TEST_PG_PORT` is
  set (host `127.0.0.1`, `gatekeeper_test` as database, user and password). With the test
  databases of [Development](DEVELOPMENT.md) up: `GATEKEEPER_TEST_PG_PORT=54329 pnpm --filter
  @gatekeeper/executor test`. A test volume created before the latest seed change needs a
  fresh one (`pnpm db:down -- -v`, then `pnpm db:up`). CI starts that database and runs the
  suite on every build.

## Another executor

Call `conformance({ name, create, target })` from a test file: `create(config)` returns an
`Executor` (an adapter around another process is fine), `target` is the seeded database. The
suite writes nothing and opens no connection of its own, so it only sees what the contract
shows. Each executor must also prove by its own means what the suite cannot see: its TLS
checks, that its driver's ambient defaults (environment, files) cannot change a session, that
it streams rows rather than buffering a whole result before applying the caps, where its
dispatch boundary lies, and that its cancel goes over TLS when the run does.
