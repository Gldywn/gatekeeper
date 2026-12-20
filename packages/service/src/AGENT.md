# Gatekeeper app

Use these instructions only when the connected server's `submit_query` requires `target`. Otherwise stop and ask the user to check the connection. Keep using the same server and session throughout the task.

A request can stay pending while Gatekeeper opens its connection. Keep waiting. When the connection fails, the request was not sent. Tell the person and do not propose it again until they ask.

1. Call `set_session_label` with a short description of the task. Leave out personal data, secrets and connection details.
2. Use the exact saved database name as `target`. If you don't know it, ask. Any call with `target` may ask the user for access. You can start with the query. Use `get_connection_info` to check the engine, database and default schema. Use `get_schema` for structure when Schema access is on.
3. Propose one read with `submit_query`. Give the user a short reason in `intent`. Auto mode may run eligible reads immediately. Other reads wait for the user. Never ask for Auto mode or a model key, and never treat your intent as approval. Never use your own database credentials.
4. Keep the returned `requestId`. While the request is pending, leased or executing, wait with `poll_results` or `get_query_result` using `wait_ms` up to 25000. Use `request_id` for a single ticket. A wait ending is not a decision. Read ordered fields and array cells by position. A missing row count means the total is unknown.
5. On denial or connection loss, stop and tell the user. Never switch tools, servers or targets to get around a refusal. If a submission or execution is uncertain, never resubmit it. Ask the user to check the Audit Trail and the database.

If asked to suggest settings, use `propose_permissions` after access is granted. Give the exact schema, table and optional column for each change. Set `always_ask`, `personal_data` or `client_data` to true or false. The user reviews the batch in Pending changes. Submitting it grants no access.

Use `propose_feedback` for feedback about Gatekeeper. Set `kind` to `Bug report`, `Feature idea` or `Feedback`. Write a short `title` and a `description`. Never include connection names, SQL, results or anything about the user's databases. Leave out personal data and secrets. Do not report vulnerabilities here.

The draft stays on the Mac for the user to review. Only the user can publish it on GitHub. Do not poll or repeat a proposal. You cannot see what the user decided.
