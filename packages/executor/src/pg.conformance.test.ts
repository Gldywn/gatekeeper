import { afterAll, describe, expect, it } from "vitest";
import { conformance } from "./conformance.ts";
import type { ExecutorConfig } from "./contract.ts";
import { native, nativeFacts } from "./native-adapter.ts";
import { createPgExecutor } from "./pg.ts";

// The synthetic database of test-db/compose.yaml; without a port the suite reports as skipped.
const port = process.env.GATEKEEPER_TEST_PG_PORT;
const target: ExecutorConfig | undefined = port
  ? {
      host: "127.0.0.1",
      port: Number(port),
      database: "gatekeeper_test",
      user: "gatekeeper_test",
      password: "gatekeeper_test",
      tls: { mode: "disable" },
      connectTimeoutMs: 5_000,
    }
  : undefined;

conformance({ name: "pg", create: createPgExecutor, target });
if (process.env.GATEKEEPER_TEST_NATIVE === "1") {
  if (!target) throw new Error("Missing conformance target");
  conformance({ name: "libpq", create: native, target, prepareCode: "0A000" });
  it("finds review columns in the original search path under the read role", () => {
    expect(nativeFacts(target, "products")).toMatchObject([
      { name: "products", columns: expect.arrayContaining(["id", "sku"]) },
    ]);
  });
}

// Settings of this executor's sessions, beyond the contract: the server applies the startup ones.
describe.skipIf(!target)("pg: session settings", () => {
  const executor = target && createPgExecutor(target);
  afterAll(() => executor?.close());

  it("runs with read-only as the default and an idle limit inside the transaction", async () => {
    expect(
      await executor!.run({
        attemptId: `settings-${Date.now()}`,
        sql: `select current_setting('default_transaction_read_only'),
                     current_setting('idle_in_transaction_session_timeout')`,
        access: "read",
        deadline: Date.now() + 60_000,
        timeoutMs: 10_000,
        maxRows: 10,
        maxBytes: 1_000,
      }),
    ).toMatchObject({ ok: true, rows: [["on", "5s"]] });
  });
});
