# PostgreSQL reads in the Mac app

PostgreSQL refuses ordinary writes to persistent local tables inside the app's
transaction even if Gatekeeper mistakes a write for a read. For example, a
function called by an approved `SELECT` cannot delete a row in that transaction.
This protection works without a separate role.

## What enforces it

Each approval gets a fresh PostgreSQL session. Before connecting can keep a
tunnel open across requests. The app never reuses the database session. Use a
direct connection or a proxy that preserves this isolation and the startup
options. Transaction pooling alone cannot guarantee either.

The app starts a [read-only transaction](https://www.postgresql.org/docs/current/sql-set-transaction.html).
It checks the effective role before dispatch. That first query takes a snapshot,
so PostgreSQL will refuse a switch to read-write. The app opens a `WITH HOLD`
cursor on a constant so PostgreSQL also refuses
[`PREPARE TRANSACTION`](https://www.postgresql.org/docs/current/sql-prepare-transaction.html).
Otherwise a prepared transaction could survive disconnection.

The extended query protocol accepts one statement. PostgreSQL rejects a second
statement, changes to table definitions, `SELECT FOR UPDATE` and advances of
permanent sequences. The same write restrictions apply inside a CTE, function,
procedure or `DO` block. The explicit transaction also rules out `VACUUM` and
`ALTER SYSTEM`.

The app sets a 30-second statement timeout and a five-second idle transaction
timeout. After the statement it sends only `ROLLBACK` and closes the session.
If a result exceeds the cap or the connection fails, the app closes without
draining the result. The backend can take time to exit. Session advisory locks,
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
Result limits do not bound database work or protect sensitive columns.

Use a login with only the table and routine privileges needed. Check inherited
rights, `PUBLIC` grants and access to privileged functions and extensions.
The optional **Read role** selects the initial role for the statement.
SQL can still switch to roles available to the login. Gatekeeper creates no
role and chooses none for you.
