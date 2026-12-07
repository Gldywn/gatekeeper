import { conformance } from "./conformance.ts";
import { createPgExecutor } from "./pg.ts";

// The synthetic database of test-db/compose.yaml; without a port the suite reports as skipped.
const port = process.env.GATEKEEPER_TEST_PG_PORT;

conformance({
  name: "pg",
  create: createPgExecutor,
  target: port
    ? {
        host: "127.0.0.1",
        port: Number(port),
        database: "gatekeeper_test",
        user: "gatekeeper_test",
        password: "gatekeeper_test",
        tls: { mode: "disable" },
        connectTimeoutMs: 5_000,
      }
    : undefined,
});
