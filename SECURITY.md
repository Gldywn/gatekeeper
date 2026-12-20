# Security

Gatekeeper requires human approval by default for SQL statements an AI agent proposes,
and runs the approved statement through Beekeeper Studio's existing connection so the
agent never holds credentials. This document states what that guarantees, where the
trust boundaries are, and the limitations worth knowing before you rely on it.

## Threat model

Agents propose SQL on a connection the human controls. The agent is treated as untrusted
input. Explicitly enabled Auto mode delegates approval of a restricted read subset
to deterministic checks and an additional evaluator. See [Auto mode](docs/AUTO-MODE.md).

- **Human approval is the default boundary.** Auto mode is an explicit, ephemeral
  delegation that permits eligible reads without another click. Writes always require
  human approval. Auto mode and the armed execution mode are independent: arming Write or
  Destructive leaves Auto mode on, and an automatic approval is still capped at a read
  whatever is armed. Cancelling an arm confirmation preserves the current mode.
- **The agent never holds credentials.** Queries run through Beekeeper's already
  authenticated connection. For a hard backstop, point Beekeeper at a read replica or a
  role with only the privileges you are willing to approve.
- **Out of scope.** Gatekeeper does not defend against a compromised Beekeeper Studio, a
  malicious human approver, another process running as the same OS user as the broker
  (see [Same-user trust boundary](#same-user-trust-boundary)), or another OS user of the
  machine while the plugin is not connected (see [Pairing](#pairing)).

## Access modes

Execution mode decides which risk classes can run. Manual approval is required unless
Auto mode is explicitly enabled and its stricter read-only conditions all pass.

- **Read** (default): of the statements Gatekeeper reads, only reads can be approved.
- **Write**: an `INSERT` / `UPDATE` can be approved, with a second confirmation by default.
- **Destructive**: a `DELETE` / `DROP` / `TRUNCATE` / `ALTER` can be approved, with a
  second confirmation by default.
- A statement no parser can read has no class. In any mode, its Approve shows the SQL
  again, and Run statement runs that one request. It arms nothing. The armed mode does not
  limit it, so it can change data in Read mode too. The person who reads it decides.

The armed mode is in memory only. It is never persisted, and it resets to read-only on a
connection switch or a re-pair. The plugin re-classifies the statement and re-checks the
armed mode at the moment of execution, so arming and disarming take effect immediately.

The armed mode widens what a person may approve, never what Auto mode may approve. The
plugin's gate judges an automatic approval at Read whatever is armed, and hands anything but
a plain read back to a person. It tells the broker the class of what it is about to run, and
the broker reserves an automatic approval only for a read. A plugin that does not say which
class keeps the older rule: the broker reserves its automatic approvals only while Read is
armed.

### Read mode is not a zero-side-effect guarantee

Read mode limits the *shape* of a statement Gatekeeper reads to a read, not its runtime
effects. It does not limit a statement no parser can read at all (see the list above). A `SELECT` can
still call a volatile or privileged function that writes or reads outside the row set, for
example `nextval()`, `pg_terminate_backend()`, or `pg_read_server_files()`. A static parse
cannot see that. These run under read mode with a single approval and no destructive
confirmation, so **the human approval on the visible SQL is the real backstop**: read the
statement, and use a least-privilege database role so such functions are simply not
available to the connection.

## Risk classification

Two classifiers agree on the read / write / destructive classes:

- The **plugin** classifier is authoritative, because the plugin is the only component
  that runs SQL. A PostgreSQL connection is parsed with PostgreSQL's own grammar
  (`libpg_query`, compiled to WebAssembly and bundled with the plugin); every other engine
  with `node-sql-parser`, taken as it parses, in the engine's grammar when the library has
  one and in its PostgreSQL grammar otherwise (Redshift, DuckDB, CockroachDB). The
  classifier escalates the class on any embedded modifying node (a CTE, a subquery,
  `SELECT ... INTO`, `EXPLAIN ANALYZE` of a write, a locking read), and classes an
  unrecognized statement **destructive**. When no parser can read a statement, it gets no
  class: unknown. The card says Gatekeeper cannot read it. In any armed mode, Approve opens a
  confirmation that shows the SQL again. Its Run statement runs that one request and arms
  nothing. Auto mode never runs it. On PostgreSQL, `EXPLAIN`'s options come from the tree, so a comment, a quoted or an escaped
  name cannot hide an `ANALYZE` from it.
- **PostgreSQL strings with one reading only.** With `standard_conforming_strings` off, a
  backslash escapes a quote in an ordinary string; with it on, it does not. An ordinary
  string holding a backslash before a quote therefore ends at a different place under each
  setting, so the plugin blocks such a statement instead of choosing one reading. `E''`
  strings mean the same under both and parse normally.
- **A failed parse leaves the class unknown; it does not block the query.** A parser can
  refuse statements the server runs (`node-sql-parser` knows no `DROP DATABASE`, `VACUUM`,
  `ALTER SYSTEM`, nor MySQL's `JSON_TABLE`). A class guessed from the text was wrong both
  ways: a word inside a string made a read look destructive, and an unread `SELECT` passed
  as a read in one click. What no mode can approve is unchanged: empty input, and anything
  holding more than one statement, except a SQL Server batch no parser read (see SQL Server
  batches below).
- The **server** classifier is advisory. It stamps the audit trail and refuses the cases
  no mode may approve that its text check can see: empty input, a `;` anywhere but at the
  end, and a carriage return not followed by a line feed (see below), so a server updated
  before the plugin still covers them. It cannot count a SQL Server batch with no `;`.

**Text the classifiers cannot delimit.** When no parser reads a statement, the plugin falls
back to a text check that does not know where strings end. It removes only the comments that
open the statement, and only those every engine closes at the same place, then takes the rest
as written, strings and comments included: a `;` anywhere but at the end blocks the
statement. Removing comments any further let a `--` or `/*` inside a string hide a second
statement. The server preflight applies the same rule to every statement: past the leading
comments it can delimit, a `;` inside a string or a comment is refused too.

**Where the parser and the engine end a comment differently.** `node-sql-parser` ends a
`--` comment, and MySQL's `#` one, at a lone carriage return, where MySQL and SQLite run on
to the line feed, and reads MySQL's `--1` as a comment where MySQL reads minus minus one. Its tree is
then not the statement the engine runs. On an engine `node-sql-parser` reads, a carriage
return not followed by a line feed, or on MySQL and MariaDB a `--` followed by any character
above U+0020, therefore makes the statement unread wherever it appears, strings and
comments included (on MySQL, `SELECT '--'` waits for that confirmation). A string holding
`--x` is therefore enough to make any MySQL or MariaDB statement unread, a `DELETE` included. Nothing is
taken from its tree then: no flags, no tables, no load check reading. The text check and the
parser's statement count still decide whether it is blocked. PostgreSQL's own grammar ends
its comments where the server does. This is a stopgap until these engines are read by their
own grammar.

**SQL Server batches.** SQL Server runs a batch whose statements need no `;` between them,
so the text check cannot count them. A SQL Server statement no parser read gets no class,
and its confirmation does not establish that it holds a single statement: the parser's count
blocks the batches it sees, and the human reads the SQL for the rest. T-SQL strings have no
backslash escape, which `node-sql-parser`'s grammar assumes, so a SQL Server statement
holding a backslash is unread too. The grammar also
takes a one-word statement for an alias (`SELECT 1 SHUTDOWN`, `SELECT 1SHUTDOWN`), so a SQL
Server statement naming `SHUTDOWN`, `RECONFIGURE`, `CHECKPOINT`, `COMMIT`, `ROLLBACK`,
`REVERT` or `SETUSER` anywhere, a string, a column name or the end of a longer name included,
is unread too, as is one holding a character from U+0080 to U+00A0, which the grammar takes
for part of a name where T-SQL does not. SQL Server has no `EXPLAIN` either: it calls a
procedure of that name and runs what follows, so a SQL Server `EXPLAIN` is never taken for a
plan. SQL Server is not an officially tested engine.

**MySQL executable comments.** MySQL and MariaDB run the body of a `/*! ... */` comment,
unlike an ordinary comment, and MariaDB also runs `/*M! ... */`. `node-sql-parser` drops
that body, so the plugin does not trust its parse of a statement containing `/*!` on a
MySQL connection, or `/*!` or `/*M!` on a MariaDB connection, even inside a string: the
statement is unread, approvable like any statement Gatekeeper cannot read, and blocked
when either the parser or the text check sees more than one statement. A human must
confirm it, even when the comment only holds a hint such as `/*!40001 SQL_NO_CACHE */`.

**Trojan-source text.** Unicode bidirectional overrides and other invisible formatting
characters can make submitted SQL render in an order the reviewer never approved, and a
non-ASCII space reads as a gap where PostgreSQL reads part of a name. The plugin shows as a
visible `[U+XXXX]` marker every control but tab, LF and CR, every Unicode space separator but
U+0020, the line and paragraph separators and every default-ignorable code point (by Unicode
property), plus a short list of characters that draw nothing or a blank with neither property
(U+2800, U+FFF9 to U+FFFC, U+13430 to U+13442, U+16FE4, U+1D159). It does so in the card, the
detail, the run confirm, the Audit Trail, the SQL of the Markdown and CSV exports, and the names
taken from the SQL. In the SQL block a statement holding one is shown as written, never reflowed
or coloured. The Markdown and CSV exports fold every run of two or more blank lines into one marked line,
values included. On MySQL, MariaDB and SQLite, both exports show a lone carriage return as
`[U+000D]` so the rest of a line comment stays on the same line. On other engines it remains a
line break. The colouring and the marks follow the engine's own cut of the statement:
PostgreSQL's scanner, or the documented lexical rules of
MySQL, MariaDB, SQL Server, SQLite, BigQuery and Snowflake at their default settings. A statement
is shown plain, never coloured, where a session setting could move a boundary (a backslash before
a closing quote in MySQL, MariaDB or a PostgreSQL ordinary string, a bracket on MariaDB, an
executable comment, Snowflake's `//`), where a value or a comment is left open, and on any other
engine. A double-quoted token whose role a setting decides (MySQL, MariaDB, SQL Server, SQLite) is
coloured neither as a value nor as a marked name. Each token holding a character beyond ASCII (a
value, a quoted or bare name, a comment) is drawn as its own left-to-right run, in the SQL block
and in the one-line title alike, so right-to-left letters cannot reorder the tokens around it.
Copy SQL and the exports get no direction mark. A lone carriage return the cut places inside a
comment shows as its `[U+000D]` marker, without a line break: MySQL, MariaDB and SQLite read the comment on
past it, so a break would draw its tail as a line that runs. Where no cut holds on those engines,
every lone carriage return shows as its marker. Copy SQL carries the statement exactly as it runs. So does the JSON
export once parsed, each hidden character written as its `\u` escape so the file shows none. A
tool that renders the decoded value may show them again. The executed SQL is never altered by this
display step.

Known limits. The rule covers these characters, not every glyph a font may draw blank or alike.
Inside one value, name or comment, right-to-left letters keep the browser's own ordering. Where no
cut holds, which an agent can bring about with one literal on some engines, each run of characters
beyond ASCII is drawn as its own run instead, so a value of several right-to-left words reads word
by word. A marker is plain text: the same text
typed into a value or a quoted name reads the same, so two distinct names can look identical on
screen. The lexical rules hold at each engine's default settings: a mode that changes how text is
cut beyond those named above can still make the display draw a boundary the engine does not
read, and a comment an engine nests where its rules say it does not shows its tail as code. A name
written with PostgreSQL's Unicode escapes (`U&"..."`) is not marked in the SQL itself, though the
legend still names it. A carriage return alone can show as a line break on an engine whose rules
Gatekeeper does not know, which may read it inside a comment. Such statements are always shown
unread. The
one-line title of a decided request with no intent flattens the SQL's line breaks. Its SQL block
keeps them, but for a lone CR shown as its marker. None of these changes how the statement is classified, and Copy SQL hands over the
real text.

Known limit: session settings. In the Beekeeper plugin, approved statements run on Beekeeper's
own connections, which it reuses from one statement to the next. A statement approved
earlier can change a session setting, and that setting can change how the database reads the
statements approved after it on the same connection. Gatekeeper reads each statement on its own
and does not follow such changes. Treat a statement that changes a session setting with care.
The reference executor (`packages/executor`), which the shipped plugin does not use, runs each
statement on a new session and is not affected. No fix is planned in the plugin.

## Stopping a running query

Beekeeper's plugin API cannot cancel a query it is running, so on PostgreSQL and MySQL the
plugin asks the database itself. On those connections the approved statement is sent behind
an ordinary leading comment, `/* gatekeeper <request id> <random token> */`, with a token
drawn fresh for each execution. The statement after it is the one the human approved and the
classifier read, byte for byte. The comment is visible to anyone who can see the database's
running queries or its logs.

A stop is triggered only by the operator: the Stop button, or an auto-stop limit they set per
connection in Settings. An agent cannot trigger one, and `cancel_query` still refuses an
executing query. The stop is fixed SQL built by the plugin, not by an agent, and runs
through `runQuery` outside the approval gate, like the endpoint read-only probe:

- **PostgreSQL 10 and later**: one `SELECT` that reads `pg_catalog.pg_stat_activity` and calls
  `pg_cancel_backend` only when exactly one active client session of the same login role is
  running a statement that starts with this execution's comment. Parallel workers report the
  leader's text, so they are left out of the count; cancelling the leader stops them.
- **MySQL 8.0.19 and later**: one batch that looks the session up in
  `information_schema.PROCESSLIST` the same way and prepares `KILL QUERY` for it, or a no-op
  when anything other than exactly one session matches. `KILL QUERY` stops the statement and
  leaves the connection open. Older MySQL, MariaDB, TiDB and MySQL connections in Beekeeper's
  read-only mode (which refuses `KILL`) do not offer Stop.
- PostgreSQL before 10 and every other database type do not offer Stop.

Both servers ignore a cancel that reaches a session sitting idle, and do not carry it over to
the session's next statement (PostgreSQL `postgres.c`, MySQL 8.0.19+ `sql_class.cc` and
`sql_parse.cc`). One case remains that no plugin can rule out: the cancel signal targets a
session, not a statement. If the query ends on its own between the moment the database finds
it and the moment the signal is sent, and that same session has already started another
statement, that other statement is cancelled instead. With a direct connection the other
statement can only come from the same Beekeeper connection pool; behind a pooling proxy
(PgBouncer in transaction mode, RDS Proxy, ProxySQL) it can belong to another application.
Beekeeper's own Cancel button has the same property, since it also cancels by session.

When a query fails after a stop was requested, the agent sees `failed` with an error that
starts with "Stop requested", says who asked, then quotes what the database returned.
Gatekeeper never claims the request caused the failure, and the effect of a write that failed
this way is unknown. A query that completes despite the request returns its result as usual,
since a stop that lands late changes nothing. Auto-stop is an attempt, not a guaranteed
time limit: it runs only while the Gatekeeper tab is open, and the stop itself waits for a free
connection in Beekeeper's pool.

## Load check

Before approval, the plugin estimates whether a proposal could load or lock the database and
shows a Heavy query alert on its card. It is a warning, not a guarantee. A read filtered on an
indexed column can still scan most of a table and shows no alert. The other way round, two
shapes alert where PostgreSQL may read little: a small `LIMIT` over a sort that an index serves,
when a subquery that only copies the table sits between them, and a CTE used twice whose every
use returns nothing (`WHERE false`). Both alert as a full read of the table.

- **The proposal is never run, planned or explained before approval.** The PostgreSQL planner
  evaluates IMMUTABLE and STABLE functions while it plans, and `EXPLAIN` takes the locks of the
  statement it wraps, so an automatic `EXPLAIN` would let agent text reach the database before
  any decision.
- **What runs automatically** is one catalog read built by Gatekeeper, after the same search
  path check Auto mode uses. It reads row estimates from `pg_class.reltuples`, summed over its
  `pg_inherits` children. Autovacuum never analyzes an empty or tiny table, so for a table never
  analyzed it reads the statistics counter `pg_stat_get_live_tuples`, 0 included, while
  `track_counts` is on.
  Relation names travel as escaped literals, and none of these reads locks a user table. Index
  lists come from Beekeeper's `getTableIndexes` (Beekeeper 5.5 and later), for large tables only.
- PostgreSQL gets every rule, read on PostgreSQL's own parse tree. Other engines get only the
  rules that read the SQL alone, which flag `UPDATE` or `DELETE` without `WHERE` and sources that
  no join condition links. An engine read with node-sql-parser's PostgreSQL grammar (Redshift,
  CockroachDB, DuckDB) counts as another engine: no catalog read, no size or lock rule.
- **Auto mode** waits for the load check before anything is sent to the evaluator, so Auto-deny
  heavy queries decides first. An alert alone does not hold a read: with Auto mode on and
  Auto-deny heavy queries off, a read the load check flags runs without a human whenever the
  read analysis and the evaluator clear it. Turn Auto-deny heavy queries on to stop that. A
  check that could not finish (a view, an unknown size, a late catalog read) blocks nothing,
  with or without Auto mode, and shows nothing on the card.
- **The decision records** that the query was flagged (`heavy` in the broker's audit record),
  never a table name or an estimate, and never in what the agent reads back. Recently resolved,
  the Audit Trail and its exports show it, Auto mode's approvals included.
- **Auto-deny heavy queries** (Settings, off by default, per connection) rejects a flagged
  query as soon as its card arrives, without a human in the loop. It is the only setting that
  keeps a flagged read from running in Auto mode, so Auto mode cannot be enabled until the
  connection's own settings have loaded. A finding that depends on a missing row estimate never
  auto-denies. The automatic rejection itself tells the agent that
  its query was judged heavy, so by trying variants an agent can learn whether a table holds
  over a million rows or whether a filtered column has no index. Leave the setting off to keep
  that signal behind a human decision.
- **On a rejection**, the agent receives the operator's note. When the card showed a Heavy
  query alert, hints computed from the SQL text alone follow (no `WHERE` clause, missing join
  condition, DDL without `CONCURRENTLY`). Their presence tells the agent the query was flagged,
  the same signal as an automatic rejection. Row estimates, index facts and sensitive-data
  flags never leave the plugin. The history detail shows the exact text sent.

## Auto mode's evaluator

Auto mode sends the same minimized input (SQL structure with literals withheld, and the
schema, table, column names, types and usages it reads) to the evaluator the user chose:
TypeSafe or a Custom server. See [Evaluator](docs/AUTO-MODE.md#evaluator).

- **Destination.** The sharing sentence names the recipient before activation; enabling
  consents to it. A Custom server's URL is https, or plain http only to `127.0.0.1` or `[::1]`,
  with no credentials, query or fragment, checked by the plugin and again by the broker.
  Requests never follow redirects and provider bodies are never relayed or logged. A failed
  evaluation keeps only the broker's own stage, the provider's HTTP status and the model asked,
  on the read's hold record.
- **Keys.** Each key is stored in Beekeeper's encrypted storage for the destination it was
  typed for (TypeSafe, a Custom server's full URL) and is never sent to another one. A Custom
  server may go without a key, and then receives no Authorization.
- **Cutoffs.** Only `jev-1.13.0` has Gatekeeper's built-in cutoffs. Cutoffs the user sets are a
  delegation by that user, not a Gatekeeper measurement; permissive cutoffs let more reads run
  without review. The local read-only analysis and sensitive-input checks apply whatever the
  cutoffs. Any change to the evaluator or its cutoffs turns Auto mode off.
- **A Custom server on this machine is not authenticated.** Plain http to `127.0.0.1` proves
  nothing about who answers: while your model server is stopped, any other process, including
  one run by another OS user of the machine, can listen on its port and answer that every read
  is harmless. A key authenticates Gatekeeper to an honest server, not the server to
  Gatekeeper. Such an answer can only approve reads that already passed the local analysis.
  If other users share the machine, run the model server behind https with a certificate you
  trust, or use a hosted evaluator (operator decision, 2026-11-12).
- **What Gatekeeper cannot verify.** That a Custom server runs the model it names, with the
  weights and precision its cutoffs were measured on, and reads the whole input instead of
  cutting it. Choosing a model is the user's statement about their own server.
- **No Clef.** Cloudflare's Clef cuts a long state instead of refusing it, and where it cuts could
  not be established, so it is not offered. See [Evaluator](docs/AUTO-MODE.md#evaluator).

## Same-user trust boundary

The broker requires an `Authorization: Bearer` capability token on every request except the
pairing routes (`/pair/status`, `/pair`, `/pair/exchange`, see [Pairing](#pairing)). It is
generated on first run and stored at `~/.gatekeeper/broker-token` with mode `0600`, inside
a `~/.gatekeeper` directory created `0700`; the plugin keeps its copy in Beekeeper's
encrypted storage.

That token protects the broker from remote callers, and from *other users* while the plugin is
connected: when it is not, the pairing page hands out a code that redeems for the token. It
does **not** create a boundary between the agent and the gate when both run as the **same OS
user**: any process running as that user can read the token file and call the broker. Such a
process could read other sessions' proposals and the audit feed (which carries raw SQL), post
fabricated results, spoof the connection snapshot, or read the live pairing code. Only the
plugin executes SQL, after human approval or an active Auto mode decision. A same-user
process can also spoof broker evaluation replies; Auto mode does not establish a new same-user
security boundary. If you need the agent and the gate isolated, run them under different OS
users. Hardening this into a separate
plugin-side secret is planned for a later release.

The host identity every authenticated request carries (`X-Gatekeeper-Host`) and the lease
generation are not secrets either. Any token holder can name any host and read the current
generation from the lease route. The host lease keeps honest hosts from claiming or executing
at the same time; it is no boundary against a process that holds the token.

## Pairing

The broker cannot distinguish its plugin from any web page the human happens to have open:
both are browser contexts issuing the same loopback requests. A route that handed out the
capability token without proof would hand it to every page too, so the token crosses over
on the one channel a page cannot observe, the human's eyes.

- **A 6-digit code**, single-use, valid five minutes, invalidated after five wrong guesses,
  and metered by a guess budget so a page cannot grind through the space by forcing fresh
  codes. No code exists at all while a plugin is actively authenticating.
- **The page that displays it carries no CORS headers**, so a cross-origin caller never
  gets to read the body. A top-level navigation needs none.
- **The exchange route keeps CORS**, because the plugin's iframe has to read its answer.
  Its defence is the code, the attempt cap and the budget; it is deliberately the only route
  that returns the capability token without one, and it returns it once.

The server leaves the code out of every MCP response, URL and server log line. A Gatekeeper
call made while unpaired fails with the page's URL, since harnesses funnel MCP stderr into logs
nobody reads and a tool result is the one channel that surfaces everywhere. The agent is told
to give the human that link and never to fetch the page. That is an instruction, not a
boundary: the page needs no token, so any local process can read the
live code, and one running as the same OS user can also read it from the store (see
[Same-user trust boundary](#same-user-trust-boundary)). The human opens the link in their
browser and reads the code there.

The plugin trusts whatever answers on the broker port, and the pairing page and its exchange
need no token: whenever no plugin has authenticated for about two minutes, a request to the
page mints a code. Gatekeeper assumes a single-user machine where no other program takes that
port first and no other OS user reads the page while the plugin is not connected.

Only a host that pairs by code withholds the code. A host that needs no pairing says so on its
requests (`X-Gatekeeper-Pairing: none`). The host's own code sets this when it creates its broker
client: nothing the client stores or receives turns it on, and a client set this way refuses to
pair by code or open the pairing page. Such a host counts as paired for the agent-facing tools, but
while it is the only host connected a request to the page can mint a code, under the same
single use, attempt cap, guess budget and CORS rule. Two hosts that both pair by code cannot
both pair at once: the second gets no code while the first is open. Presence is counted on the
token, before the host identity is checked: a client that names no host, such as a plugin from
before the host lease, counts as one that pairs by code, whatever else it sends.

In a development checkout other than the repository's primary one, the server that the
repository's project MCP configs start (`scripts/mcp-server.mjs`) runs with no broker
(`GATEKEEPER_BROKER_PORT=off`), a token held only in that server's environment, and a store in
the checkout's gitignored `.gatekeeper/`. Nothing listens, so there is no pairing page to
reach, and every tool answers `ISOLATED`.

## Network

- **Loopback only.** The broker binds `127.0.0.1`.
- **DNS-rebinding defense.** It rejects any request whose `Host` header is not the
  expected loopback host (`421`).
- **One request beyond loopback, read-only.** A release build of the plugin asks GitHub
  for the latest Gatekeeper release once when it starts:
  `GET https://api.github.com/repos/Gldywn/gatekeeper/releases/latest`, a constant in
  `packages/plugin/src/version.ts`, with a 5-second timeout, no cookies and no referrer.
  Gatekeeper attaches no token, no session or build identifier, nothing about your
  connections and no SQL; GitHub receives the usual network and browser metadata (IP
  address, User-Agent, Origin). The plugin keeps only the release tag from the answer. No
  release asset or code is downloaded, nothing is installed, and the plugin never updates
  itself. Beekeeper's plugin manager updates the plugin, and an MCP entry without a pinned
  version lets `npx` fetch a newer server at the next agent launch. Dev builds skip the request.

## Data at rest and in flight

- **Result caps.** The plugin caps the rows it forwards to the agent, by count (10,000) and by
  size (8 MiB, counted in UTF-8 bytes over the whole result), so a bulk read never floods the
  agent context or the LLM provider, and never overruns the broker body limit with the sealed
  copy that rides beside it. The agent still learns the shape: the result carries `truncated`
  and the true `rowCount`, and the human sees the cap under the result grid. When the host
  stopped reading at its own cap, no one knows the total: `rowCount` is absent, never the
  length of the rows sent. The history keeps exactly this capped result, never more.
- **Local store.** Proposals live in a SQLite database under `~/.gatekeeper` (`0700`). That
  database holds proposal SQL, intent and engine errors in clear, which can contain personal
  data. It also holds approved results twice:
  - the agent's copy, in clear until cleanup (see Retention below).
  - the kept copy, for good, sealed by the plugin (gzip, then AES-256-GCM bound to the request
    id) with a key the server never holds. The key lives in Beekeeper's encrypted plugin
    storage, the same place as the broker token. A result has no kept copy when the plugin
    could not seal it (the agent still gets its rows) or the broker refused the sealed copy as
    malformed or over 9 MiB; decisions made before this version have none either. A Beekeeper
    that gives the plugin page no Web Crypto (6.1.6 does not; 6.2.0 does) keeps none and opens
    none, and says so in the request's detail. Rows are never kept in clear instead.
- **What the encryption protects.** Beekeeper encrypts its plugin storage with a random key it
  keeps in its own data folder, itself encrypted with a constant that ships in Beekeeper's
  source. It is not the operating system's keychain. In plain words:
  - someone with a copy of `~/.gatekeeper` alone (a backup of that folder, a store attached to a
    bug report) cannot read the kept rows. They can read the SQL, intents, errors and the agent's
    copies still awaiting cleanup. Stripped rows may remain in SQLite's write-ahead log or
    free pages.
  - someone with a copy of the whole home folder or disk, a Time Machine backup included, can
    read everything, unless the disk or the backup is itself encrypted (FileVault, an encrypted
    backup);
  - another process running as the same OS user can read everything, as it already can the
    broker token (see [Same-user trust boundary](#same-user-trust-boundary));
  - another OS user cannot read the store at all (`0700`), as before.
  If Beekeeper's plugin storage is cleared (a reinstall, a reset), the key goes with it and the
  kept rows can no longer be read; the history keeps everything else. The store turns on
  SQLite's `secure_delete`, which zeroes deleted content as best-effort hardening: with the
  write-ahead log, freed bytes in the main file are overwritten only once a checkpoint carries the
  change, nothing is overwritten in the write-ahead log, snapshots or backups, and there is no
  erasure deadline.
- **Retention.** The server stops returning approved rows and fields to the agent 10 minutes
  after the decision. The clear copy stays on disk until the broker next completes cleanup.
  An older server sharing the queue may still return those rows to their owner until then.
  The sealed copy stays. Decided requests remain indefinitely with SQL, intent, state,
  timestamps, referenced session metadata, Auto mode attribution, who declined, and available
  `rowCount` and `affectedRows` scalars. Kept results grow the store (up to 8 MiB each before
  compression). Technical lifecycle events in `audit` and inactive
  sessions unreferenced by any request expire after 24 hours. The Audit Trail pages through the
  connection's whole retained history. There is no manual deletion feature yet. Versions
  up to 0.2.0 deleted decided requests after 24 hours, also when such a server kept running
  beside a newer one on the same database, so stop every server when upgrading (restart
  every agent session that uses Gatekeeper). Requests they deleted and counts they purged
  cannot be recovered. Once a current server has opened the database, it refuses any deletion of a
  request (the `requests_keep` trigger): such an older server then fails instead of deleting,
  though it can still strip the counts of the results it purges.
- **Engine errors.** A failed query's engine error is returned to the agent and recorded
  in the audit trail. Engine errors can echo fragments of the query or schema; treat them
  as query-derived data, not as a trusted channel.
- **Connection check.** On PostgreSQL, MySQL and MariaDB the plugin runs one fixed scalar
  query on the connection, outside the approval gate, to read whether the endpoint is
  read-only: up to once every 15 seconds while Beekeeper's window is visible and the
  Gatekeeper view has a size on screen, plus right after an approved query fails. It can run
  alongside an approved query. It reads no table. Its result and any driver error stay in the plugin
  popover and are never sent to the broker or the agent.

## Audit trail

- The **agent-facing** surfaces never return another session's raw SQL: `poll_results`
  returns states only, and the server audit log stores a SQL *digest*, not the text.
- The **human-only** Audit Trail in the plugin (served host-side, under the same auth and
  connection scoping) does show the raw SQL, because it is the operator's own review view.
  Its Markdown, CSV, and JSON exports carry the SQL with trojan-source guards applied (markers
  in Markdown and CSV, `\u` escapes in JSON), the CSV with formula-injection guards too, and
  never include result rows. In Markdown, the trail export and Copy as Markdown on a result,
  every text an agent or the database wrote is escaped (`mdText` in `packages/plugin/src/markdown.ts`)
  so that, in CommonMark and GFM, it adds no line, block, table cell, raw HTML, explicit link or
  image, and the SQL sits in a fence longer than any backtick run inside it. The guarantee covers
  CommonMark and GFM syntax, not a viewer's own extensions. A GFM viewer may still show a bare URL
  or email address in that text as a link. A URL link is built from the escaped text: a `~` in the
  URL then reads `\~`, in the link and in its target.
- Its PII and Client flags never query the connected database. Flags computed now describe
  what the statement returns to the agent, never a column it only filters on or a value it
  carries. A JSON key the grammar shows being read anywhere in the statement (an operator such
  as `profile->>'email'`, a subscript, a field, a key test such as `profile ? 'ssn'`, the keys
  of a `@>` literal but not its values) counts when the statement returns a document of that
  same table column, since the key may reach the agent inside it. A read on another row of
  that column counts too (a self-join, a semijoin); a part of the document
  (`profile->'contact'`) or one with a key removed does not. Known limit: a key read inside such
  a part (`profile->'contact'->>'ssn'`) is not attached to it either when the statement returns
  that part, and the output still counts as traced. Tables are matched by the name as
  written, not by catalog identity. Functions are not interpreted: an ordinary one passes on
  the columns it receives, and a JSON function (its name contains `json`) never has its
  literals read, so its result, and a document it reads that the statement returns, are
  untraced; on PostgreSQL so are the SQL/JSON expressions (`JSON_VALUE`, `JSON_TABLE`...), the
  `JSON_EXISTS` and `IS JSON` tests aside, which return a boolean. A write to part of a column
  (`SET profile['note'] = ...`), or any of `MERGE`'s alternative actions, leaves what the column
  held among what RETURNING hands back. A name that no column of a fully known relation answers
  to (an implicit name the plugin got wrong, say) leaves its value untraced rather than empty,
  and where names compare without case two CTEs that differ only by case count as both.
  The plugin posts them with the decision as three booleans
  (`policy_json.sensitivity`), never a table, column or value. When the output could not be
  fully traced, it records the flags it did find and records nothing if it found none, so the
  trail never stores an all-clear it could not vouch for. The third boolean, Value, is always false since literals
  stopped being flagged. A stored record is never rewritten: one decided before this change
  keeps its PII, Client and Value as the earlier rules computed them, filters and literals
  included. Requests with no stored record, decided before flags were recorded or never shown
  on a card, are flagged from their SQL text alone with the current rules, which cannot see the
  columns behind a `SELECT *`. Opening an entry recomputes its legend with the current rules,
  so it can differ from the marks its row recorded.
- Opening an approved entry shows its kept rows: the plugin fetches the sealed copy
  (`GET /results/:id`, under the same auth and connection scoping, approved requests only) and
  opens it. The broker cannot read what it serves, and no agent-facing tool reaches it.

## Unpublished Mac app

The app stores connection details, profile identities, destination revisions,
passwords, custom roots and Before connecting commands in Keychain.
Renaming preserves access. Changing the destination or any command, its
position or its wait choice rotates the revision and withdraws access. An
older build cannot open a directory with setup or a separate TLS identity.
Saved passwords cannot be reused to test a different endpoint. The database
driver starts with explicit parameters and an empty environment apart from
the OpenSSL configuration override. TLS verifies the certificate against
Server name when set and Host otherwise. Host and Port determine the route.
Disabling TLS exposes traffic to interception. Use a least-privileged login.
The Read-only connection switch stores a preference. It cannot authorize writes.

Only use commands you trust. When a granted request needs a closed
connection, the app can run the saved list even with its window hidden.
A new authorized request can start a new opening after failure or Disconnect.
An agent can trigger these side effects repeatedly while it has access.
It cannot supply or override any command, argument, path or environment
variable. Native controls own the lines. Import and renderer IPC cannot
supply them. Saving runs nothing. Test connection runs the current draft.

Each row starts a fresh interactive login shell with closed input, a minimal
environment and a private working directory. The configured zsh or bash,
its startup files and the tools they load run with the person's privileges.
Changing them can change what runs without withdrawing access. Avoid
secrets in command lines. Other local processes may see arguments. Only a
local action reveals the bounded in-memory output. The app never sends
that output to the service, renderer, agents, logs or history.

Disconnect blocks new work and waits for a sent read to settle. The app
stops retained groups in reverse order. A separate process in each group
watches a private socket for owner loss. Detached children, external
browsers and provider logins can outlive the group. A loopback listener
may be reachable by other local users. Check the expected server with TLS.

The local view is trusted to display the original SQL and report the human
gesture. IPC checks the focused window and document but cannot prove intent
if the renderer is compromised. The view supplies no SQL or access class
for execution. PostgreSQL enforces the read-only transaction and the single
statement limit after approval. The parser does not grant or refuse manual
approval. The reservation binds the statement, lease, owner,
approval source, attempt, registration, grant generation, profile and revision.

Auto mode delegates eligible reads for one connection to the app. It covers
new proposals from all agents granted access, including agents allowed later.
The host and service check the delegation and decision again before dispatch.
Auto mode requires a faithful value-free rewrite, a complete in-budget
model decision and catalog evidence for direct calls in the execution
session. It never plans the proposed SQL to obtain that evidence. An
unverified direct call or a model concern requires human approval. Every
direct call must also resolve only to built-ins marked parallel safe. This
holds built-ins that interpret masked arguments as SQL or relation names,
which PostgreSQL 16 marks restricted or unsafe, and a test pins those
markings. A read that names a view also waits for review, since the checks
cannot see what its definition runs. A materialized view is stored data and
passes. Row security policies, foreign tables, operator classes and the
expressions of indexes, constraints, extended statistics and partition keys
can still conceal calls, and a read they hide can escape Always ask or a data
mark. A direct call to a parallel-safe built-in that reads outside tables
still relies on the model. For direct references the driver
checks names in the same session before automatic dispatch. An unresolved
reference or a matching permission requires human review. The service
rechecks the settings revision at dispatch. Both modes return at most 10,000 rows
and 8 MiB and report truncation. Quitting, changing
the destination or saving the decision model settings ends the delegation.
See [PostgreSQL reads](docs/APP-READS.md) for the limits of these checks.

The private service database stores permission settings and pending proposals,
including the agent's reason. The app reads table and column names for the
person even with Schema access off. It sends neither that catalog nor the
settings to agents through the proposal tool. Only the focused local view
can accept a batch. Withdrawing the grant removes its pending proposals.

Remember mode keeps local destination and column identifiers, the setting
and its count or mute state. A marker on the request prevents repeat
counting after a correction or a repeated decision. Only the native host
reports resolved targets and whether the driver held automatic execution.
The model receives no feedback. A correction changes one setting, leaves
the request pending and prevents automatic dispatch on that request.

The app stores the model key in its Keychain vault. Saving the first key
does not activate the model. Only selecting the model lets the private
service send reads for evaluation. The connection test requests model metadata only.
The selected model checks reads across connections, even when Auto mode is
off. A cloud provider receives SQL structure and identifiers, including
aliases, routine names and unknown names. Identifiers themselves can be
sensitive, including text mistakenly written in double quotes. The app
withholds literals, comments, intent, catalog metadata and result rows.

Gemini Decision uses Google's Decisions endpoint at
`generativelanguage.googleapis.com`. It authenticates with a request header
and refuses redirects. The app requests `gemini-decision-2` and rejects a
different model identifier if returned. The endpoint can omit that identifier.
Review the [Gemini API terms](https://aistudio.google.com/docs/terms) before
sharing identifiers. Google can use unpaid inputs to improve products and
human reviewers may see them. Paid services have different data terms,
including limited retention for abuse monitoring. The paid data terms also
apply to unpaid use in the EEA, Switzerland and the UK. Clients offered to
users in those regions require paid services.

The app does not register local models. Only an explicit download can
contact a model repository. The native catalog pins each repository revision,
file name, size and SHA-256 digest. Hugging Face redirects must use HTTPS on
`huggingface.co` or a subdomain of `hf.co`. A separate helper ZIP can only come
from this project's GitHub releases and redirect to `release-assets.githubusercontent.com`
over HTTPS. The installer verifies the archive before unpacking. Only the
listed regular files are written. It verifies all files and the bundle signature
before publishing a generation and again before loading. A helper must have
the pinned identifier and a Developer ID signature from the app's team.
Only the embedded test fixture accepts ad hoc signing. It is never executed.

The Kev helper, which the app does not start yet, is signed to run in the App Sandbox with no
network entitlement. It shares one application group with the app, prefixed with the signing
team. The group holds model files, but the helper can write there, so the app must treat
everything in it as untrusted: check each file's digest before loading, follow no link and
reject unexpected entries. macOS starts the helper's executables only from code signed as the
app its bundle identifier names (`dev.trygatekeeper.desktop` for the released helper) with a
Developer ID of the same team, so no other program can run a copied launcher with
other Python code under this signature. A child of the app itself, such as a Before connecting
command, still satisfies that rule. Only someone who can already set those commands can use
it. The app passes the helper one end of a private socket on descriptor 3.
`kev:check --signed` proves on a signed build that the helper answers over that socket and
reads the group, that it cannot read the host's files, connect, send or listen, and that macOS
refuses to start it from another parent. The App Sandbox still lets a process ask the system
to open a URL in another app, which the check does not cover.

One atomic record names both directories. Missing or invalid files never
trigger a transfer. Activation requires a separate choice after initialization.
The test service and calibration example exercise Laya's Core ML adapter. The private service
uses an inherited socket for the five local questions. No network request
is involved in scoring. A question and its SQL must fit in 1,024 tokens
including the option markers and special tokens. The app checks all five
lengths before predicting and never truncates the input.

Updates come only through this repository's GitHub Releases. A Developer ID build reads
`latest.json` from the latest release at launch, once a day and on Check for Updates….
The requests carry the updater's User-Agent and nothing about the installation. The app
fetches no archive announced outside this repository's release downloads, and gives up on
the manifest after a minute and on a download after 15 minutes. An update must be newer
than the running version. Its archive must carry a minisign signature from
the release key that names the announced version. The app then unpacks those same bytes
into a private folder, as the updater will, and refuses an entry that could leave the
bundle. The bundle must have the app's identifier and a Developer ID signature from its
team. Only then does the service drain as for a restart, and the updater install the
bytes. Pending requests are declined only once the person agrees, and quitting waits for
the installer. A stolen release key alone cannot ship code. Ad hoc builds, proof builds, builds
without the release key and a copy running from a read-only volume never check.

The driver checks its signed parent and uses a fresh connection. It begins
a read-only transaction and sets a statement timeout. PostgreSQL enforces
read-only semantics and the single statement limit through the extended
query protocol. The driver rolls back and closes. The statement starts with
the saved login's privileges. SQL can change the active role within the
login's rights. Limit the login itself, including
its memberships and access to privileged routines. Server-side `COPY` can
still write a file or run a program with sufficient privileges. An
unconfirmed execution is never dispatched again automatically.

The app seals the capped result with gzip and AES-256-GCM using a random
key in its own Keychain item and authenticates the request ID. The service stores the sealed
copy with the decision. A missing key or failed seal leaves no readable
archive. Copy and export send plaintext to the clipboard or the file chosen
in the system save panel.

## Supply-chain policy

- **pnpm quarantine window.** No dependency version published less than 7 days ago is installed
  (`minimumReleaseAge`), so a freshly published malicious version cannot land immediately.
  Transitive deps caught inside the window are pinned to their newest >= 7-day-old release.
- **pnpm install scripts.** Post-install and build scripts are blocked by default. Only
  a short, audited allowlist of native builds (`esbuild`, `better-sqlite3`) may run.
- **Pinned package manager.** `pnpm` is version-pinned via `packageManager`, and the lockfile is
  committed, so every install resolves the same audited tree.
- **Unpublished Mac app.** Pin direct crates exactly and build with `--locked`. Cargo can run
  build scripts and procedural macros. Before building any changed `Cargo.lock`, manually
  verify the seven-day minimum age, checksums, licenses, build code and native binaries
  for all new versions, including transitive dependencies. Rust has a minimum version in
  `Cargo.toml`. CI uses the runner's compiler. The service runtime is pinned in
  `packages/app/src-tauri/service-node-version`. The build verifies the Node.js
  Developer ID signature before embedding the runtime.
- **The macOS notification helper.** The package ships one executable, a small signed
  `.app` built from `packages/server/notifier/main.swift` in CI. It is ad-hoc signed, which
  carries no Team ID, so another ad-hoc binary claiming the same bundle identifier could
  post notifications under this name once you have granted the permission. A click on a
  banner relaunches the helper without arguments, and the shipped helper then opens Beekeeper
  Studio by its fixed bundle identifier, interpreting nothing from the notification.
- **The Kev helper.** Every input is pinned by URL, size and SHA-256 in
  `packages/app/kev/helper.json`: CPython, uv, Kev's sources at a fixed commit, each wheel and
  missing licence texts. The Rust crate archives that supply licence files, and nothing else,
  are pinned by the digests in the SBOMs those wheels ship. Wheel versions come from Kev's
  lockfile and respect the seven-day minimum age. The build installs only binary wheels with
  required hashes, offline, without resolution or source builds, and fails on any unlisted
  input. The launcher starts an isolated interpreter that refuses arguments and ignores Python
  environment variables, user site directories and the working directory. Review every
  `helper.json` change like a `Cargo.lock` change, including the native libraries each new
  wheel carries, the `code` list of Mach-O files that the build and the signing script accept,
  and every pinned crate licence.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through this repository's GitHub
Security Advisories ("Report a vulnerability"), rather than opening a public issue.
