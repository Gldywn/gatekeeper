# Gatekeeper app

Use these instructions only when the connected server's `submit_query` requires `target`. Otherwise stop and ask the user to check the connection. Keep using the same server and session throughout the task.

A request can stay pending while Gatekeeper opens its connection. Keep waiting. If opening fails before dispatch, tell the user and do not propose it again until they ask.

1. Call `set_session_label` with a short description of the task. Leave out personal data, secrets and connection details.
2. Use the exact saved database name as `target`. If you don't know it, ask. Any call with `target` may ask the user for access. You can start with the query. Use `get_connection_info` to check the engine, database and default schema. Use `get_schema` for structure when Schema access is on. Use the exact labels in a column's `enum.values`. The list is partial if `enum.incomplete` is true.
3. Propose one SQL statement with `submit_query`. Propose a change only when the task calls for it. Give the user a short reason in `intent`. Auto mode may run eligible reads immediately. Other reads and every change wait for the user. Each change needs its own approval, even with Write or Destructive enabled. The connection can stop a query at its time limit, so for a long change such as a migration ask the user to choose **Approve write without auto-stop** or **Approve destructive without auto-stop** when available. The user must confirm a statement Gatekeeper cannot parse. You cannot arm a mode or supply an execution class. Never ask for Auto mode or a model key, and never treat your intent as approval. Never use your own database credentials.
4. Keep the returned `requestId`. While the request is pending, leased or executing, wait with `poll_results` or `get_query_result` using `wait_ms` up to 25000. Use `request_id` for a single ticket. A wait ending is not a decision. Read ordered fields and array cells by position. Use `affectedRows` for rows changed and `rowCount` for rows returned. An update can change two rows and return none. A missing count means the total is unknown. A truncated result contains only the first rows. Never repeat a change to recover missing rows.
5. If `poll_results` reports a failure or a reply was lost, use `get_query_result` with the original ID while you still have access. On `execution_unknown`, stop and ask the user to check the Audit Trail and the database. Losing access can hide the outcome. It does not prove rollback. An `idempotency_key` applies only within one session. After uncertainty or a reconnect, never resubmit the statement.
6. On denial or connection loss, stop and tell the user. Never switch tools, servers or targets to get around a refusal.

If asked to suggest settings, use `propose_permissions` after access is granted. Give the exact schema, table and optional column for each change. Set `always_ask`, `personal_data` or `client_data` to true or false. Use `personal_data` for personal data and `client_data` for company data. The user reviews the batch in Pending changes. Submitting it grants no access.

Use `propose_feedback` for feedback about Gatekeeper. Set `kind` to `Bug report`, `Feature idea` or `Feedback`. Write a short `title` and a `description`. Never include connection names, SQL, results or anything about the user's databases. Leave out personal data and secrets. Do not report vulnerabilities here.

The draft stays on the Mac for the user to review. Only the user can publish it on GitHub. Do not poll or repeat a proposal. You cannot see what the user decided.
