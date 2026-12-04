import { describe, expect, it, vi } from "vitest";

vi.mock("@beekeeperstudio/plugin", () => ({}));

import { host as beekeeper } from "./beekeeper";
import { type GatekeeperHost, HOST_OPS } from "./contract";
import { sqlExecution } from "./sql";

function operation(target: GatekeeperHost, op: string): unknown {
  const [group, name] = op.split(".");
  const first = (target as unknown as Record<string, unknown>)[group];
  return name === undefined ? first : (first as Record<string, unknown>)[name];
}

describe("both hosts answer every operation of the contract", () => {
  it("Beekeeper", () => {
    for (const op of HOST_OPS) expect(typeof operation(beekeeper, op), op).toBe("function");
    expect(typeof beekeeper.on).toBe("function");
  });

  it("preview", async () => {
    // The preview host reads its scenario from the URL and installs its broker on window.
    vi.stubGlobal("location", new URL("http://127.0.0.1:5199/preview/index.html"));
    vi.stubGlobal("window", {});
    try {
      const { host: preview } = await import("../../preview/host");
      for (const op of HOST_OPS) expect(typeof operation(preview, op), op).toBe("function");
      expect(typeof preview.on).toBe("function");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a host that can only run SQL", () => {
  const proposal = { id: "req_0123456789ab", sql: "SELECT 1", expiresAt: Date.now() + 60_000 };

  function setup() {
    const broker = {
      executing: vi.fn(async () => true),
      withdrawExecution: vi.fn(async () => false),
    };
    const run = vi.fn(async (_sql: string) => ({ results: [{ rows: [{ one: 1 }] }] }));
    return { broker, run, execution: sqlExecution({ broker, run, engine: () => "postgresql" }) };
  }

  it("refuses a request it never received, before any broker or database call", async () => {
    const { broker, run, execution } = setup();
    expect(await execution.commit({ requestId: proposal.id, leaseId: "l" })).toEqual({ ok: false });
    expect(broker.executing).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("runs the text it received once, and sends no stop after the run settled", async () => {
    const { run, execution } = setup();
    execution.remember(proposal);
    const commit = await execution.commit({ requestId: proposal.id, leaseId: "l" });
    if (!commit.ok) throw new Error("commit refused");
    const rows = await execution.run({ attemptId: commit.attemptId, stoppable: true });
    expect(rows.rows).toEqual([{ one: 1 }]);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toMatch(
      /^\/\* gatekeeper req_0123456789ab [0-9a-f]{12} \*\/ SELECT 1$/,
    );
    await expect(execution.run({ attemptId: commit.attemptId, stoppable: true })).rejects.toThrow();
    expect(await execution.stop({ attemptId: commit.attemptId })).toEqual({ kind: "notFound" });
    expect(run).toHaveBeenCalledOnce();
  });

  it("revokes a withdrawn attempt even when the broker refuses the withdrawal", async () => {
    const { run, execution } = setup();
    execution.remember(proposal);
    const commit = await execution.commit({ requestId: proposal.id, leaseId: "l" });
    if (!commit.ok) throw new Error("commit refused");
    expect(await execution.withdraw({ attemptId: commit.attemptId })).toBe(false);
    await expect(
      execution.run({ attemptId: commit.attemptId, stoppable: false }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
