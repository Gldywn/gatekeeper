# MCP tools

The tools `@gldywn/gatekeeper-mcp-server` exposes to any MCP client. Every one of them is
gated on pairing: until the plugin is paired, each call fails with `NOT_PAIRED` and the
pairing page's URL instead of running. The code itself is only on that page. A server started
with `GATEKEEPER_BROKER_PORT=off` has no broker, so every call fails with `ISOLATED`.

- `submit_query({ sql, intent?, idempotency_key? })` -> ticket. Enqueues a proposal (a read,
  or a write for a human to approve under an armed mode) and returns immediately with
  `requestId` and `state`. Requires a session label first (see `set_session_label`),
  otherwise it is rejected. Reusing an `idempotency_key` with different SQL is rejected
  rather than silently returning the first statement's result.
- `get_query_result({ request_id, wait_ms? })` -> ticket. Reads a proposal, optionally
  waiting for a terminal state: `approved`, `rejected`, `failed`, `expired`, `cancelled`.
  Every wait is bounded by `MAX_WAIT_MS` (25s), so a wait that runs out returns the proposal
  in whatever non-terminal state it is in; the agent calls again to keep waiting.
- `poll_results({ wait_ms? })` -> `{ results, pending }`. The state of every query the
  session proposed that is still open or resolved in the last 10 minutes, in one call,
  optionally waiting (same 25s bound) until any pending one resolves. States only; fetch a
  resolved one's rows with `get_query_result`.
- `cancel_query({ request_id })` -> ticket. Withdraws a pending or leased proposal. It
  cannot stop a query that is already executing; only the human can ask to, from the plugin.
  If the query then fails, its error starts with `Stop requested`, followed by what the
  database returned; if it completes anyway, its result comes back as usual (see
  [SECURITY.md](../SECURITY.md#stopping-a-running-query)).
- `run_query({ sql, intent? })` -> ticket. Convenience wrapper that submits and waits once,
  under the same 25s bound, so it can return a still-pending proposal rather than the result.
  It serializes one query at a time; prefer `submit_query` + `poll_results` /
  `get_query_result` for concurrency.
- `set_session_label({ label })` -> ok. Names the session with a short, human-readable label
  shown in the plugin's connected-agents roster. Required before any query: the server
  rejects `submit_query` until a session label is set.
- `get_connection_info()` -> snapshot. Non-sensitive context about the connected database
  (dialect, database, schema, read-only, the human's armed mode, captured-at), and
  `approvalHost`, the name the active host declares (`Beekeeper Studio` for the plugin), absent
  when no host is active. It reports `connected: false` until a plugin first reports a
  connection. The agent then tells its user once to check the Gatekeeper tab and keeps waiting
  on any request it submitted. An old captured-at does not mean the plugin is closed, since the
  plugin reports its connection on changes, not on a timer. Both shapes carry
  `gatekeeperVersion`, the server's version, which the `gatekeeper` skill compares with its own
  to tell the user once when the skill is older. Never includes host, user, or credentials;
  informational only.
- `get_schema({ schema?, tables? })` -> structure. The connected database's schemas, tables,
  and columns (with types and keys), plus its `databaseType`, database and default schema, so
  the agent can write valid SQL. Never returns row data, default values, view/function bodies,
  or comments. Engine catalogs are left out, since they dwarf the database's own tables, and
  the ones skipped come back in `excludedSchemas`. An agent that needs one reads it by
  proposing a normal query against it. Available only while the human has Schema access on
  for the connection; otherwise it reports unavailable.

  Responses are bounded to 40,000 serialized characters to keep their context cost down; a
  larger selection returns an index or partial detail. With no argument it returns every
  table (`mode: "detail"`) when they fit, otherwise an index of `{ schema, name, columnCount }`
  (`mode: "index"`). `schema` and `tables` are exact matches on the names it reports (`tables`
  takes unqualified names and matches in every schema unless `schema` is set); requested
  tables come back in detail as far as they fit, and `matched`, `returned` and `hint` say what
  was left out or not found. An index that is itself over budget lists only some tables and
  says so; past that ceiling the agent narrows with `schema` or uses an introspection query.
  `complete: false`, or a table marked `incomplete`, means part of the tables or columns could
  not be read or was cut by a size cap, and `null` means an older plugin or server did not say.
  Keys are best effort: a missing key is not proof there is none. `collectedAt` is when the
  server received the collected structure; `capturedAt` is the plugin's last heartbeat. The
  plugin collects again on a connection switch, a Schema access toggle or a `tablesChanged`
  event from Beekeeper, not on a timer, so a table created since `collectedAt` can be missing;
  a miss is reported "in this snapshot".

## The ticket shape

A ticket is `{ requestId, state, createdAt, expiresAt, terminal? }`, where `terminal` carries
the `rows` and `fields` of an approved query. The plugin caps the forwarded rows so a bulk
read never floods the agent context: `terminal.truncated` says a cap fired.
`terminal.rowCount` is the true pre-cap total, and is absent when the total is unknown.

An approved write returns no rows, so `terminal.affectedRows` carries what it changed
instead. The field is omitted when the host reported no count, and an absent count means
unknown rather than zero.

## The waiting contract

No call blocks for longer than `MAX_WAIT_MS` (25s). A wait that runs out is not a failure and
not a timeout error: it returns the proposal as it stands, and the agent decides whether to
wait again. This is what lets an agent keep working while a human takes minutes to approve,
instead of holding a request open or ending its turn.

The companion agent skill teaches that pattern (name the session up front, confirm which
database it is on, work in parallel while a human approves, collect results as they land). It
lives in [`skills/gatekeeper/SKILL.md`](../skills/gatekeeper/SKILL.md).
