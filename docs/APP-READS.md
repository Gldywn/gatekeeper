# PostgreSQL reads

PostgreSQL refuses ordinary writes to persistent local tables inside the app's
read transaction. Manual approval and Auto mode use this same restriction. For example, a
function called by an approved `SELECT` cannot delete a row in that transaction.
This protection works without a separate role.

## When the app can change data

Every connection starts in Read. Read-only connection blocks higher modes.
It starts off on a new profile and defaults to on for a profile missing the
setting. Enabling or disabling protection resets the mode. The PostgreSQL
adapter also blocks a raise on a server in recovery. A missing or lost check
prevents a raise. After a successful check, the first three failures are
warnings. A fourth in a row marks the connection lost.

Write allows individually approved INSERT and UPDATE statements. Destructive
also allows other changes, including DELETE and CREATE. Raising the mode
requires confirmation. Destructive also requires typing the database name.
The mode stays armed across approvals. Disconnect, loss of the connection or
a new destination returns it to Read. Disconnect preserves Auto mode.

A recognized read always uses the read transaction described below.
An unparsed statement needs Approve and then Run statement. It uses the
current mode. In Write or Destructive it can change or delete data. A change
and an unparsed statement never go to the model. If the grammar cannot load,
every statement needs both clicks, even a read. Auto mode approves nothing.

A writable attempt runs once in a fresh READ WRITE transaction. Before sending
the statement, Gatekeeper checks both the session and current user against
the name shown by **Test connection** and saved for changes. Without one,
both must match **User**. Reads skip this check.
The driver prepares the capped result before asking the parent
to commit. Stop can race with completion and becomes unavailable at commit.
Success requires a confirmed COMMIT. If the outcome is unknown, check the
database before trying again. An archive failure cannot undo a commit.

For example, an UPDATE matching two rows can affect two rows and return
none. With RETURNING it can also return two. The receipt distinguishes
these counts even when the displayed rows are truncated. A missing count
on CREATE INDEX says nothing about how many rows the index covers.

## Auto mode

Auto mode starts off. It covers new proposals from every relay with access
to that connection, including future grants. It survives a temporary disconnect.
Quitting the app or changing the destination turns it off.
The selected model checks reads on every connection, even those awaiting approval.

The model sees SQL structure and identifiers. Gatekeeper removes comments,
replaces literals with parameters and parses the result again. This includes
JSON keys and paths, limits, and every entry in a list. A provider can see
aliases, routine names and even unknown identifiers. Text in double quotes
is an identifier in PostgreSQL. Do not use double quotes for private values.
Gatekeeper keeps the original spelling of names, including case and quotes.
It skips the model and asks for approval if a name uses Unicode escape syntax,
exceeds 63 bytes or contains control or invisible characters. The byte limit
applies to the name itself, so a doubled quote counts as one byte.

The model checks Identity, Finances and ID, Company data, Secrets and
Unknown content. The questions exclude actions, read size, health and private
life. Mark a health column in Permissions to require review.

**Finances and ID** includes pay and tax documents. **Company data** covers
partner clubs and schools, notice periods and exclusivity clauses.
Cities or countries alone and service logins do not count as **Identity**.
Key IDs and client IDs alone do not count as **Secrets**. The model judges
calculated fields by their inputs.

When a read returns a column under another name, Gatekeeper
can also send a shorter SELECT with the same names. It makes the source of the
renamed column clearer. Gatekeeper builds it from the masked SQL alone.
All requests must fit before any leaves. They run together under one
12-second deadline. If one fails, the read waits for approval. Otherwise
Gatekeeper uses the highest score for each question.

If any masked statement exceeds 52,000 characters, Gatekeeper skips the model
and asks for approval. The selected model's own input limit can require
approval sooner. Gatekeeper never truncates the statement to make it fit.
The [long read measurements](../packages/service/evals/LONG-READS.md)
used the questions from `sql-v6`.

Gatekeeper sends no rows, agent intent or catalog metadata. If the rewrite
cannot preserve the statement structure, the request stays manual. For example,
a read with `varchar(10)` waits, because the grammar accepts only a literal there.
The same applies if the model is unavailable,
its answer is incomplete or any of its questions raises a concern.
Column alerts help human reviewers and have no vote in Auto mode.

Each decision model has separate cutoffs and settings. Saving a key and
testing the connection do not select a model. Open its settings and use
the activation button to select it. **Turn off** stops model checks and Auto mode
on all connections. It keeps the key and cutoffs. Switching models, changing the active
model's cutoffs or replacing or deleting its key ends Auto mode on every
connection. Saving settings for another model leaves Auto mode and pending
checks in place.

New questions require a fresh selection. The app keeps saved keys and
shows the new defaults. Earlier decisions keep their original findings.
The model can miss sensitive data even at the default cutoffs.
Raising a cutoff can let more risky reads through.
See [the data terms](../SECURITY.md) before selecting a cloud model.

Gatekeeper Mini is coming soon. No local decision model is available yet.

For a passing evaluation, the PostgreSQL driver checks direct calls in the
same read-only session immediately before dispatch. It binds names from the
raw parse tree to a fixed catalog query. It never submits the statement for
planning or argument resolution. Even planning could execute user code.
It records the effective search path and uses only pg_catalog for its own
lookup, with JIT compilation off. A savepoint restores both before execution.

For each function (including aggregates and window functions), operator
and cast target, the driver checks every matching candidate in scope. The added
types and candidates described below are the only exceptions.
For a function call, it counts the arguments in the raw parse tree and
skips candidates that cannot take that number, even with defaults or a
variadic parameter. `VARIADIC` and `WITHIN GROUP` calls skip this count.
Field notation such as `(expr).name` counts as a call with one argument.
Qualified names use only their specified schema. It requires pg_catalog
objects and implementations below PostgreSQL's first normal object ID
(16384) and rejects extension routines. Each implementation must be parallel
safe. A volatile or set-returning implementation requires review. These checks use
`pg_proc.proparallel`, `pg_proc.provolatile` and `pg_proc.proretset`.
They apply only to Auto mode. A person can still approve the read.

A stable ordinary function (`pg_proc.prokind = 'f'`) can look up a server
setting by name. When a projection calls it with one or more arguments
and all are hidden values, the read waits for review. Casts and a surrounding
expression do not change that. This rule leaves aggregates, window functions,
immutable functions and calls used only in a filter alone.

PostgreSQL marks a built-in that runs SQL text or reads a relation named
by an argument as parallel restricted or unsafe.
For example, `query_to_xml`, `table_to_xml` and `ts_stat` require review,
whatever their masked arguments contain. PostgreSQL marks `pg_terminate_backend`,
`pg_read_file` and `pg_sleep` as parallel safe and volatile. Volatility does
not prove a side effect. For example, `pg_relation_size` also waits.
A set-returning function such as `generate_series` or `jsonb_array_elements`
requires review even when the result would fit in one row.

A read can also run added code through a type. The driver checks the types created
in the database that the read names, and those of the columns it uses. If it cannot
tell which columns a read uses, or if the table is partitioned, it checks them all.
It follows arrays, domains and composites. The read waits if one of these types has
its own output function, operator class or `CHECK`, or a cast that uses a function or
leads to another added type. A cast on the row type of a table counts too. A range
type created in the database always waits. An enum alone does not make a read wait.
The driver also checks for casts added between built-in types.

An extension can add an operator or a function under a built-in name, such as `=` or
`max`. The driver rules it out when it takes an added base type that the read cannot
supply. A read that uses such a type already waits. A bare string or `NULL` can
supply it, and so can a built-in type with an implicit cast to it. For example, with
`hstore` on the search path, `id = 1` runs and `'a' = 'b'` waits. An operator or a
function added for built-in types, enums, domains or arrays always counts.

A missing routine, a possible user overload, unknown call
syntax or a failed check requires manual review.
An unrelated overload with the same number of arguments can cause a hold.
For example, `age(now())` waits for review because `age(xid)` is not
parallel safe. On PostgreSQL 13 and 14, `AT TIME ZONE` also waits because
one two-argument overload of `timezone` is volatile. The PostgreSQL project
[no longer supports those versions](https://www.postgresql.org/support/versioning/).
Some harmless built-ins that read session state also wait,
such as `random()`, `current_schema()` and `pg_backend_pid()`. The driver checks
`BETWEEN` as the comparisons it stands for. SQL/JSON and XML expressions, such as
`JSON_VALUE` and `xmlforest`, require review, as does `TABLESAMPLE`.
The model assesses the risks it can see in the rewritten SQL.
Concurrent catalog changes between the lookup and dispatch remain possible.
Tests on PostgreSQL 16 check the parallel markings and confirm that
`pg_terminate_backend`, `pg_sleep` and `pg_read_file` require review.

Auto mode runs a read only if every relation it names is of a kind stored in
the connected database: an ordinary or partitioned table, a materialized view
or a sequence. The driver reads the kind in the live catalog, and any other
kind waits for review. The checks cannot see what a view's definition runs,
nor what a foreign table reaches. A foreign partition or inheritance child
also holds a read of its parent, even with `ONLY`. The Functions, Views or
Tables line explains why the read needs review even when the model flags no
concerns. The kind does not show an extension that keeps the rows of an
ordinary table elsewhere. The checks do not cover row
security policies, nor the expressions of indexes, constraints, extended
statistics or partition keys, nor the functions of an operator class. An operator
class made for an added type still holds the read. A policy can also read a
view or a foreign table. A function added to
the database can run there without review, for example when planning
evaluates an index predicate.

Before dispatch the app checks the original SQL, lease, grant, destination
revision, model and policy again. Both approval paths use the same execution
controls below. The database receives the original SQL once. PostgreSQL reports a refused
write like any other failed statement. Both modes return up to 10,000 rows
and 8 MiB, with `truncated` set when the app cuts the result.

## Permissions

Each saved destination has independent settings. A table setting covers
future columns too. A column can override each setting separately. For
example, if a table has Always ask and Personal data, clearing Always ask
on one column still leaves Personal data on. When a column setting matches
its table again, it follows future changes to the table.

For Personal data and Company data, each column has one of three answers.

| Answer | What it does |
| --- | --- |
| Ask the model | The usual checks apply. Under a marked table this is an exception. |
| Yes | Auto mode needs your approval. On a marked table, Yes is the table's own mark. |
| No | The model stops judging this column for that kind of data. The answer stays whatever the table says. |

Before asking a model, the app matches these answers with the columns the read
uses. If it confirms a Yes, it asks no model, with Auto mode on or off. The read
already needs you. The card then shows no model alert at all, not even one about a
secret in another column. The names in Columns still count. If the database takes
more than 15 seconds to describe the read, or cannot, the model gets the whole
statement with its values masked. Always ask alone changes nothing here. The model
still checks the read.

A No is about one column of one table and one question. Personal data settles
Identity. Company data settles Company data. Finances and ID, Secrets and Unknown
content always read the whole statement. For the settled question only, the app
puts a parameter in place of the column, also in the simplified version of the
statement, and drops the new name of a result that is just that column. For
example, with No for `company_left`, the Company data question about
`SELECT company_left, api_token FROM memberships` reads
`SELECT $1 , api_token FROM memberships`. When nothing else in the read can
answer the question, nobody asks it. PostgreSQL always gets the original SQL.

Only the driver can tell that a name is that column. It follows aliases and bare
copies through a subquery or `WITH`. A star counts only if you answered No for every
column behind it. The question keeps the column if it is the key of a `USING` or
`NATURAL` join, if it comes through a set operation or a `SELECT *` in a subquery,
or if a function in `FROM` makes names uncertain. A computed value keeps its
question about the rest of the expression. A No on a table says nothing about its
partitions, its parent or a view on it. If a partition or a parent of the table
has another answer for the column, the question stays.

A check that left something out counts only under the settings it started with.
Any edit on the connection ends it, and the read waits for you. Before the read
runs, the driver checks in the execution session that every name left out still
shows only columns you answered No for. Otherwise the read waits too.

Only you can answer No. An agent can propose to turn a mark on or off, and off
means Ask the model. An exception saved before No existed stays Ask the model.
An older version of the app reads a No as Ask the model.

Permissions uses the saved login to count the readable tables and views
on each connection, independently of Schema access. It reuses counts
while you browse. If the database rejects a direct login,
Permissions stops retrying until you edit that profile or restart the app.
For a connection with Before connecting commands, a rejection applies only
to that connection attempt. The profile shows Unavailable until its route
opens. Visiting Settings never starts those commands.

The app streams the catalog in one session and
displays more rows as you scroll. A catalog query has five seconds to
finish. The whole check, including connection and login, has twelve
seconds. If either deadline expires or the result exceeds 64,000 tables
or 16 MiB, the app shows Unavailable instead of a partial list. Reviewing
or applying a proposal checks only its named targets.

The Schema tab uses the same catalog limits and login as Permissions. Opening
it reads metadata in one snapshot. It never samples table rows. The driver
pairs foreign key columns with their referenced columns in constraint order.
If an endpoint is hidden, the map omits the whole relationship and marks
the readable side as partial. On large catalogs a table selection shows up to
nine tables. Selecting a schema name shows every readable table in that schema,
including tables without relationships. The map opens with columns if they fit.
Use a chevron on the map to show or hide columns for a table or a group. Search
filters the list only. Trace path can follow visible relationships across schemas.

The app checks references in each query, including filters, joins, grouping,
windows and sorting. For example, in
`SELECT id FROM orders WHERE user_id IN (SELECT id FROM users WHERE active)`,
it checks `orders.id`, `orders.user_id`, `users.id` and `users.active`.
An inner query can also name an outer column. Each side of a set operation
has its own names. A `WITH` name can hide a table, but a schema-qualified
name still refers to the table.

The driver resolves aliases and expands stars and whole rows against the
catalog in the read transaction. It checks every expression in a subquery
or a `WITH` definition, even when the outer query uses only one output.
For `USING` and `NATURAL` joins it checks both inputs to each merged key.
A read such as `count(*)`
without a column reference uses the table settings. Reading through a view
checks dependencies of the whole definition, including filters. A partition
read checks its ancestors and a parent read checks its descendants. This can
hold more reads than the query plan would actually need.

Sometimes the app can identify every table but cannot tell which column
a name refers to. For example, a function in `FROM` can supply a column
with the same name as an outer column. Any mark on any of the tables
or their dependencies then requires review, even on a different column.
The card lists the marks that may apply. It offers no corrections while
the columns are uncertain. If none of these tables has a mark, the read
passes the permission check. The model, routine and view checks still apply.

An unknown relation, unsupported syntax or a failed catalog check always
requires review. The same applies past the lookup limits of 16 table
occurrences, 256 column references, 256 sources and joins, 64 query blocks,
eight outer scopes or 32,768 targets including dependencies. For a partition
read, each partition counts only the columns the statement uses. A person
can still approve the original statement once. Rules follow exact schema,
table and column names. Review them after renaming or replacing database
objects. Renaming a saved connection preserves its rules. Changing its
destination resets them.

An agent with access can propose up to 50 settings at once. Pending changes
shows the differences that remain. Save applies a person's own changes
immediately. Accept applies the displayed batch together, provided the
grant, destination, settings revision and named targets are still current.
Reject discards it. Removing access drops outstanding proposals for that grant.
Older app versions without Permissions ignore the settings. Keep Auto
mode off if you return to such a version. Edits in a version without
Remember mode do not reset its counts. After returning to this version,
reject any outdated recommendations. Acceptance rechecks the setting.

The Audit Trail keeps the data marks shown in Permissions and the model's
findings at decision time. A mark may apply to a column the query never
reads. Column names still guide highlighting, but never supply history flags.
Older flags have no source. A blank row of flags is no guarantee about the data.

## Remember mode

Column alerts go by the names of what the read returns. A column counts under its
own name, even if the read renames it. An alias that only renames one column does
not count, unless Gatekeeper cannot trace the rest of what the read returns. The
alias of a computed or converted value counts.

Adjust lists only the columns behind these names, behind a Permissions warning,
or changed from the card. It never guesses: if it cannot tell which column a name
comes from, it leaves it out. It does not appear when there is nothing to list,
such as for an alert of the decision model alone. Set the column in Permissions.

Adjust changes Personal data or Company data immediately in Permissions.
Undo restores the previous value, including a setting inherited from the
table. The read still needs a decision. A new No takes no alert off a card that
already waits. While a held read waits, Gatekeeper keeps the warnings that held it
and adds warnings from later checks.
When a check is incomplete, the card lists settings that may apply. If it
cannot name any, it warns that the tables or columns are unclear.
It retains up to 64 previous warnings per category until a complete check
replaces them.
Once you make a correction, the findings stay on the card.

Gatekeeper counts separate requests on each saved destination and column.
Only a resolved read can offer corrections or contribute to a count.
Rejection counts use the columns the read references directly
in its select list, filters, joins, sorting and grouping, and Adjust offers a
flagged column only among them. A star includes
the columns of the referenced table. Three manual rejections on an
unmarked column suggest Always ask.

The driver checks every partition and view dependency described above.
Those checks can cover columns the read never uses. Counting all of them
could turn three rejections into a recommendation for every partition.
An indirect mark is available in Adjust and counts towards a recommendation
only if that mark held the read in Auto mode. Three manual approvals of separate
reads that a Yes held in Auto mode suggest Ask the model instead, for that column
and that kind of data. The count is about your approvals alone. It does not say
whether a model checked those reads, or what one would find. If you accept, the
usual checks apply to the column again. Under a marked table, that is an exception
for this column. No suggestion ever answers No. Only columns available in
Permissions qualify. A view can still require approval because of a mark on a base
table you cannot open directly.

A correction excludes the entire request, even after Undo. Automatic
decisions, Request changes and unresolved references add nothing. The
card omits correction and counting when the resolved column list exceeds
512 KiB.

Only Accept change in Pending changes applies a recommendation. Reject
proposal starts the count again. You can mute that recommendation for the
column. In Permissions, open the connection and choose Remember mode to
forget a partial count or resume a muted recommendation from zero.
The link appears only when there is a partial count or a mute. The sheet
shows only groups with entries. You can undo each action until you leave the sheet.
Editing the column resets its counts and removes pending recommendations.
Undoing a correction also resets the column's counts. Partial counts
have no expiry or eviction limit, so decisions about other columns never
erase that progress. Removing a saved connection deletes its counts and
muted recommendations.
These suggestions never bypass a read check or change a model decision.

## What enforces it

Each approval gets a fresh PostgreSQL session. Before connecting can keep a
tunnel open across requests. The app never reuses the database session. Use a
direct connection or a proxy that preserves this isolation and the startup
options. Transaction pooling alone cannot guarantee either.

For a read the app starts a [read-only transaction](https://www.postgresql.org/docs/current/sql-set-transaction.html).
Before dispatch it opens a `WITH HOLD` cursor on a constant. That query takes a
snapshot, so PostgreSQL will refuse a switch to read-write. The cursor also makes
PostgreSQL refuse
[`PREPARE TRANSACTION`](https://www.postgresql.org/docs/current/sql-prepare-transaction.html).
Otherwise a prepared transaction could survive disconnection.

The extended query protocol accepts one statement. PostgreSQL rejects a second
statement, changes to table definitions, `SELECT FOR UPDATE` and advances of
permanent sequences. The same write restrictions apply inside a CTE, function,
procedure or `DO` block. The explicit transaction also rules out `VACUUM` and
`ALTER SYSTEM`.

Auto-stop long queries in the connection's Settings applies to approved reads,
changes and Auto mode. New connections and new destinations start at five
minutes. Existing connections keep their setting. Choose 1, 5, 15 or
30 minutes to limit new runs. Never leaves PostgreSQL's `statement_timeout`
untouched and sets no client deadline for the running statement.

For one manual approval, open the arrow beside Approve and choose the
option ending in **without auto-stop**. That run uses the same limits as
Never. The Audit Trail records the exception. The connection setting stays
the same. A shorter database limit always applies.
Stop remains available until commit.
The app waits up to three seconds for a statement to answer after Stop.
COMMIT can run deferred checks and triggers. For confirmation, the app waits
up to the chosen limit plus one second, with a minimum of 31 seconds, or ten
minutes with Never. If the link stays silent, the app closes it and reports
the outcome as unknown.
Approval and lease checks still apply before dispatch. The host renews the lease
while the statement runs. A five-second idle transaction timeout applies between
commands. After a read the app sends only `ROLLBACK` and closes the session.
At a read cap, on quit or on loss of the lease, the app requests cancellation
before closing the session. On PostgreSQL 14 and later the app also requests a
connection check every two seconds where supported. A tunnel can hide a lost connection, and the backend
can take time to exit. Session advisory locks,
prepared statements, cursors, listeners and settings do not carry over to the
next read.

## What can still happen

Reads consume resources and take locks. With enough privileges a statement can
take an exclusive table lock that blocks other reads and writes. Some maintenance
commands can run. For example, `ANALYZE` can update planner estimates that
survive rollback.

Local rollback cannot undo work outside the transaction. Code called by a query
can affect files or other sessions if privileges allow it. An extension such as
[`dblink`](https://www.postgresql.org/docs/current/contrib-dblink-exec.html)
can commit changes through a separate connection, even to the same database.
With sufficient privileges, server-side
[`COPY`](https://www.postgresql.org/docs/16/sql-copy.html) can write a file
or run a program even in a read-only transaction. Reading a
[foreign table](https://www.postgresql.org/docs/16/ddl-foreign-data.html)
can run external code or contact another server. Auto mode holds a read that
names one, directly or through its parent.

A row security policy, an index or a constraint can call a function absent
from the submitted SQL. A type named in a masked argument can also run
user code during conversion. Always ask and the two data marks cannot guarantee a
pause for data that such code reads. Some [built-in functions](https://www.postgresql.org/docs/16/functions-xml.html)
interpret arguments as queries or relation names. Auto mode holds them for
review because none is parallel safe. A setting name taken from a column
falls outside the check for hidden arguments. The catalog checks cannot bound the
work of a join or the number of rows a table scan reads.

Result limits do not bound database work or protect sensitive columns.
Each decision covers one statement. Repeated lookups can retrieve many
records even when each lookup returns just one row.

Use a login with only the table and routine privileges needed. Check inherited
rights, `PUBLIC` grants and access to privileged functions and extensions.
If a pooler signs in under another user, check that user's rights too.
SQL can switch to roles available to the session user.
Gatekeeper creates no role and chooses none for you.
