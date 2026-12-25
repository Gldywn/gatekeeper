# Known limits

These are cases few people meet, and Gatekeeper does not handle them yet. If you need one,
[open an issue](https://github.com/Gldywn/gatekeeper/issues/new?template=feature_request.yml).

## Connecting

| Case | What happens today |
| --- | --- |
| A connection pooler refuses the startup options the app sends | The connection fails. [Use a direct connection](APP-READS.md#what-enforces-it). |
| A connection pooler drops those options | After a lost connection, a transaction can [stay open on the server](EXECUTOR.md#stop-and-timeouts). Auto-stop still works. |
| The server listens only on a Unix socket | The app cannot connect. |
| The server requires Kerberos or a client certificate | The app cannot connect. |
| The server's certificate comes from a CA you added to macOS Keychain | The app does not look there. Choose the CA file in the connection form. |
| Your Amazon RDS or Aurora server is in GovCloud, in China or in a region Amazon opened after this version of the app | The app does not ship its CA. Choose [the CA file from Amazon](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html). |
| Your provider signs with its own CA, and a pooler without channel binding stands in front of the database, such as PgBouncer or Supabase's shared pooler | **Check and trust** cannot confirm the server. Choose the CA file. |
| Your provider signs with its own CA, and PostgreSQL still stores your password as MD5 | **Check and trust** cannot confirm the server. Choose the CA file, or set the password again with SCRAM. |
| You mistype the database name before **Check and trust** | The app only says that it couldn't verify the server. Check that name too. |
| Google Cloud SQL with its default CA and no Private Service Connect | [Its certificate holds no host name](https://docs.cloud.google.com/sql/docs/postgres/authorize-ssl). The connection fails, even with the CA file. |
| The CA signs with Ed25519 | The app cannot log in with a SCRAM password. |
| You reach a server by IP address, its certificate gives that address only as its common name, and it does not send its CA certificate | The app reports a wrong name. Choosing the CA file still works. |
| **Server name**, or **Host** when that is empty, ends with a dot, such as `db.example.com.` | The app reports a wrong name. Remove the dot. |
| Behind a tunnel the certificate has only a wildcard, an IP address or a common name, more than 16 alternative names, or a name the app cannot read | The app can ask for a CA file you do not need. Enter the exact **Server name** from your provider first. |
| **Host** is a loopback IP address and the certificate gives it only as a common name or a DNS name | The app reports a wrong name. Enter the same address in **Server name**. |
| You already trusted a signer for the local address and the certificate now needs a different name | Enter **Server name** yourself and test again. Trust stays with the old address. |
| You trust a signer, then change the **Before connecting** commands so that they lead to another server with the same address and name | The signer stays, like a CA file. The other server must hold a certificate from that signer for the same name. |
| You go back to an older version, use it, then update again | A signer you trusted shows as a chosen file. |
| Your login shell is neither zsh nor bash | A connection with **Before connecting** commands does not open. |
| The database stops answering while nobody looks at Gatekeeper | For the first few seconds after you come back, the countdown beside the connection is too long. |

## What Auto mode does not see

[PostgreSQL reads](APP-READS.md#auto-mode) and [Security](../SECURITY.md#desktop-app) describe these checks.

| Case | What happens today |
| --- | --- |
| An extension keeps the rows of an ordinary table on another server | Auto mode can run the read as if the rows were local. |
| A row security policy, an operator class, or the expression of an index, a constraint, extended statistics or a partition key calls a function you added | Auto mode does not check that function or the marks on the data it reads. |
| A read gives the name of a type you added as text | Auto mode does not check the code of that type. |
| A read shows the catalog's own copy of a value of a type an extension added, as `SELECT * FROM pg_attribute` can | Auto mode does not check the code of that type. |
| A read asks about the server through `current_setting` or `pg_tablespace_location` | Only the decision model checks that part. |
| Your login can read PostgreSQL's own table of column statistics, as a superuser can | A mark on a column does not cover the values copied there. The decision model still checks the read. |

## Reads Auto mode always leaves to you

- A read with more than 16 table references, or past another [lookup limit](APP-READS.md#permissions).
- A read longer than 52,000 characters once its values are masked.
- Some casts with a length or a precision, such as `varchar(10)` or `timestamp(0)`.
- `TABLESAMPLE`, XML expressions such as `xmlforest` and SQL/JSON expressions such as `JSON_VALUE`.
- A table written with its database name, such as `shop.public.orders`.
- A name that is longer than 63 bytes, has invisible characters or uses Unicode escapes.
- `AT TIME ZONE` on PostgreSQL 13 and 14.
- Every read, if the database has an added cast between two built-in types.
- A read that uses a column of a type an extension added, such as `citext` or `hstore`.
- A read that uses a range type you created, or a domain with a `CHECK`.
- A read that names a pseudo-type, such as `'x'::unknown` or `NULL::record`.
- A read that compares two rows or two bare strings, or an array element or a field with a bare
  string, such as `(a, b) = (1, 2)`, `'a' = 'b'` or `tags[1] = 'x'`, if an extension adds that
  operator.
- A read with an operator or a function that an extension also adds, if the database turns ordinary
  values into the type of that extension by itself.

## Large databases and renamed tables

| Case | What happens today |
| --- | --- |
| Your login can read more than 64,000 tables and views | **Permissions** shows Unavailable instead of the list. |
| Your login can read more than 5,000 tables and views, or their structure including enum labels exceeds 8 MiB | With **Schema access** on, the agent gets an incomplete list and is told so. |
| An enum is wrapped more than once, as in an array of domains over an enum | `get_schema` returns the column type without its labels. |
| You rename a marked table or column in the database | The mark [stays on the old name](APP-READS.md#permissions). Set it again in **Permissions**. |

## Approving and running

| Case | What happens today |
| --- | --- |
| A command PostgreSQL refuses inside a transaction, such as `VACUUM` or `CREATE INDEX CONCURRENTLY` | It always fails and changes nothing. |
| The connection drops during a long query, behind a tunnel or on PostgreSQL 13 or earlier | The query can [keep running on the server](APP-READS.md#what-enforces-it) for a while. |
| An agent has 32 open requests in one session | Gatekeeper refuses the next one until another is settled. |
| Another window covers Gatekeeper completely while you turn on Write or Destructive | The dialog can close. Open it again. |
| Auto mode hands a read back to you, or the next read appears late, just as you click | **Approve** can be active at once, so that click approves the read. Changes are not affected. |
| You change the decision model while the local one is still loading, with a request open | The app uses slightly more processor time until that request is settled. |
