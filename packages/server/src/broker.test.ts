import { readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { PLUGIN_REQUEST_HEADERS } from "@gatekeeper/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBroker } from "./broker.js";
import { PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS } from "./config.js";
import { connectionScopeKey } from "./connection.js";
import { AUTO_POLICY, EvaluationError } from "./evaluator.js";
import { getQueryResult, pollResults, ringDue } from "./service.js";
import type { StoreContext } from "./store/db.js";
import { RequestStore } from "./store.js";

const TOKEN = "test-capability-token";
// The broker only serves loopback Host headers, and it builds the expected pair from
// the configured port; the listener itself takes an ephemeral one so tests never
// collide with a real broker.
const HOST = "127.0.0.1:9999";
// The host every authenticated call speaks for unless a test names another; it holds the lease
// from the start, so each route test exercises its route, not the hand-over.
const HOST_ID = "plug_test";
const SNAPSHOT = { connectionName: "test", databaseType: "postgresql", databaseName: "test" };
const SCOPE = connectionScopeKey(SNAPSHOT);

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let store: RequestStore;
let server: ReturnType<typeof createBroker>;
let port = 0;
let generation = 0;
const evaluator = vi.fn();
const keyChecker = vi.fn();
const evaluatorChecker = vi.fn();
const notify = vi.fn();
const notifier = { active: true, sounds: true, probe: () => {}, notify, remind: vi.fn() };

function call(
  method: string,
  path: string,
  opts: {
    token?: string;
    body?: unknown;
    host?: string | null;
    generation?: number | null;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const host = opts.host === undefined ? HOST_ID : opts.host;
  const gen = opts.generation === undefined ? generation : opts.generation;
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          Host: HOST,
          ...(opts.token && host !== null ? { "X-Gatekeeper-Host": host } : {}),
          ...(opts.token && gen !== null ? { "X-Gatekeeper-Generation": String(gen) } : {}),
          ...opts.headers,
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

beforeEach(async () => {
  // Read late, so a test can move the clock with fake timers.
  store = new RequestStore({ now: () => Date.now() });
  evaluator.mockReset();
  keyChecker.mockReset();
  evaluatorChecker.mockReset();
  notify.mockReset();
  const grant = store.takeLease(HOST_ID, { connection: SNAPSHOT }, 30_000);
  generation = grant.held ? grant.generation : 0;
  server = createBroker(store, TOKEN, evaluator, keyChecker, notifier, evaluatorChecker);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  store.close();
});

function mint(): string {
  const code = store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS);
  if (!code) {
    throw new Error("expected a code");
  }
  return code.code;
}

// Reserves an execution the way the plugin does; its result has to name the attempt.
async function execute(
  id: string,
  leaseId: string | null,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const reply = await call("POST", "/executing", { token: TOKEN, body: { id, leaseId, ...extra } });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body).attemptId;
}

// A newer writer can share the queue without exposing its scope to text readers.
function useOpaqueScope(id: string, scope = SCOPE) {
  const { db } = (store as unknown as { ctx: StoreContext }).ctx;
  db.prepare("UPDATE requests SET connection = ? WHERE id = ?").run(Buffer.from(scope), id);
  const read = () => db.prepare("SELECT * FROM requests WHERE id = ?").get(id);
  expect(read()).toMatchObject({ connection: Buffer.from(scope) });
  return read;
}

describe("requests with a non-text scope", () => {
  it.each([true, false])("keeps periodic alerts untouched (deferred: %s)", (defer) => {
    if (defer) store.stampAuto(SCOPE);
    const { request, deferred } = store.submitNew({ sessionId: "s1", sql: "SELECT 1" });
    expect(deferred).toBe(defer);
    const read = useOpaqueScope(request.id);
    const before = read();
    const remind = vi.fn();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(request.expiresAt - 1);
      ringDue(store, { ...notifier, remind });
      expect(notify).not.toHaveBeenCalled();
      expect(remind).not.toHaveBeenCalled();
      expect(read()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses even the current holder and session without changing the row", async () => {
    store.stampAuto(SCOPE);
    const input = { sessionId: "s1", sql: "SELECT 1", idempotencyKey: "retry" };
    const { request, deferred } = store.submitNew(input);
    expect(deferred).toBe(true);
    const { id, leaseId } = store.claimNext(HOST_ID, 30_000, SCOPE)!;
    expect(id).toBe(request.id);
    const read = useOpaqueScope(id);
    const before = read();
    const body = { id, leaseId, status: "rejected" };
    for (const path of ["/lease/renew", "/executing", "/result"]) {
      const reply = await call("POST", path, { token: TOKEN, body });
      expect(reply.status, path).toBe(404);
      expect(JSON.parse(reply.body)).toMatchObject({ code: "NOT_FOUND" });
      if (path === "/lease/renew") expect(JSON.parse(reply.body).state).toBeNull();
    }
    expect((await call("GET", `/pending?attention=${id}`, { token: TOKEN })).status).toBe(204);
    expect(notify).not.toHaveBeenCalled();
    expect(store.listInflight(HOST_ID, SCOPE)).toEqual([]);
    expect(store.listSessionRequests("s1")).toEqual([]);
    expect(() => store.getForSession(id, "s1")).toThrow("NOT_FOUND");
    expect(() => store.cancel(id, "s1")).toThrow("NOT_FOUND");
    expect(() => store.submit(input)).toThrow("IDEMPOTENCY_MISMATCH");
    expect(read()).toEqual(before);
  });

  it("cannot withdraw or settle even with the right execution attempt", async () => {
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const { id, leaseId } = store.claimNext(HOST_ID, 30_000, SCOPE)!;
    const attemptId = await execute(id, leaseId);
    const read = useOpaqueScope(id);
    const before = read();
    const body = { id, leaseId, attemptId, status: "approved", rows: [] };
    for (const path of ["/execution/withdraw", "/result"]) {
      const reply = await call("POST", path, { token: TOKEN, body });
      expect(reply.status, path).toBe(404);
    }
    expect(read()).toEqual(before);
  });
});

describe("plugin-only automatic evaluation", () => {
  function payload() {
    const conn = {
      connectionName: "test",
      databaseType: "postgresql",
      databaseName: "test",
      schema: "public",
      readOnly: false,
      mode: "read",
    };
    store.setConnection(conn);
    store.submit({ sessionId: "s1", sql: "SELECT quantity FROM public.products LIMIT 10" });
    const proposal = store.claimNext("plug_test", 30000, connectionScopeKey(conn))!;
    return {
      id: proposal.id,
      leaseId: proposal.leaseId,
      scope: connectionScopeKey(conn),
      key: "synthetic-key",
      model: "jev-1.13.0",
      policy: "auto-v10",
      input: {
        dialect: "postgresql",
        sql: "SELECT quantity FROM public.products LIMIT 10",
        dependencies: [
          {
            schema: "public",
            table: "products",
            column: "quantity",
            type: "int4",
            usage: "output",
          },
        ],
      },
    };
  }
  function answer(digest: string) {
    return {
      provider: "typesafe",
      model: "jev-1.13.0",
      policy: "auto-v10",
      sqlDigest: digest,
      evaluatedAt: Date.now(),
      eligible: true,
      reasons: [],
      probabilities: {
        personal_disclosure: 0,
        secret_disclosure: 0,
        organization_disclosure: 0,
        insufficient_context: 0,
      },
    };
  }
  it("rejects a non-text scope before inference", async () => {
    const body = payload();
    useOpaqueScope(body.id);
    expect((await call("POST", "/evaluate", { token: TOKEN, body })).status).toBe(409);
    expect(evaluator).not.toHaveBeenCalled();
  });

  it("requires authentication and a matching live lease before inference", async () => {
    const body = payload();
    expect((await call("POST", "/evaluate", { body })).status).toBe(401);
    expect(
      (await call("POST", "/evaluate", { token: TOKEN, body: { ...body, leaseId: "wrong" } }))
        .status,
    ).toBe(409);
    expect(
      (await call("POST", "/evaluate", { token: TOKEN, body: { ...body, scope: "other" } })).status,
    ).toBe(409);
    expect(
      (await call("POST", "/evaluate", { token: TOKEN, body: { ...body, model: "jev-latest" } }))
        .status,
    ).toBe(400);
    expect(
      (await call("POST", "/evaluate", { token: TOKEN, body: { ...body, policy: "auto-beta-8" } }))
        .status,
    ).toBe(400);
    expect(evaluator).not.toHaveBeenCalled();
  });
  it("refuses a host that does not hold the lease, before and after inference", async () => {
    const body = payload();
    for (const who of [{ host: "other-host" }, { generation: generation + 1 }]) {
      const reply = await call("POST", "/evaluate", { token: TOKEN, body, ...who });
      expect([reply.status, JSON.parse(reply.body).code]).toEqual([409, "NOT_HOLDER"]);
    }
    expect(evaluator).not.toHaveBeenCalled();
    // Handed over while the provider answers: nothing is recorded, nothing is issued.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      evaluator.mockImplementation(async (_input, _key, _signal, digest) => {
        vi.setSystemTime(Date.now() + 31_000);
        expect(store.takeLease("other-host", { connection: SNAPSHOT }, 30_000).held).toBe(true);
        return answer(digest);
      });
      const late = await call("POST", "/evaluate", { token: TOKEN, body });
      expect([late.status, JSON.parse(late.body).code]).toEqual([409, "NOT_HOLDER"]);
    } finally {
      vi.useRealTimers();
    }
    expect(store.get(body.id)?.policy ?? {}).not.toHaveProperty("evaluation");
  });
  it("uses only issued decisions and stores attribution through result purging", async () => {
    const body = payload();
    evaluator.mockImplementation(async (_input, _key, _signal, digest) => answer(digest));
    const evaluated = await call("POST", "/evaluate", { token: TOKEN, body });
    expect(evaluated.status).toBe(200);
    const approval = { source: "automatic", evaluation: JSON.parse(evaluated.body) };
    const forged = {
      ...approval,
      evaluation: { ...approval.evaluation, evaluatedAt: Date.now() + 500 },
    };
    expect(
      (
        await call("POST", "/executing", {
          token: TOKEN,
          body: { id: body.id, leaseId: body.leaseId, approval: forged },
        })
      ).status,
    ).toBe(409);
    const attemptId = await execute(body.id, body.leaseId, { approval });
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: body.id,
        leaseId: body.leaseId,
        attemptId,
        status: "approved",
        rows: [],
        fields: [],
      },
    });
    expect(store.listActivity(body.scope)[0].approval).toEqual(approval);
    expect(JSON.stringify(store.get(body.id))).not.toContain("synthetic-key");
  });
  it.each([
    ["an evaluation that records its cutoffs", true],
    ["an evaluation from before cutoffs were recorded", false],
  ])("authorizes %s only exactly as issued", async (_label, recorded) => {
    const thresholds = {
      personal_disclosure: 0.2,
      organization_disclosure: 0.15,
      secret_disclosure: 0.15,
      insufficient_context: 0.45,
    };
    evaluator.mockImplementation(async (_input, _key, _signal, digest) => ({
      ...answer(digest),
      ...(recorded ? { thresholds } : {}),
    }));
    // A fresh request and issued decision per attempt, its JSON optionally changed in transit.
    const attempt = async (change: (e: Record<string, unknown>) => void = () => {}) => {
      const body = payload();
      const issued = JSON.parse((await call("POST", "/evaluate", { token: TOKEN, body })).body);
      change(issued);
      const approval = { source: "automatic", evaluation: issued };
      return (
        await call("POST", "/executing", {
          token: TOKEN,
          body: { id: body.id, leaseId: body.leaseId, approval },
        })
      ).status;
    };
    // The plugin forwards the broker's JSON untouched, whichever version made it.
    expect(await attempt()).toBe(200);
    if (recorded) {
      expect(await attempt((e) => delete e.thresholds)).toBe(409);
      expect(
        await attempt((e) => {
          e.thresholds = { ...thresholds, personal_disclosure: 0.9 };
        }),
      ).toBe(409);
    } else {
      expect(
        await attempt((e) => {
          e.thresholds = thresholds;
        }),
      ).toBe(409);
    }
  });
  describe("the evaluator the plugin chose", () => {
    const builtIn = {
      personal_disclosure: 0.2,
      organization_disclosure: 0.15,
      secret_disclosure: 0.15,
      insufficient_context: 0.45,
    };
    const custom = { provider: "custom", model: "kev-4b", baseUrl: "http://127.0.0.1:8080" };
    const chosen = (over: Record<string, unknown>) => {
      const { model: _model, key: _key, ...rest } = payload();
      return { ...rest, evaluator: custom, cutoffs: builtIn, builtIn: false, ...over };
    };
    it("passes the choice and the user's cutoffs to the evaluator, a Custom server keyless", async () => {
      evaluator.mockImplementation(async (_input, _key, _signal, digest) => answer(digest));
      const cutoffs = { ...builtIn, personal_disclosure: 0.05 };
      const body = chosen({ cutoffs });
      expect((await call("POST", "/evaluate", { token: TOKEN, body })).status).toBe(200);
      expect(evaluator).toHaveBeenCalledWith(
        body.input,
        "",
        expect.any(AbortSignal),
        expect.any(String),
        { evaluator: custom, cutoffs, builtIn: false },
      );
    });
    it("hands an older plugin's body to TypeSafe with the built-in cutoffs", async () => {
      evaluator.mockImplementation(async (_input, _key, _signal, digest) => answer(digest));
      expect((await call("POST", "/evaluate", { token: TOKEN, body: payload() })).status).toBe(200);
      expect(evaluator.mock.calls[0][4]).toEqual({
        evaluator: { provider: "typesafe", model: "jev-1.13.0" },
        cutoffs: builtIn,
        builtIn: true,
      });
    });
    it.each([
      ["built-in cutoffs for another evaluator", { builtIn: true }],
      [
        "built-in cutoffs that differ from Gatekeeper's",
        {
          evaluator: { provider: "typesafe", model: "jev-1.13.0" },
          key: "synthetic-key",
          builtIn: true,
          cutoffs: { ...builtIn, personal_disclosure: 0.9 },
        },
      ],
      [
        "a hosted provider without a key",
        { evaluator: { provider: "typesafe", model: "jev-1.13.0" } },
      ],
      [
        "a Custom URL that is not canonical",
        { evaluator: { ...custom, baseUrl: "http://localhost:8080" } },
      ],
      [
        "plain http beyond this machine",
        { evaluator: { ...custom, baseUrl: "http://10.0.0.5:8080" } },
      ],
      ["a missing axis", { cutoffs: { personal_disclosure: 0.2 } }],
      ["a cutoff out of range", { cutoffs: { ...builtIn, secret_disclosure: 1.5 } }],
      ["a body mixing the old and new shapes", { model: "jev-1.13.0", key: "synthetic-key" }],
    ])("refuses %s before any inference", async (_label, over) => {
      const reply = await call("POST", "/evaluate", { token: TOKEN, body: chosen(over) });
      expect(reply.status).toBe(400);
      // A refused body names no model: it could not establish which one was asked.
      expect(JSON.parse(reply.body).diagnostic).toEqual({ stage: "input", policy: AUTO_POLICY });
      expect(evaluator).not.toHaveBeenCalled();
    });
    it("tests a connection with metadata only, and refuses what it would refuse to evaluate", async () => {
      evaluatorChecker.mockResolvedValue("model-missing");
      const reply = await call("POST", "/evaluate/check", {
        token: TOKEN,
        body: { evaluator: custom },
      });
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body)).toEqual({ status: "model-missing" });
      expect(evaluatorChecker).toHaveBeenCalledWith(custom, "", expect.any(AbortSignal));
      for (const body of [
        { evaluator: { ...custom, baseUrl: "http://10.0.0.5:8080" } },
        { evaluator: custom, extra: true },
      ])
        expect((await call("POST", "/evaluate/check", { token: TOKEN, body })).status).toBe(400);
      expect(evaluatorChecker).toHaveBeenCalledOnce();
    });
  });
  it.each(["auto-beta-1", "auto-beta-2", "auto-beta-3", "auto-beta-8"])(
    "preserves %s attribution for human approval without granting automatic authority",
    async (policy) => {
      const body = payload();
      const evaluation = { ...answer("a".repeat(64)), policy };
      let attemptId: string | undefined;
      for (const source of ["automatic", "human"]) {
        const result = await call("POST", "/executing", {
          token: TOKEN,
          body: { id: body.id, leaseId: body.leaseId, approval: { source, evaluation } },
        });
        expect(result.status).toBe(source === "human" ? 200 : 409);
        if (result.status === 200) attemptId = JSON.parse(result.body).attemptId;
      }
      await call("POST", "/result", {
        token: TOKEN,
        body: {
          id: body.id,
          leaseId: body.leaseId,
          attemptId,
          status: "approved",
          rows: [],
          fields: [],
        },
      });
      // A human approval that kept its evaluation is still a human one.
      expect(store.listActivity(body.scope)[0].approval).toEqual({ source: "human", evaluation });
    },
  );
  describe("the read ceiling of an automatic approval, whatever mode is armed", () => {
    // The armed mode the plugin reported, set after the proposal is claimed: it never moves
    // the connection's scope.
    const arm = (mode: string) => store.setConnection({ ...store.getConnection()!, mode });
    // An issued decision for a fresh read, then its automatic reservation with `extra` posted.
    const reserve = async (mode: string, extra: Record<string, unknown>) => {
      const body = payload();
      arm(mode);
      const evaluated = await call("POST", "/evaluate", { token: TOKEN, body });
      expect(evaluated.status).toBe(200);
      const approval = { source: "automatic", evaluation: JSON.parse(evaluated.body) };
      return (
        await call("POST", "/executing", {
          token: TOKEN,
          body: { id: body.id, leaseId: body.leaseId, approval, ...extra },
        })
      ).status;
    };
    beforeEach(() => {
      evaluator.mockImplementation(async (_input, _key, _signal, digest) => answer(digest));
    });
    it.each(["read", "write", "destructive"])("evaluates a read with %s armed", async (mode) => {
      const body = payload();
      arm(mode);
      expect((await call("POST", "/evaluate", { token: TOKEN, body })).status).toBe(200);
      expect(evaluator).toHaveBeenCalledOnce();
    });
    it.each(["read", "write", "destructive"])(
      "reserves a read declared as one with %s armed",
      async (mode) => {
        expect(await reserve(mode, { access: "read" })).toBe(200);
      },
    );
    it.each([
      ["read", "write"],
      ["read", "destructive"],
      ["write", "write"],
      ["destructive", "destructive"],
      ["destructive", "READ"],
      ["read", 1],
      ["read", null],
    ])("with %s armed, refuses an automatic approval declared as %j", async (mode, access) => {
      expect(await reserve(mode, { access })).toBe(409);
    });
    // A plugin that predates the declaration keeps the rule it was built for: Read armed.
    it.each([
      ["read", 200],
      ["write", 409],
      ["destructive", 409],
    ])(
      "keeps the Read rule when the access is not declared, with %s armed",
      async (mode, status) => {
        expect(await reserve(mode, {})).toBe(status);
      },
    );
    it.each(["write", "destructive"])(
      "keeps a read evaluated in Read usable once %s is armed during inference",
      async (mode) => {
        const body = payload();
        evaluator.mockImplementation(async (_input, _key, _signal, digest) => {
          arm(mode);
          return answer(digest);
        });
        const evaluated = await call("POST", "/evaluate", { token: TOKEN, body });
        expect(evaluated.status).toBe(200);
        expect(store.getConnection()?.mode).toBe(mode);
        const approval = { source: "automatic", evaluation: JSON.parse(evaluated.body) };
        const reserve = (access?: string) =>
          call("POST", "/executing", {
            token: TOKEN,
            body: { id: body.id, leaseId: body.leaseId, approval, access },
          });
        // Undeclared, it falls back on Read and is refused; declared a read, it is reserved.
        expect((await reserve()).status).toBe(409);
        expect((await reserve("read")).status).toBe(200);
      },
    );
    it("leaves a human approval to the armed mode whatever access it declares", async () => {
      const body = payload();
      arm("destructive");
      const reply = await call("POST", "/executing", {
        token: TOKEN,
        body: { id: body.id, leaseId: body.leaseId, access: "destructive" },
      });
      expect(reply.status).toBe(200);
    });
  });
  it.each([false, true])(
    "persists a plugin-reported hold with sent=%s outside result data",
    async (sent) => {
      const body = payload();
      const autoHold = { sent, reason: "Sensitive source or alias: email" };
      const reply = await call("POST", "/result", {
        token: TOKEN,
        body: { id: body.id, leaseId: body.leaseId, status: "rejected", autoHold },
      });
      expect(reply.status).toBe(200);
      const saved = { sent, reason: "Sensitive source or alias" };
      expect(store.get(body.id)?.policy).toMatchObject({ autoHold: saved });
      expect(store.get(body.id)?.result).not.toHaveProperty("autoHold");
      const activity = await call("GET", "/activity", { token: TOKEN });
      expect(JSON.parse(activity.body).activity[0].autoHold).toEqual(saved);
      expect(evaluator).not.toHaveBeenCalled();
    },
  );
  it("keeps why the evaluator gave no verdict, and which model was asked", async () => {
    const body = payload();
    const autoHold = {
      sent: true,
      reason: "Evaluator or metadata unavailable. Approve manually",
      failure: { stage: "http", status: 401 },
      model: "kev-latest",
    };
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: { id: body.id, leaseId: body.leaseId, status: "rejected", autoHold },
    });
    expect(reply.status).toBe(200);
    const activity = await call("GET", "/activity", { token: TOKEN });
    expect(JSON.parse(activity.body).activity[0].autoHold).toMatchObject({
      sent: true,
      failure: { stage: "http", status: 401 },
      model: "kev-latest",
    });
  });
  it.each([
    { failure: { stage: "provider said no" } },
    { failure: { stage: "http", status: 9999 } },
    { failure: { stage: "http", text: "private value" } },
    { model: "private value; rm -rf" },
  ])("drops a malformed diagnostic, keeping the hold and the decision: %o", async (extra) => {
    const body = payload();
    const autoHold = { sent: true, reason: "Metadata unavailable", ...extra };
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: { id: body.id, leaseId: body.leaseId, status: "rejected", autoHold },
    });
    expect(reply.status).toBe(200);
    expect(store.get(body.id)?.state).toBe("rejected");
    expect(store.get(body.id)?.policy).toMatchObject({
      autoHold: { sent: true, reason: "Metadata unavailable" },
    });
    expect(JSON.stringify(store.get(body.id)?.policy)).not.toMatch(/private value|9999|said no/);
  });
  it.each([
    null,
    { sent: "false", reason: "Metadata unavailable" },
    { sent: false, reason: "" },
    { sent: false, reason: "x".repeat(201) },
    { sent: false, reason: "Metadata unavailable", rows: ["private value"] },
  ])("rejects invalid hold metadata without resolving the request", async (autoHold) => {
    const body = payload();
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: { id: body.id, leaseId: body.leaseId, status: "rejected", autoHold },
    });
    expect(reply.status).toBe(400);
    expect(reply.body).not.toContain("private value");
    expect(store.get(body.id)?.state).toBe("leased");
    expect(store.get(body.id)?.policy).toBeNull();
  });
  it("does not record a hold from a stale lease", async () => {
    const body = payload();
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: body.id,
        leaseId: "wrong",
        status: "rejected",
        autoHold: { sent: false, reason: "Metadata unavailable" },
      },
    });
    expect(reply.status).toBe(409);
    expect(store.get(body.id)?.state).toBe("leased");
    expect(store.get(body.id)?.policy).toBeNull();
  });
  it("discards answers after agent cancellation and limits concurrent evaluation", async () => {
    const body = payload();
    let resolve!: (v: unknown) => void;
    evaluator.mockImplementation(
      (_input, _key, _signal, digest) =>
        new Promise((r) => {
          resolve = () => r(answer(digest));
        }),
    );
    const pending = call("POST", "/evaluate", { token: TOKEN, body });
    await vi.waitFor(() => expect(evaluator).toHaveBeenCalledOnce());
    expect((await call("POST", "/evaluate", { token: TOKEN, body })).status).toBe(409);
    store.cancel(body.id, "s1");
    resolve(null);
    expect((await pending).status).toBe(409);
  });
  it("sanitizes provider failures and never changes a manual request into rejection", async () => {
    const body = payload();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [error, diagnostic] of [
        [new Error("synthetic-key echoed by provider"), { stage: "internal" }],
        [new EvaluationError("http", 422), { stage: "http", status: 422 }],
        [new EvaluationError("response"), { stage: "response" }],
      ] as const) {
        evaluator.mockRejectedValue(error);
        const result = await call("POST", "/evaluate", { token: TOKEN, body });
        expect(result.status).toBe(503);
        expect(JSON.parse(result.body).diagnostic).toEqual(diagnostic);
        expect(result.body).not.toContain("synthetic-key");
        expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-key");
        expect(store.get(body.id)?.state).toBe("leased");
      }
    } finally {
      log.mockRestore();
    }
  });
  it("reports its own deadline as a timeout, not a cancellation", async () => {
    const body = payload();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      evaluator.mockImplementation(
        (_input, _key, signal: AbortSignal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new EvaluationError("cancelled")));
          }),
      );
      const pending = call("POST", "/evaluate", { token: TOKEN, body });
      await vi.waitFor(() => expect(evaluator).toHaveBeenCalledOnce());
      vi.advanceTimersByTime(12000);
      const result = await pending;
      expect(result.status).toBe(503);
      expect(JSON.parse(result.body).diagnostic).toEqual({ stage: "timeout" });
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });

  it("keeps a model concern in durable history after human rejection", async () => {
    const body = payload();
    evaluator.mockImplementation(async (_input, _key, _signal, digest) => ({
      ...answer(digest),
      eligible: false,
      reasons: ["Potential personal disclosure"],
      probabilities: { ...answer(digest).probabilities, personal_disclosure: 0.5 },
    }));
    expect((await call("POST", "/evaluate", { token: TOKEN, body })).status).toBe(200);
    expect(store.get(body.id)?.state).toBe("leased");
    await call("POST", "/result", {
      token: TOKEN,
      body: { id: body.id, leaseId: body.leaseId, status: "rejected", reason: "Not needed" },
    });
    expect(store.listActivity(body.scope)[0].evaluation?.reasons).toEqual([
      "Potential personal disclosure",
    ]);
  });
  it("withdraws a reservation without executing or settling the request", async () => {
    const body = payload();
    const attemptId = await execute(body.id, body.leaseId);
    expect(
      (
        await call("POST", "/execution/withdraw", {
          token: TOKEN,
          body: { id: body.id, leaseId: body.leaseId, attemptId },
        })
      ).status,
    ).toBe(200);
    expect(store.get(body.id)?.state).toBe("leased");
  });
});

describe("the poll's report", () => {
  const conn = {
    connectionName: "test",
    databaseType: "postgresql",
    databaseName: "test",
    schema: "public",
    readOnly: false,
    mode: "read",
  };
  const waits = (sql = "SELECT 1") => store.submitNew({ sessionId: "s1", sql }).deferred;
  const poll = (query = "", opts: { token?: string } = { token: TOKEN }) =>
    call("GET", `/pending${query}`, opts);

  beforeEach(() => {
    store.setConnection(conn);
  });

  it("holds every submission's alert while the plugin names what it leaves to a human", async () => {
    expect(waits()).toBe(false);
    expect((await poll("?attention=")).status).toBe(200);
    expect(waits("DELETE FROM t")).toBe(true);
    expect(waits('SELECT 1 AS "into"')).toBe(true);
  });

  // An older plugin never names requests for a human, so nobody would ring for them.
  it("leaves submissions ringing while the plugin sends no attention list", async () => {
    await poll("?attention=");
    expect(waits()).toBe(true);
    await poll();
    expect(waits("SELECT 2")).toBe(false);
  });

  it("takes no report from a poll that is not authenticated", async () => {
    expect((await poll("?attention=", {})).status).toBe(401);
    expect(waits()).toBe(false);
  });

  it("rings once for the requests handed to a human, however often they are reported", async () => {
    await poll("?attention=");
    const { request } = store.submitNew({ sessionId: "s1", sql: "SELECT 2" });
    await poll(`?attention=${request.id}`);
    await poll(`?attention=${request.id}`);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("stays silent for a request that was alerted at submission", async () => {
    const { request } = store.submitNew({ sessionId: "s1", sql: "SELECT 2" });
    await poll(`?attention=${request.id}`);
    expect(notify).not.toHaveBeenCalled();
  });

  // The list is advice about alerts: whatever another version puts there, the claim goes on.
  it("takes what it can from an odd attention list and still claims", async () => {
    await poll("?attention=");
    const many = Array.from({ length: 300 }, (_, i) => `req_${i.toString(16).padStart(12, "0")}`);
    for (const query of ["?attention=", "?attention=nope", `?attention=${many.join(",")}`]) {
      expect((await poll(query)).status).toBe(204);
    }
    expect(notify).not.toHaveBeenCalled();
    const { request } = store.submitNew({ sessionId: "s1", sql: "SELECT 2" });
    expect((await poll(`?attention=nope,${request.id}&attention=${request.id}`)).status).toBe(200);
    expect(notify).toHaveBeenCalledOnce();
    expect(store.get(request.id)?.state).toBe("leased");
  });
});

// A refused renewal used to say only "no". The plugin cannot act on that: a proposal put
// back in the pool and one killed for good both refuse, and only the second deserves a
// line in the human's resolved list.
describe("API key check", () => {
  it("answers only the paired plugin, with the provider's verdict and nothing else", async () => {
    keyChecker.mockResolvedValue("invalid");
    expect((await call("POST", "/evaluate/key", { body: { key: "k" } })).status).toBe(401);
    expect(
      (await call("POST", "/evaluate/key", { token: TOKEN, body: { key: "bad key" } })).status,
    ).toBe(400);
    const reply = await call("POST", "/evaluate/key", { token: TOKEN, body: { key: "k" } });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ status: "invalid" });
    expect(keyChecker).toHaveBeenCalledOnce();
  });
});

describe("a refused renewal reports where the request landed", () => {
  it("expires a stale proposal after releasing its lease without purging history", async () => {
    const proposal = store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const leased = store.claimNext(HOST_ID, 30_000, SCOPE)!;
    const sweep = vi.spyOn(store, "sweep");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(proposal.expiresAt + 1);
      const res = await call("POST", "/lease/renew", {
        token: TOKEN,
        body: { id: proposal.id, leaseId: leased.leaseId },
      });
      expect(res.status).toBe(409);
      expect(JSON.parse(res.body).state).toBe("expired");
      expect(sweep).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the terminal state when the agent cancelled underneath the plugin", async () => {
    const { request: proposal } = store.submitNew({ sessionId: "s1", sql: "SELECT 1" });
    const leased = store.claimNext(HOST_ID, 30_000, SCOPE);
    expect(leased?.id).toBe(proposal.id);
    store.cancel(proposal.id, "s1");

    const res = await call("POST", "/lease/renew", {
      token: TOKEN,
      body: { id: proposal.id, leaseId: leased?.leaseId },
    });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).state).toBe("cancelled");
  });

  it("names pending when the proposal is merely back in the pool", async () => {
    const { request: proposal } = store.submitNew({ sessionId: "s1", sql: "SELECT 1" });
    const leased = store.claimNext(HOST_ID, 30_000, SCOPE);

    // A stale lease id is the shape a re-offered proposal takes: the row lives on, the
    // plugin's hold on it does not.
    const res = await call("POST", "/lease/renew", {
      token: TOKEN,
      body: { id: proposal.id, leaseId: `${leased?.leaseId}-stale` },
    });

    expect(res.status).not.toBe(200);
    expect(JSON.parse(res.body).state).toBe("leased");
  });
});

// The split this whole design rests on: the page must not be readable cross-origin,
// the exchange must be. Re-unifying the two header sets would leak the token to any
// site the human visits.
describe("the CORS split", () => {
  it("serves the pairing page without Access-Control-Allow-Origin", async () => {
    const res = await call("GET", "/pair");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
  });

  it("keeps Access-Control-Allow-Origin on the exchange, which the plugin has to read", async () => {
    const res = await call("POST", "/pair/exchange", { body: { code: mint() } });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(JSON.parse(res.body)).toEqual({ token: TOKEN });
  });
});

describe("the pairing page", () => {
  it("shows the code the exchange accepts", async () => {
    const res = await call("GET", "/pair");
    const code = res.body.match(/class="code">(\d{6})</)?.[1];
    expect(Boolean(code)).toBe(true);
    const exchange = await call("POST", "/pair/exchange", { body: { code } });
    expect(exchange.status).toBe(200);
  });

  it("hands out nothing once a plugin is authenticating", async () => {
    expect((await call("GET", "/sessions", { token: TOKEN })).status).toBe(200);
    const res = await call("GET", "/pair");
    expect(res.body).toContain("Nothing to pair");
    expect(res.body).not.toMatch(/class="code"/);
  });
});

describe("the exchange", () => {
  it("refuses a wrong code and keeps the token", async () => {
    const code = mint();
    const wrong = code === "000000" ? "111111" : "000000";
    const res = await call("POST", "/pair/exchange", { body: { code: wrong } });
    expect(res.status).toBe(401);
    expect(res.body).not.toContain(TOKEN);
  });

  it("rejects a malformed code before it can cost a guess", async () => {
    const code = mint();
    for (let i = 0; i < 20; i++) {
      expect((await call("POST", "/pair/exchange", { body: { code: "12" } })).status).toBe(400);
    }
    expect((await call("POST", "/pair/exchange", { body: { code } })).status).toBe(200);
  });

  it("throttles a guesser instead of letting it grind", async () => {
    mint();
    const seen = new Set<number>();
    for (let i = 0; i < 12; i++) {
      seen.add((await call("POST", "/pair/exchange", { body: { code: "999999" } })).status);
    }
    expect(seen.has(429)).toBe(true);
  });

  // Dropped mid-body rather than buffered: this route is unauthenticated, so it never
  // gets the 32MB budget the result payloads need.
  it("caps the body it will read from an unauthenticated caller", async () => {
    await expect(
      call("POST", "/pair/exchange", { body: { code: "1".repeat(4096) } }),
    ).rejects.toThrow();
  });

  it("spends the code, so a replay is worth nothing", async () => {
    const code = mint();
    expect((await call("POST", "/pair/exchange", { body: { code } })).status).toBe(200);
    const replay = await call("POST", "/pair/exchange", { body: { code } });
    expect(replay.status).toBe(401);
    expect(replay.body).not.toContain(TOKEN);
  });
});

describe("liveness probe", () => {
  it("answers an unauthenticated caller so the plugin can tell a dead broker apart", async () => {
    const res = await call("GET", "/pair/status");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });

  it("carries CORS, since the plugin iframe has to read the answer", async () => {
    const res = await call("GET", "/pair/status");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("leaves every other route behind the capability token", async () => {
    expect((await call("GET", "/sessions")).status).toBe(401);
    expect((await call("GET", "/sessions", { token: TOKEN })).status).toBe(200);
  });

  it("refuses a non-loopback Host header", async () => {
    const res = await new Promise<Reply>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: "/pair/status",
          headers: { Host: "evil.example" },
        },
        (r) => {
          let body = "";
          r.setEncoding("utf8");
          r.on("data", (c) => {
            body += c;
          });
          r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(421);
  });
});

describe("GET /activity paging", () => {
  function decide(n: number): void {
    for (let i = 0; i < n; i++) {
      store.submit({ sessionId: "s1", sql: `SELECT ${i}` });
      const claimed = store.claimNext(HOST_ID, 30000, SCOPE)!;
      store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    }
  }

  it("serves the newest 200, says older ones exist, and continues from a cursor", async () => {
    decide(201);
    const first = JSON.parse((await call("GET", "/activity", { token: TOKEN })).body);
    expect(first.activity).toHaveLength(200);
    expect(first.more).toBe(true);
    const last = first.activity[199];
    const next = JSON.parse(
      (
        await call("GET", `/activity?before=${last.decidedAt}&beforeId=${last.id}`, {
          token: TOKEN,
        })
      ).body,
    );
    expect(next).toMatchObject({ more: false });
    expect(next.activity).toHaveLength(1);
    const ids = [...first.activity, ...next.activity].map((e: { id: string }) => e.id);
    expect(new Set(ids).size).toBe(201);
  });

  it.each([
    "?before=1",
    "?beforeId=req_000000000000",
    "?before=&beforeId=req_000000000000",
    "?before=1.5&beforeId=req_000000000000",
    "?before=-1&beforeId=req_000000000000",
    "?before=99999999999999999&beforeId=req_000000000000",
    "?before=1&beforeId=req_00000000000",
    "?before=1&before=2&beforeId=req_000000000000",
  ])("rejects the malformed cursor %s", async (query) => {
    expect((await call("GET", `/activity${query}`, { token: TOKEN })).status).toBe(400);
  });
});

describe("sensitivity record on decisions", () => {
  function claimed() {
    store.submit({ sessionId: "s1", sql: "SELECT email FROM users" });
    return store.claimNext(HOST_ID, 30000, SCOPE)!;
  }

  it("stores a well-formed record and serves it back in the audit trail", async () => {
    const c = claimed();
    const sensitivity = { pii: true, value: false, client: false };
    const attemptId = await execute(c.id, c.leaseId, { sensitivity });
    await call("POST", "/result", {
      token: TOKEN,
      body: { id: c.id, leaseId: c.leaseId, attemptId, status: "approved", rows: [], fields: [] },
    });
    const page = JSON.parse((await call("GET", "/activity", { token: TOKEN })).body);
    expect(page.activity[0].sensitivity).toEqual(sensitivity);
  });

  it.each(["/executing", "/result"])(
    "still records the decision on %s when the record is unreadable",
    async (path) => {
      const c = claimed();
      const reply = await call("POST", path, {
        token: TOKEN,
        body: { id: c.id, leaseId: c.leaseId, status: "rejected", sensitivity: { pii: "yes" } },
      });
      expect(reply.status).toBe(200);
      expect(store.get(c.id)?.state).toBe(path === "/executing" ? "executing" : "rejected");
      expect(JSON.stringify(store.get(c.id)?.policy ?? null)).not.toContain("sensitivity");
    },
  );

  it("keeps only the three flags from a newer, richer record", async () => {
    const c = claimed();
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        status: "rejected",
        sensitivity: { pii: true, value: false, client: false, columns: ["email"] },
      },
    });
    expect(store.get(c.id)?.policy).toEqual({
      sensitivity: { pii: true, value: false, client: false },
    });
  });
});

describe("load check flag on decisions", () => {
  function claimed() {
    store.submit({ sessionId: "s1", sql: "SELECT * FROM events" });
    return store.claimNext(HOST_ID, 30000, SCOPE)!;
  }
  // By id: two decisions in the same millisecond list in an order their random ids decide.
  const activity = async (id: string) =>
    JSON.parse((await call("GET", "/activity", { token: TOKEN })).body).activity.find(
      (e: { id: string }) => e.id === id,
    );

  it("keeps the flag posted with /executing through a result without it, never in the result", async () => {
    const c = claimed();
    const attemptId = await execute(c.id, c.leaseId, { heavy: true });
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        attemptId,
        status: "approved",
        rows: [{ n: 1 }],
        fields: [],
      },
    });
    expect((await activity(c.id)).heavy).toBe(true);
    // Host-side only: neither the ticket nor the session poll the agent reads carries it.
    const ticket = await getQueryResult(store, "s1", c.id);
    expect(ticket).toMatchObject({ state: "approved", terminal: { rows: [{ n: 1 }] } });
    expect(JSON.stringify(ticket)).not.toContain("heavy");
    expect(JSON.stringify(await pollResults(store, "s1"))).not.toContain("heavy");
  });

  it("records it on a rejection alone, and nothing for a value that is not exactly true", async () => {
    const c = claimed();
    await call("POST", "/result", {
      token: TOKEN,
      body: { id: c.id, leaseId: c.leaseId, status: "rejected", declinedBy: "load", heavy: true },
    });
    expect(store.get(c.id)?.policy).toMatchObject({ heavy: true, declinedBy: "load" });
    const d = claimed();
    await call("POST", "/result", {
      token: TOKEN,
      body: { id: d.id, leaseId: d.leaseId, status: "rejected", heavy: "true" },
    });
    expect(store.get(d.id)?.policy ?? {}).not.toHaveProperty("heavy");
    expect(await activity(d.id)).not.toHaveProperty("heavy");
  });

  it("survives a withdrawn attempt while the flags follow the next decision", async () => {
    const c = claimed();
    const attemptId = await execute(c.id, c.leaseId, {
      heavy: true,
      sensitivity: { pii: false, value: false, client: false },
    });
    await call("POST", "/execution/withdraw", {
      token: TOKEN,
      body: { id: c.id, leaseId: c.leaseId, attemptId },
    });
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        status: "rejected",
        sensitivity: { pii: true, value: false, client: false },
      },
    });
    const entry = await activity(c.id);
    expect(entry.heavy).toBe(true);
    expect(entry.sensitivity).toEqual({ pii: true, value: false, client: false });
  });
});

describe("the server identity header", () => {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  const identity = (res: Reply) =>
    JSON.parse(decodeURIComponent(String(res.headers["x-gatekeeper-server"])));

  it("names the build on authenticated answers, with or without a body", async () => {
    const roster = await call("GET", "/sessions", { token: TOKEN });
    const empty = await call("GET", "/pending", { token: TOKEN });
    expect(roster.status).toBe(200);
    expect(empty.status).toBe(204);
    for (const res of [roster, empty]) {
      expect(identity(res).version).toBe(version);
      expect(res.headers["access-control-expose-headers"]).toBe("X-Gatekeeper-Server");
    }
  });

  it("stays on an authenticated failure", async () => {
    const res = await call("GET", "/no-such-route", { token: TOKEN });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(identity(res).version).toBe(version);
  });

  it("is never sent before the bearer check", async () => {
    const unauthenticated = [
      await call("GET", "/sessions"),
      await call("GET", "/pair/status"),
      await call("OPTIONS", "/pending"),
      await call("GET", "/pair"),
      await call("POST", "/pair/exchange", { body: { code: "000000" } }),
    ];
    for (const res of unauthenticated) {
      expect(res.headers["x-gatekeeper-server"]).toBeUndefined();
    }
  });
});

describe("kept results", () => {
  const sealed = Buffer.alloc(64, 7).toString("base64");
  const conn = (name: string) => ({
    connectionName: name,
    databaseType: "postgresql",
    databaseName: name,
    schema: "public",
    readOnly: false,
    mode: "read",
  });

  function claimed(name = "alpha") {
    store.setConnection(conn(name));
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    return store.claimNext("plug_test", 30000, connectionScopeKey(conn(name)))!;
  }

  async function approve(archive?: unknown) {
    const c = claimed();
    const attemptId = await execute(c.id, c.leaseId);
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        attemptId,
        status: "approved",
        rows: [{ a: 1 }],
        fields: [{ name: "a" }],
        archive,
      },
    });
    return { id: c.id, reply };
  }

  it("stores the sealed rows with the decision and serves them back still sealed", async () => {
    const { id, reply } = await approve(sealed);
    expect(reply.status).toBe(200);
    const page = JSON.parse((await call("GET", "/activity", { token: TOKEN })).body);
    expect(page.activity[0]).toMatchObject({ id, kept: true });
    const read = await call("GET", `/results/${id}`, { token: TOKEN });
    expect(read.status).toBe(200);
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(read.body)).toEqual({ payload: sealed });
  });

  it("hides the same archive by id when the scope contains the same bytes as a BLOB", async () => {
    const { id } = await approve(sealed);
    const read = () => call("GET", `/results/${id}`, { token: TOKEN });
    expect((await read()).status).toBe(200);
    useOpaqueScope(id, connectionScopeKey(conn("alpha")));
    expect((await read()).status).toBe(404);
  });

  it.each([
    ["not base64", "not base64!"],
    ["too short", Buffer.alloc(8).toString("base64")],
    ["not a string", 42],
  ])("records the decision without rows when the archive is %s", async (_, archive) => {
    const { id, reply } = await approve(archive);
    expect(reply.status).toBe(200);
    expect(store.get(id)?.state).toBe("approved");
    expect((await call("GET", `/results/${id}`, { token: TOKEN })).status).toBe(404);
  });

  it("accepts an archive of exactly 9 MiB and drops one byte more, delivering both", async () => {
    const limit = 9 * 1024 * 1024;
    const fits = await approve(Buffer.alloc(limit, 1).toString("base64"));
    const over = await approve(Buffer.alloc(limit + 1, 1).toString("base64"));
    expect([fits.reply.status, over.reply.status]).toEqual([200, 200]);
    expect(store.get(over.id)?.state).toBe("approved");
    const page = JSON.parse((await call("GET", "/activity", { token: TOKEN })).body);
    const kept = Object.fromEntries(
      page.activity.map((e: { id: string; kept: boolean }) => [e.id, e.kept]),
    );
    expect(kept).toEqual({ [fits.id]: true, [over.id]: false });
  });

  it("answers 401 without the token and the same 404 out of scope, unknown or malformed", async () => {
    const { id } = await approve(sealed);
    expect((await call("GET", `/results/${id}`)).status).toBe(401);
    store.setConnection(conn("beta"));
    expect((await call("GET", `/results/${id}`, { token: TOKEN })).status).toBe(404);
    expect((await call("GET", "/results/req_000000000000", { token: TOKEN })).status).toBe(404);
    expect((await call("GET", "/results/req_zz", { token: TOKEN })).status).toBe(404);
  });

  it("records who declined, and drops an author it does not know", async () => {
    const human = claimed();
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: human.id,
        leaseId: human.leaseId,
        status: "rejected",
        reason: "no",
        declinedBy: "human",
      },
    });
    const unknown = claimed();
    await call("POST", "/result", {
      token: TOKEN,
      body: { id: unknown.id, leaseId: unknown.leaseId, status: "rejected", declinedBy: "someone" },
    });
    expect(store.get(human.id)?.policy).toMatchObject({ declinedBy: "human" });
    expect(JSON.stringify(store.get(unknown.id)?.policy ?? null)).not.toContain("declinedBy");
  });
});

describe("GET /activity limit", () => {
  function decide(n: number): void {
    for (let i = 0; i < n; i++) {
      store.submit({ sessionId: "s1", sql: `SELECT ${i}` });
      const claimed = store.claimNext(HOST_ID, 30000, SCOPE)!;
      store.resolve(claimed.id, claimed.leaseId!, { status: "rejected", reason: "no" });
    }
  }

  it.each([
    ["3", 3, true],
    ["0", 1, true],
    ["500", 5, false],
  ])("serves ?limit=%s as %i entries", async (limit, length, more) => {
    decide(5);
    const page = JSON.parse((await call("GET", `/activity?limit=${limit}`, { token: TOKEN })).body);
    expect(page.activity).toHaveLength(length);
    expect(page.more).toBe(more);
  });

  it.each(["?limit=", "?limit=abc", "?limit=1.5", "?limit=-1", "?limit=1&limit=2"])(
    "rejects the malformed limit %s",
    async (query) => {
      expect((await call("GET", `/activity${query}`, { token: TOKEN })).status).toBe(400);
    },
  );
});

describe("host identity", () => {
  it("refuses an authenticated call that names no host, still counting it as a host that pairs by code", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const host of [null, "short", "has space in it", "x".repeat(65)]) {
        const reply = await call("GET", "/sessions", { token: TOKEN, host });
        expect(reply.status).toBe(409);
        expect(JSON.parse(reply.body)).toEqual({
          error: "host identity required",
          code: "HOST_REQUIRED",
        });
      }
      expect(log.mock.calls).toEqual([
        [
          "[gatekeeper] refused a client that sends no host identity. Update the Gatekeeper plugin.",
        ],
      ]);
      // A plugin from before the lease still keeps a pairing code from being handed out.
      expect(store.pairedAt()).not.toBeNull();
      expect(store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS)).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it("lets a browser send the host headers", async () => {
    const reply = await call("OPTIONS", "/host/lease");
    const allowed = String(reply.headers["access-control-allow-headers"]).split(/,\s*/);
    expect(allowed).toEqual(
      expect.arrayContaining([
        "X-Gatekeeper-Host",
        "X-Gatekeeper-Generation",
        "X-Gatekeeper-Pairing",
      ]),
    );
  });

  it("allows every request header the plugin sends", async () => {
    const reply = await call("OPTIONS", "/pending");
    const allowed = String(reply.headers["access-control-allow-headers"])
      .toLowerCase()
      .split(/,\s*/);
    for (const name of Object.keys(PLUGIN_REQUEST_HEADERS)) {
      expect(
        allowed,
        "A new request header breaks an older server's CORS preflight. Stage it: the oldest server in the window must allow it first (docs/ARCHITECTURE.md, Compatibility).",
      ).toContain(name.toLowerCase());
    }
    expect(
      allowed.sort(),
      "Keep allowing a header until no plugin in the window sends it (docs/ARCHITECTURE.md, Compatibility).",
    ).toEqual([
      "authorization",
      "content-type",
      "x-gatekeeper-connection",
      "x-gatekeeper-generation",
      "x-gatekeeper-host",
      "x-gatekeeper-pairing",
    ]);
  });
});

describe("POST /host/lease", () => {
  const lease = (host: string, body: unknown) =>
    call("POST", "/host/lease", { token: TOKEN, host, generation: null, body });

  it("resumes the holder, keeps another host on standby, and asks a new one for its context", async () => {
    const resumed = await lease(HOST_ID, { name: "Beekeeper Studio" });
    expect(resumed.status).toBe(200);
    expect(Object.keys(JSON.parse(resumed.body)).sort()).toEqual([
      "expiresAt",
      "generation",
      "held",
    ]);
    expect(JSON.parse(resumed.body)).toMatchObject({ held: true, generation });
    expect(JSON.parse((await lease("other-host", { connection: SNAPSHOT })).body)).toEqual({
      held: false,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      const refused = await lease("other-host", {});
      expect(refused.status).toBe(409);
      expect(JSON.parse(refused.body)).toEqual({
        error: "connection snapshot required",
        code: "SNAPSHOT_REQUIRED",
      });
      const granted = JSON.parse((await lease("other-host", { connection: SNAPSHOT })).body);
      expect(granted).toMatchObject({ held: true, generation: generation + 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes no connection on a resume, and says settling when no other host is in the way", async () => {
    expect(
      JSON.parse(
        (await lease(HOST_ID, { connection: { ...SNAPSHOT, connectionName: "late" } })).body,
      ).held,
    ).toBe(true);
    expect(store.getConnection()).toMatchObject(SNAPSHOT);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      store.submit({ sessionId: "s1", sql: "SELECT 1" });
      store.claimNext("plugin_0a1b2c3d4e5f", 30_000, SCOPE);
      expect(JSON.parse((await lease("other-host", { connection: SNAPSHOT })).body)).toEqual({
        held: false,
        settling: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "" },
    { name: "x".repeat(65) },
    { name: "tab\there" },
    { connection: { ...SNAPSHOT, hostKind: "Not A Kind" } },
    { connection: { ...SNAPSHOT, profileId: "has space" } },
    { connection: "not an object" },
  ])("refuses a malformed declaration: %o", async (body) => {
    expect((await lease("other-host", body)).status).toBe(400);
  });

  it("refuses a malformed scope field on /connection rather than dropping it", async () => {
    const reply = await call("POST", "/connection", {
      token: TOKEN,
      body: { ...SNAPSHOT, hostKind: "UPPER" },
    });
    expect(reply.status).toBe(400);
    expect(store.getConnection()).toMatchObject(SNAPSHOT);
  });
});

describe("a host that does not hold the lease", () => {
  // Every table a refused call could write, the pairing row (presence) aside. Read through the
  // store's own handle: no public reader returns the alert stages or the lease row.
  const state = () => {
    const { db } = (
      store as unknown as { ctx: { db: { prepare(sql: string): { all(): unknown } } } }
    ).ctx;
    return JSON.stringify(
      ["requests", "audit", "alerts", "host_lease", "connection", "db_schema", "results"].map(
        (table) => db.prepare(`SELECT * FROM ${table}`).all(),
      ),
    );
  };

  it.each([
    ["a standby host", { host: "other-host" }],
    ["a stale generation", { generation: 999 }],
    ["no generation", { generation: null }],
  ])("is refused on every holder and request route: %s", async (_label, who) => {
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    const c = store.claimNext(HOST_ID, 30_000, SCOPE)!;
    const attemptId = await execute(c.id, c.leaseId);
    // A request owed to a human, which a holder's poll would hand off and ring for.
    store.stampAuto(SCOPE);
    const owed = store.submitNew({ sessionId: "s1", sql: "SELECT 2" });
    expect(owed.deferred).toBe(true);
    const before = state();
    const routes: [string, string, unknown?][] = [
      ["GET", `/pending?attention=${owed.request.id}`],
      ["GET", "/inflight"],
      ["POST", "/connection", { ...SNAPSHOT, connectionName: "elsewhere" }],
      ["POST", "/schema", { access: true, connectionName: "test", scope: SCOPE, tables: [] }],
      ["POST", "/schema/touch"],
      ["POST", "/lease/renew", { id: c.id, leaseId: c.leaseId }],
      ["POST", "/executing", { id: c.id, leaseId: c.leaseId }],
      ["POST", "/execution/withdraw", { id: c.id, leaseId: c.leaseId, attemptId }],
      ["POST", "/result", { id: c.id, leaseId: c.leaseId, attemptId, status: "approved" }],
    ];
    for (const [method, path, body] of routes) {
      const reply = await call(method, path, { token: TOKEN, body, ...who });
      expect([path, reply.status, JSON.parse(reply.body)]).toEqual([
        path,
        409,
        { error: "not the active host", code: "NOT_HOLDER" },
      ]);
    }
    expect(state()).toBe(before);
    expect(notify).not.toHaveBeenCalled();
    for (const path of ["/sessions", "/activity"]) {
      expect((await call("GET", path, { token: TOKEN, ...who })).status).toBe(200);
    }
    // The holder's same poll does hand it off: what the refused one was kept from doing.
    await call("GET", `/pending?attention=${owed.request.id}`, { token: TOKEN });
    expect(notify).toHaveBeenCalledOnce();
  });
});

describe("the attempt an execution runs under", () => {
  function held() {
    store.submit({ sessionId: "s1", sql: "SELECT 1" });
    return store.claimNext(HOST_ID, 30_000, SCOPE)!;
  }
  const result = (c: { id: string; leaseId: string | null }, body: Record<string, unknown>) =>
    call("POST", "/result", { token: TOKEN, body: { id: c.id, leaseId: c.leaseId, ...body } });

  it("dies on withdrawal, so a late answer settles nothing under the same lease", async () => {
    const c = held();
    const first = await execute(c.id, c.leaseId);
    const withdraw = { id: c.id, leaseId: c.leaseId, attemptId: first };
    expect(
      (await call("POST", "/execution/withdraw", { token: TOKEN, body: withdraw })).status,
    ).toBe(200);
    expect(
      (await call("POST", "/execution/withdraw", { token: TOKEN, body: withdraw })).status,
    ).toBe(409);
    // Through the leased branch: an execution's outcome is refused on a request not reserved.
    expect((await result(c, { attemptId: first, status: "approved", rows: [] })).status).toBe(409);
    expect((await result(c, { status: "approved", error: "late" })).status).toBe(409);
    expect(store.get(c.id)?.state).toBe("leased");
    const second = await execute(c.id, c.leaseId);
    expect(second).not.toBe(first);
    expect((await result(c, { attemptId: first, status: "approved", rows: [] })).status).toBe(409);
    expect((await result(c, { status: "rejected" })).status).toBe(409);
    expect(store.get(c.id)?.state).toBe("executing");
    expect((await result(c, { attemptId: second, status: "approved", error: "boom" })).status).toBe(
      200,
    );
    expect(store.get(c.id)).toMatchObject({ state: "failed", attemptId: null });
  });

  it("refuses an outcome it cannot read, and dies with the lease", async () => {
    const c = held();
    const attemptId = await execute(c.id, c.leaseId);
    expect((await result(c, { attemptId, status: "done" })).status).toBe(400);
    expect((await result(c, { attemptId })).status).toBe(400);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      expect((await result(c, { attemptId, status: "approved", rows: [] })).status).toBe(409);
      store.sweep();
      expect(store.get(c.id)).toMatchObject({ state: "failed", attemptId: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers the reservation with its attempt and the lease deadline", async () => {
    const c = held();
    const reply = await call("POST", "/executing", {
      token: TOKEN,
      body: { id: c.id, leaseId: c.leaseId },
    });
    const answer = JSON.parse(reply.body);
    expect(answer).toEqual({
      ok: true,
      attemptId: expect.stringMatching(/^attempt_[0-9a-f]{12}$/),
      leaseExpiresAt: c.leaseExpiresAt,
    });
    expect(store.get(c.id)?.attemptId).toBe(answer.attemptId);
  });
});

describe("pairing presence", () => {
  const IDLE = PAIRING_IDLE_MS;
  const codeIssued = () => store.issuePairingCode(PAIRING_CODE_TTL_MS, IDLE) !== null;

  it("withholds codes for a host that pairs by code, even on its first refused poll", async () => {
    expect((await call("GET", "/pending", { token: TOKEN, generation: null })).status).toBe(409);
    expect(store.pairedAt()).not.toBeNull();
    expect(codeIssued()).toBe(false);
  });

  it("counts a host that needs no pairing as paired without withholding a code", async () => {
    const none = { "X-Gatekeeper-Pairing": "none" };
    expect((await call("GET", "/sessions", { token: TOKEN, headers: none })).status).toBe(200);
    expect(store.pairedAt()).not.toBeNull();
    expect(codeIssued()).toBe(true);
  });

  it("takes a client that names no host for one that pairs by code, whatever it declares", async () => {
    const none = { "X-Gatekeeper-Pairing": "none" };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await call("GET", "/sessions", { token: TOKEN, host: null, headers: none });
      expect(reply.status).toBe(409);
      expect(codeIssued()).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("stamps each kind of host on its own cadence", async () => {
    const none = { "X-Gatekeeper-Pairing": "none" };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      await call("GET", "/sessions", { token: TOKEN });
      vi.setSystemTime(start + 16_000);
      await call("GET", "/sessions", { token: TOKEN, headers: none });
      vi.setSystemTime(start + 17_000);
      await call("GET", "/sessions", { token: TOKEN });
      // Withheld until two minutes after the last stamp of the host that pairs by code.
      vi.setSystemTime(start + 17_000 + IDLE - 1);
      expect(codeIssued()).toBe(false);
      vi.setSystemTime(start + 17_000 + IDLE + 1);
      expect(codeIssued()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a result the host cut at its own cap", () => {
  const conn = {
    connectionName: "cut",
    databaseType: "postgresql",
    databaseName: "cut",
    schema: "public",
    readOnly: false,
    mode: "read",
  };

  // The host stopped reading: the rows are a prefix and nobody knows the total.
  async function cut(rows: unknown[]) {
    store.setConnection(conn);
    const submitted = store.submit({ sessionId: "s1", sql: "SELECT a FROM t" });
    const c = store.claimNext("plug_test", 30000, connectionScopeKey(conn))!;
    const attemptId = await execute(c.id, c.leaseId);
    const reply = await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        attemptId,
        status: "approved",
        rows,
        fields: [{ name: "a" }],
        truncated: true,
      },
    });
    expect(reply.status).toBe(200);
    return submitted.id;
  }

  it.each([
    ["some rows", [{ a: 1 }, { a: 2 }]],
    ["an empty prefix", []],
  ])("never turns %s into a total, for the agent or the history", async (_, rows) => {
    const id = await cut(rows);
    expect((await getQueryResult(store, "s1", id)).terminal).toEqual({
      status: "approved",
      rows,
      fields: [{ name: "a" }],
      truncated: true,
    });
    expect(store.listActivity(connectionScopeKey(conn))[0]).toMatchObject({
      id,
      rowCount: null,
    });
    // Unknown in the count column itself, so the history never parses the rows to learn it.
    const { db } = (
      store as unknown as { ctx: { db: { prepare(sql: string): { get(id: string): unknown } } } }
    ).ctx;
    expect(db.prepare("SELECT row_count FROM requests WHERE id = ?").get(id)).toEqual({
      row_count: -1,
    });
    const audit = store.readAudit(id).find((e) => e.event === "approved");
    expect(audit?.detail ?? "").not.toMatch(/\d+ rows/);
  });

  it("keeps the total unknown once the rows are purged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const id = await cut([{ a: 1 }, { a: 2 }]);
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      store.sweep();
      expect(store.get(id)?.result).toEqual({ purged: true });
      expect((await getQueryResult(store, "s1", id)).terminal).toEqual({
        status: "approved",
        purged: true,
        rows: [],
        fields: [],
      });
      expect(store.listActivity(connectionScopeKey(conn))[0].rowCount).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still takes a result with no count from a plugin that never sent one as complete", async () => {
    store.setConnection(conn);
    const submitted = store.submit({ sessionId: "s1", sql: "SELECT a FROM t" });
    const c = store.claimNext("plug_test", 30000, connectionScopeKey(conn))!;
    const attemptId = await execute(c.id, c.leaseId);
    await call("POST", "/result", {
      token: TOKEN,
      body: {
        id: c.id,
        leaseId: c.leaseId,
        attemptId,
        status: "approved",
        rows: [{ a: 1 }, { a: 2 }],
        fields: [{ name: "a" }],
      },
    });
    expect((await getQueryResult(store, "s1", submitted.id)).terminal).toMatchObject({
      truncated: false,
      rowCount: 2,
    });
  });
});
