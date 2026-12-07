// Test support only: started in a child process whose whole environment the test chooses, since
// some of it (NODE_EXTRA_CA_CERTS, NODE_PG_FORCE_NATIVE) is read only when a process or module loads.
import type { RunRequest } from "./contract.ts";
import { createPgExecutor } from "./pg.ts";

const { plainPort, tlsPort } = JSON.parse(process.argv[2]!) as {
  plainPort: number;
  tlsPort: number;
};
const base = {
  host: "127.0.0.1",
  database: "probe_db",
  user: "probe_user",
  password: "probe-secret",
  connectTimeoutMs: 5_000,
};
const request = (attemptId: string): RunRequest => ({
  attemptId,
  sql: "select 1",
  access: "read",
  deadline: Date.now() + 10_000,
  timeoutMs: 5_000,
  maxRows: 10,
  maxBytes: 1_000,
});

const plain = createPgExecutor({ ...base, port: plainPort, tls: { mode: "disable" } });
const secure = createPgExecutor({ ...base, port: tlsPort, tls: { mode: "verify-full" } });
const outcomes = {
  plain: await plain.run(request("plain")),
  secure: await secure.run(request("secure")),
};
await Promise.all([plain.close(), secure.close()]);
process.stdout.write(JSON.stringify(outcomes));
