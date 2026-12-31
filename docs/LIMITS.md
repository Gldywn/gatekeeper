# Known limits

These are cases few people meet, and Gatekeeper does not handle them yet. If you need one,
[open an issue](https://github.com/Gldywn/gatekeeper/issues/new?template=feature_request.yml).

## Connecting

New connections start in `verify-full` by default. The certificate checks below do not apply in `require`.

| Case | What happens today |
| --- | --- |
| You have a registered agent and the Gatekeeper service is stopped or unavailable | The title bar shows **Connect an agent**. It opens **Settings > General** so you can restart the service. |
| Gatekeeper quits before it can save your selection or the save fails | The next launch shows the previously saved connection if it still exists, otherwise the first one saved. |
| Several connections have similar names and the distinguishing mark has three wide letters | The letters can be hard to read in a sentence. The full name appears beside the mark. |
| Two long names start alike and their tags do not distinguish them | The shortened names in **Connections** can look identical. Check the full name in **Edit connection**. |
| A long connection name does not fit in **Ask** or a confirmation | The end of the name is cut off. |
| You narrow the window until the connection name no longer fits in the header | With no tag and **Read-only connection** off, the status menu may omit the full name until the status changes. |
| You replace the saved destination of a connection or change its **Before connecting** steps | Earlier decisions, saved rows and Ask conversations stay separate, even if you enter the previous settings again. Audit Trail and future exports omit those decisions. Files already saved are unchanged. Message text stays encrypted locally and titles remain readable in the store. You cannot open or delete those conversations individually from the new destination. To keep access to the history, keep the connection and add another one. A temporary database switch restores the history when you return. |
| Two database names have the same shortened ASCII form | Audit Trail can suggest the same file name for both exports. Choose distinct names when saving. The file contents do not identify the database. |
| You open Settings while the active database is changing | The page can close when the change finishes. Unsaved permission choices are lost. Connection and decision model forms stay open. |
| A temporary database disappears or you lose permission to connect to it | If the menu only offers **Edit connection**, reopen the app to return to the default database. |
| A setup command stops while a temporary database is open | **Connect** opens the default database. Return to the temporary database to find its Ask draft. Unsaved permission choices do not carry over. |
| A **Before connecting** command fails while a settings sheet is open | Close the sheet to see why the command failed in the main window. |
| The service stops during a database switch | A restart closes the route. The next connection can require the usual **Before connecting** steps again. |
| PostgreSQL reports a different database name in `current_database()` | Gatekeeper refuses the connection. This also applies to existing connections without a tunnel. |
| You switch to another database and a pooler changes your login or a default role changes your identity | Gatekeeper refuses writes unless both `session_user` and `current_user` match **User**. The identity tested for the default database applies only there. |
| A connection pooler refuses the startup options the app sends | The connection fails. [Use a direct connection](APP-READS.md#what-enforces-it). |
| You disconnect while a statement is running on a direct connection | The app may check the connection again while the statement finishes. It does not repeat the statement. |
| An agent could not open a direct connection and its request ended | When you choose **Connect**, the earlier error can reappear until the new check finishes. |
| You click a schema name twice more than 500 ms apart in a narrow window | The drawer closes before the second click. Use the chevron to fold or unfold the list immediately. |
| You select a schema with many tables | Drawing the whole map can take time. Select a table to see just its neighbors. |
| The service restarts while **Schema** is open without an active connection | The previous map can stay on screen. Reopen the tab to refresh it. |
| Your server lacks the `jit` setting or `pg_constraint.conparentid` | **Schema** cannot load the catalog. |
| A connection pooler drops those options, as Supabase's shared pooler does | After a lost connection, a transaction can [stay open on the server](EXECUTOR.md#stop-and-timeouts). Auto-stop still works. |
| A pooler signs in under another user, as Supabase's shared pooler does for `postgres.abcdefgh` | Keep the full login in **User**. Choose **Test connection**, check the name beside **Connected** (for example, `postgres`) and choose **Save**. Repeat after changing the password, destination or setup commands. If **Save** fails and the name disappears, test again before retrying. |
| PostgreSQL reports different session and current users at login, or a pooler alternates between users | Gatekeeper refuses each change unless both names match the one saved for changes. Use a connection with one consistent user. |
| The database reports a different name that cannot be shown in full | Gatekeeper cannot save it for changes. This includes names longer than 63 bytes, names with leading or trailing spaces and names with invisible characters or combining marks. |
| The server listens only on a Unix socket | The app cannot connect. |
| **Before connecting** pins the address to an IP and a proxy routes by TLS server name | In `require`, the app sends no server name. The proxy may refuse the connection or route it to a different server. Choose `verify-full`, which sends it. |
| A pasted URL has an `sslmode` that only one tool knows, such as `no-verify` | The form takes `verify-full` and lists `sslmode`. Choose the mode yourself. |
| The server requires Kerberos or a client certificate | The app cannot connect. |
| The server's certificate comes from a CA you added to macOS Keychain | The app does not look there. Choose the CA file in the connection form. |
| Your Amazon RDS or Aurora server is in GovCloud, in China or in a region Amazon opened after this version of the app | The app does not ship its CA. Choose [the CA file from Amazon](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html). |
| Your provider signs with a CA the app does not ship, and a pooler without channel binding stands in front of the database, such as PgBouncer | **Check and trust** cannot confirm the server. Choose the CA file. |
| Your provider signs with a CA the app does not ship, and PostgreSQL still stores your password as MD5 | **Check and trust** cannot confirm the server. Choose the CA file, or set the password again with SCRAM. |
| You mistype the database name before **Check and trust** | The app only says that it couldn't verify the server. Check that name too. |
| Google Cloud SQL, reached by IP address | The app reports a wrong name. Choose [the CA file of the instance](https://docs.cloud.google.com/sql/docs/postgres/manage-ssl-instance), then enter in **Server name** the DNS name [Google gives for the instance](https://docs.cloud.google.com/sql/docs/postgres/configure-ssl-instance). Only with the default CA, which signs for one instance alone, can you also [read that name in its certificate](https://docs.cloud.google.com/sql/docs/postgres/troubleshooting#connect). |
| Google Cloud SQL, without a DNS name in its certificate | The connection fails, even with the CA file. Start the [Cloud SQL Auth Proxy](https://docs.cloud.google.com/sql/docs/postgres/connect-auth-proxy) on your Mac. Set **Host** to `127.0.0.1`, **Port** to the port of the proxy and **TLS mode** to **disable**. The proxy encrypts the connection to Google. |
| Google AlloyDB at its direct address | The connection fails. [Google doesn't support checking its certificate there](https://docs.cloud.google.com/alloydb/docs/choose-alloydb-connectivity). Start the [AlloyDB Auth Proxy](https://docs.cloud.google.com/alloydb/docs/auth-proxy/connect) on your Mac, with the same three settings. |
| Heroku Postgres on a plan other than Essential or Advanced | The connection fails. [Heroku's certificates can't be verified there](https://help.heroku.com/3DELT3RK/why-can-t-my-third-party-utility-connect-to-heroku-postgres-with-ssl). Turn on [Enhanced Certificates](https://devcenter.heroku.com/articles/heroku-postgres-enhanced-certificates), a beta feature of Heroku. It gives you a new database URL and restarts your Heroku app. |
| The CA signs with Ed25519 | The app cannot log in with a SCRAM password. |
| You reach a server by IP address, its certificate gives that address only as its common name, and it does not send its CA certificate | The app reports a wrong name. Choosing the CA file still works. |
| **Server name**, or **Host** when that is empty, ends with a dot, such as `db.example.com.` | The app reports a wrong name. Remove the dot. |
| Behind a tunnel the certificate has only a wildcard, an IP address or a common name, more than 16 alternative names, or a name the app cannot read | The app can ask for a CA file you do not need. Enter the exact **Server name** from your provider first. |
| **Host** is a loopback IP address and the certificate gives it only as a common name or a DNS name | The app reports a wrong name. Enter the same address in **Server name**. |
| You already trusted a signer for the local address and the certificate now needs a different name | Enter **Server name** yourself and test again. Trust stays with the old address. |
| You trust a signer, then change the **Before connecting** commands so that they lead to another server with the same address and name | The signer stays, like a CA file. The other server must hold a certificate from that signer for the same name. |
| You go back to an older version, use it, then update again | A signer you trusted shows as a chosen file. If you save connections in a version without database switching, you lose access to the history and Ask conversations of temporary databases. Their permissions and agent access are reset. The default database is unaffected. |
| Your login shell is neither zsh nor bash | A connection with **Before connecting** commands does not open. |
| A connection test fails after its **Before connecting** commands, you open their output, then scroll it partly out of view | The text closes and leaves an empty frame. Choose **Show output** again. |
| You paste several **Before connecting** commands above a list that already fills the form | The form shows the end of the list. Scroll back to the pasted commands. |
| You type immediately after adding a **Before connecting** command or pasting several | Your text can go into the command you were editing. Wait for the cursor to move to the new field. |
| You start selecting a **Before connecting** command on its icon or in the margin | This only moves the cursor. Start the selection on the text. |
| You switch between a **Before connecting** command and the rest of the form using both mouse and keyboard | The focus ring can stay visible or hidden until the next click or key press in the form. |
| You copy a part of a **Before connecting** command that cuts a mark such as `[U+0009]` in two | The clipboard is empty. Select the whole mark. |
| The database stops answering while nobody looks at Gatekeeper | For the first few seconds after you come back, the countdown beside the connection is too long. |
| You restore Keychain without the matching Gatekeeper history | A saved Ask agent can no longer get access. Choose **Revoke access…** for that agent before asking again. |

## What Auto mode does not see

[PostgreSQL reads](APP-READS.md#auto-mode) and [Security](../SECURITY.md#desktop-app) describe these checks.

| Case | What happens today |
| --- | --- |
| A read returns details about health or private life | The model skips these categories. Mark the columns in Permissions to require review. |
| An extension keeps the rows of an ordinary table on another server | Auto mode can run the read as if the rows were local. |
| A row security policy, an operator class, or the expression of an index, a constraint, extended statistics or a partition key calls a function you added | Auto mode does not check that function or the marks on the data it reads. |
| A read gives the name of a type you added as text | Auto mode does not check the code of that type. |
| A read shows the catalog's own copy of a value of a type an extension added, as `SELECT * FROM pg_attribute` can | Auto mode does not check the code of that type. |
| A function reads a setting using a column or a call with no arguments, or runs only in a filter or sort | The check for hidden arguments does not cover it. |
| Your login can read PostgreSQL's own table of column statistics, as a superuser can | A mark on a column does not cover the values copied there. The decision model still checks the read. |

## Reads Auto mode always leaves to you

- A read with more than 16 table references, or past another [lookup limit](APP-READS.md#permissions).
- A read longer than 52,000 characters once its values are masked.
- A stable function with only hidden arguments in a result, even `concat('a', 'b')` or `pg_get_indexdef('users_pkey'::regclass)`. Even `to_date('2026-01-01', 'YYYY-MM-DD')` in a step used only to filter rows can wait.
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
| Your login can read more than 64,000 tables and views | **Permissions** and **Schema** cannot show the list. |
| The extra type and key information takes the catalog past 16 MiB or the query past five seconds | **Schema** cannot load even if **Permissions** can show the list. |
| Your login can read more than 5,000 tables and views, or their structure including enum labels and `CHECK` constraints exceeds 8 MiB | With **Schema access** on, `get_schema` returns an incomplete list and says so. Ask reads names separately and can suggest a question about a readable table outside that list. |
| A partition inherits a foreign key | Schema shows the relationship only on the parent table. If the parent is hidden, the partition does not show the link or mark it as missing. |
| The shortest path between two tables crosses many others | **Trace path** draws the entire path and can be slow. |
| You want to zoom the map with a trackpad | Native pinch to zoom is unverified. Use the zoom buttons, press `+` or `-` with the map focused, or scroll while holding Control or Command. |
| An enum is wrapped more than once, as in an array of domains over an enum | `get_schema` returns the column type without its labels. |
| A `CHECK` lists values in another form, such as `status IS NULL OR status IN ('new', 'paid')`, or a column has two lists | `get_schema` returns the column type without the values. |
| A `CHECK` list is on a partition or a table that inherits from another, on the elements of an array, on a domain under another domain or on the table behind a view | `get_schema` returns the column type without the values. |
| Another `CHECK` refuses some labels of an enum or some values of a list, such as `n > 1` beside `n IN (1, 2)` | `get_schema` returns the whole list. |
| A `CHECK` converts a constant to another value, such as `1.6::int` | `get_schema` returns the constant as written. |
| A table with a `CHECK` stays locked for more than five seconds, as during a migration that rewrites it | `get_schema` answers that the database is unavailable until the lock ends. |
| You rename a marked table or column in the database | The mark [stays on the old name](APP-READS.md#permissions). Set it again in **Permissions**. |

## Approving and running

| Case | What happens today |
| --- | --- |
| A command PostgreSQL refuses inside a transaction, such as `VACUUM` or `CREATE INDEX CONCURRENTLY` | It always fails and changes nothing. |
| The connection drops during a long query, behind a tunnel or on PostgreSQL 13 or earlier | The query can [keep running on the server](APP-READS.md#what-enforces-it) for a while. |
| An agent has 32 open requests in one session | Gatekeeper refuses the next one until another is settled. |
| A label with a tag or read-only protection matches another saved name or label | Gatekeeper refuses that target. Change the name or tag of the connection whose label includes the suffix. Give the new labels to your agents. |
| You reuse a label for a different connection | New requests with that `target` go to the connection that now has the label. Access stays with each connection. |
| A connection ends or you switch databases after approving a request but before Gatekeeper sends it | If the request is then declined, an Audit Trail export can show both your earlier approval and the final rejection. The statement did not run. |
| Ask has sharing off and the connection fails between the final check and sending SQL | The agent learns only that the request settled. The Audit Trail can say “query failed” even if the statement never reached PostgreSQL. |
| Your login can read only some columns of a table | **Adjust** leaves out the names flagged from that table, and an alias of its columns can raise an alert. Set the columns in **Permissions**. |
| One read uses two tables that have the same name, or writes one table both with and without its schema | **Adjust** can leave out their flagged columns. Set them in **Permissions**. |
| A flagged column is the key of a join written with `USING`, or comes from a `NATURAL` join, without its table | **Adjust** leaves it out. Set the column in **Permissions**. |
| A flagged column comes from JSON built from other JSON, such as `json_agg(json_build_object('email', u.email))`, or from a whole row, such as `to_jsonb(u)` or `(u).email` | **Adjust** leaves it out. Set the column in **Permissions**. |
| A flagged column comes from one element of a list, such as `(string_to_array(email, '@'))[1]`, or from a function in `FROM` | **Adjust** leaves it out. Set the column in **Permissions**. |
| A list of names, such as `x(a, b)`, follows columns nobody can count, or a step of `WITH RECURSIVE` reads one written after it | **Adjust** leaves out the flagged columns. Set them in **Permissions**. |
| You answer **No** for a column, and a read gets it through `SELECT *` in a subquery or `WITH`, a `UNION`, or the key of a `USING` or `NATURAL` join | The model still judges it. |
| You answer **No** for a column, and a read joins it to another one in a single value, such as `concat(company_left, email)` | **Columns** still lists it. The model judges only the other one. |
| You change any setting in **Permissions** after the model starts to check a read with a **No** and before the read runs | The check no longer counts. The card can show no model line, and the read waits for you. |
| You answer **No** for a column while a read of it waits, then your Mac sleeps for more than 30 seconds or the service restarts | The read can come back without its **Columns** alert. It still waits for you. |
| Many reads arrive at once, or the database takes more than 15 seconds to describe a read | The model gets the whole statement, with the columns you answered **Yes** or **No** for. A read with a **Yes** still waits for you. |
| Another window covers Gatekeeper completely while you turn on Write or Destructive | The dialog can close. Open it again. |
| Auto mode hands a read back to you, or the next read appears late, just as you click | **Approve** can be active at once, so that click approves the read. Changes are not affected. |
| You change the decision model while the local one is still loading, with a request open | The app uses slightly more processor time until that request is settled. |
| A check redraws a request while you type in **Request changes** after a click | The focus ring can reappear. Your text and selection stay in place. |
| You click a notification for another connection while a **Request changes** draft is on a different tab | The connection stays the same. You can switch connections yourself. The draft stays in this window while the same request is pending. |
| You click, use a shortcut such as Copy, then a list refreshes or a request closes on its own | The focus ring can reappear. |
| After a click, an assistive tool moves focus without a key press or the app moves focus while you compose text with an input method | The focus ring can stay hidden until you navigate with the keyboard. |
| In a narrow window, you scroll down a pending request, move focus to the sidebar and press Escape | The request can scroll back to the top to show **Back to the list**. |
| You double-click a cell in enlarged results while another app is active | The first click can bring Gatekeeper forward and the row may stay closed. Click the cell again. |
| The pointer moves while you click selected text in enlarged results | The text can stay selected and the row may stay closed. Use **Open row**. |
| You resize a result column and release outside the window, or press a column heading and release elsewhere within a quarter of a second | The column can keep resizing or moving with no button held. Click in the window to stop it. Only the display of this result changes. Exports keep the original order. |
| The app misses your release after a press on a connection or a tab, then you press Escape before clicking again | The first Escape has no effect. Press it again. |
| You drag a connection so fast that you let go before the app handles any of the movement | The connection stays where it was. Drag it again. |

## Asking an agent

| Case | What happens today |
| --- | --- |
| Your login shell is neither zsh nor bash, or its startup files take more than ten seconds | Ask finds no agent. |
| Your `codex` or `claude` is only inside another app, or is an alias, not in the `PATH` of your terminal | Ask does not find it. |
| You install an agent, or change what your terminal gives it, while Gatekeeper is open | Restart Gatekeeper. |
| Your organization adds its own hooks to Codex or Claude Code, or you turned on their tracing or telemetry | They run in Ask as in your terminal, and can see what you write, the results you share, what the agent answers, and the table and column names used to suggest questions before you send a message. |
| Your organization installs a plugin in Claude Code, or allows only the MCP servers it approved | Ask says that Claude couldn’t run safely. Use another agent. |
| You use a Claude Code older than 2.1.326 | Ask says that Claude couldn’t start. Update it. |
| Your sign-in or your gateway is written only in your own Claude Code settings file | Ask does not see it. Export it in your shell instead. |
| Another of your Claude sessions writes to the one of Ask | The reply ends. Ask again. |
| Claude reads six or more very large shared results at once | It can keep them in files of its own, in its folder on this Mac, as in your terminal. |
| A connection drops just as you send a message | Ask can show a delivery warning even when the message never left. Check the conversation before sending again. |
| You choose another agent while a new question is written but not sent | The question stays written, for the agent you chose. It does not leave before you click **Send**. |
| A saved **Before connecting** command is needed | Choose **Connect** before sending a question or loading the catalog. Browsing alone never starts the command. |
| Your table and column names take more than 40,000 characters in the prompt | Only whole tables that fit are considered. If the names exceed 900 KiB on the private channel, Ask skips suggestions. |
| Table names repeat in different schemas, or a name looks like an instruction | The agent can misinterpret a name or suggest a question the data cannot answer. Read it before sending. |
| New readable tables or partitions appear regularly | Each change of names can use quota on the next visit to Ask. |
| An agent fails to prepare questions or you disconnect while it prepares them | Both agents wait 24 hours before trying again for the same table and column names on this connection. You can still send a message. |
| You restore the history without the matching Keychain | Earlier questions and replies no longer open. Their requests stay in the Audit Trail. |
| You remove a connection | Its conversations are no longer reachable. Their text stays sealed on this Mac. |
| You hide or cover Gatekeeper just as a minute without mouse or keyboard ends in Ask | A waiting request may open in Queue only when you come back. |
| Ask cannot confirm delivery of your first question and you try again or edit it | A refused retry can clear the warning. It can also return on text you have not sent. Check your conversations before sending again. |
| You leave a very long conversation while reading its earlier messages | You can come back at another place. Choose **Show earlier messages** again. Requests waiting there stay in Queue. |
| You fold SQL before seeing the end of the statement | **Approve** stays disabled. Open **SQL** to see how far to scroll. |
| A check redraws the request while the **SQL** control has keyboard focus | The statement stays open or folded, but the control loses focus. |
| You leave the conversation or the agent revises the paragraph with new text | **New text below** can disappear. The reply stays in the conversation. |
| You jump to new text, leave with the last line just in view and get more text while away | You can return at the end of the reply. Scroll up to find the first new line. |
| You select text as the agent finishes or extends the formatting marks around it | Those marks can appear in the selection or disappear from it. Wait for the reply to finish before copying. |
| Your agent stops or reaches its usage limit while it replies about a decision | The result stays in its card. If the agent can no longer read it, asking again may not help. |
| You share one result and the agent cannot start, needs sign-in, reaches its limit or misses its ten minutes, or the service restarts | The card still says Shared. The result was available to the agent, even if it never read it. You can still see the result but cannot share it again. |
| You withdraw access and later grant it again | Results from the earlier grant stay private. |
| A saved failure has no separate primary database message | You can read the note, but cannot share it with the agent. |
