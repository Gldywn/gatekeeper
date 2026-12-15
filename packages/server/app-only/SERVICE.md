# Standalone service

`startAppService` runs only when called. Give it canonical absolute paths to two
existing owner-only directories, an Ed25519 private key, the app version and a
dedicated duplex stream from the native host. The directories may be the same.
The host owns the lifetime of the service. Closing the stream stops it.
The host must also exclude ACLs granting other users access to either directory
or its contents. The service checks ownership and mode bits only.

`stateDir/app.sqlite` holds the queue and registration digests on one exclusive
SQLite connection. `socketDir/relay.sock` accepts authenticated relay streams.
Startup waits for migration, the first sweep and the private listener. A busy
store or socket fails startup immediately. Wait for the previous child to exit
before relaunching. Control EOF alone does not mean shutdown has finished.
After a crash, the launcher must verify ownership and exclude concurrent starts
before removing a stale socket. Never unlink a live or unidentified endpoint.

Each stream gets a new MCP session. Call `set_session_label` before proposing SQL.
A restart preserves registrations and drops unreferenced sessions. Sessions
referenced by history keep their attribution and cannot reconnect.

## Targeted requests

`submit_targeted_query` takes the exact saved name in `target` (up to 200 UTF-16
code units), one `sql` statement and optional `intent` and `idempotency_key`.
Each new request returns a pending
ticket. Missing, ambiguous and declined destinations get the same rejection on
follow-up. No tool lists profiles or uses the currently displayed database.

The reservation and its `request_targets` row commit together. The row records
the registration, original name, profile ID and destination revision. A retry in
the same session must match the SQL, name and stored binding. It never looks up
the name again. Never resubmit automatically after losing a reply.

Only the in-process test peer supplies `testProfiles` and releases requests from
their separate waiting scope to a profile revision. No command executes SQL.
The 32 open requests per session and 15-minute lifetime include permission waits.
`poll_results` and `get_query_result` can wait up to 25 seconds. With 32 calls
already waiting in the session, further calls return immediately. Disconnecting
stops the wait. A poll returns every open ticket and the latest 200 decisions
from the last ten minutes. If `truncated` is true, use `get_query_result` for
older tickets. Only `cancel_query` withdraws a pending or leased request.
Approved rows are available for ten minutes, including on retries.

## Administration

Only the inherited stream accepts administration commands. Send one JSON object
per line (up to 1 MiB) and read one reply per line, in order. A rejected command
returns `null`. An oversized line closes the channel. The host gets no database
handle or registry.

| `command` | Other fields | Reply |
| --- | --- | --- |
| `register` | `channel` (`relay` or `https`) | `registrationId`, `secret` |
| `list` | None | `accesses` with each `registrationId` and `channel` |
| `renew` | `registrationId` | `secret` |
| `revoke` | `registrationId` | `{}` even if already absent |
| `setIdentity` | `cert`, `key` (PEM) | `url` |

Only a digest survives issuance or renewal. Renewal keeps the ID and disconnects
relay streams. HTTPS sessions require the new secret on the next request.
Revocation closes every session for that ID. A new registration gets a new ID.

Only tests supply `testHttps` to enable `setIdentity`. The certificate must
match the loopback IP and private key. A repeat returns the same URL. A different
certificate requires a restart. No trust store changes are needed.
