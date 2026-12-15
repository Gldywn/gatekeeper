# Standalone service

`startAppService` runs only when called. Give it canonical absolute paths to two
existing owner-only directories, an Ed25519 private key, the app version and a
dedicated duplex stream from the native host. The directories may be the same.
The host owns the lifetime of the service. Closing the stream stops it.

`stateDir/app.sqlite` holds the queue and registration digests on one exclusive
SQLite connection. `socketDir/relay.sock` accepts authenticated relay streams.
Startup waits for migration, the first sweep and the private listener. A busy
store or socket fails startup. The launcher must never unlink a live socket.

Each stream gets a new MCP session. The only tool is `set_session_label`.
A restart preserves registrations and drops unreferenced sessions. Sessions
referenced by history keep their attribution and cannot reconnect.

`service.test.ts` supplies the native peer in process. The returned context,
registry and sessions are internal to the service. No control commands are
exposed yet. The separate `transports.test.ts` harness still exercises HTTP and
relay behavior with the original test runtime.
