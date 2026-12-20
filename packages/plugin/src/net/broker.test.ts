import { PLUGIN_REQUEST_HEADERS } from "@gatekeeper/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { host } from "#host";
import { compareVersions } from "../../../ui/src/version";
import pluginPackage from "../../package.json";
import { BrokerClient, evaluationFailure } from "./broker";
import { connectionScopeKey } from "./scope";

// The encrypted store and the plaintext store the mocked appStorage keeps apart,
// so the legacy-migration path can be exercised without the real host bridge.
const { encStore, plainStore } = vi.hoisted(() => ({
  encStore: new Map<string, string>(),
  plainStore: new Map<string, string>(),
}));

vi.mock("@beekeeperstudio/plugin", () => ({
  appStorage: {
    getItem: async (key: string, opts?: { encrypted?: boolean }) =>
      (opts?.encrypted ? encStore : plainStore).get(key) ?? null,
    setItem: async (key: string, value: string, opts?: { encrypted?: boolean }) => {
      (opts?.encrypted ? encStore : plainStore).set(key, value);
    },
  },
}));

const KEY = "gatekeeper.token";
const URL = "http://localhost:9999";
const fetchMock = vi.fn();
const HOST_ID = expect.stringMatching(/^[0-9a-f]{32}$/);
// What a fresh client's lease call gets, before its first route only the holder may call.
const granted = () => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({ held: true, generation: 7, expiresAt: 0 }),
});

function client(): BrokerClient {
  return new BrokerClient({
    baseUrl: URL,
    tokenKey: KEY,
    storage: host.storage,
    open: vi.fn(),
    delivered: vi.fn(),
    renewed: vi.fn(),
  });
}

beforeEach(() => {
  encStore.clear();
  plainStore.clear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a failed evaluation's diagnostic", () => {
  it.each([
    [{ diagnostic: { stage: "http", status: 401 } }, { stage: "http", status: 401 }],
    [{ diagnostic: { stage: "timeout" } }, { stage: "timeout" }],
    // A status that is not a provider's HTTP status is no status.
    [{ diagnostic: { stage: "http", status: "401" } }, { stage: "http" }],
    [{ diagnostic: { stage: "http", status: 9999 } }, { stage: "http" }],
    // Anything but the broker's own stages is no diagnosis, and no provider text survives.
    [{ diagnostic: { stage: "the provider said: secret" } }, undefined],
    [{ error: "Evaluation unavailable or lease lost" }, undefined],
    [null, undefined],
  ])("reads %o as %o", (body, failure) => {
    expect(evaluationFailure(body)).toEqual(failure);
  });
});

describe("token storage", () => {
  it("stores the token encrypted and loads it back on a fresh client", async () => {
    await client().setToken("t0ken");
    expect(encStore.get(KEY)).toBe("t0ken");
    expect(await client().loadToken()).toBe("t0ken");
  });

  it("clears the token so the next load is null", async () => {
    const c = client();
    await c.setToken("t0ken");
    await c.clearToken();
    expect(encStore.get(KEY)).toBe("");
    expect(await c.loadToken()).toBeNull();
  });

  it("migrates a legacy plaintext token into the encrypted store", async () => {
    plainStore.set(KEY, "legacy");
    expect(await client().loadToken()).toBe("legacy");
    expect(encStore.get(KEY)).toBe("legacy");
    expect(plainStore.get(KEY)).toBe("");
  });
});

describe("probe", () => {
  it("reports a live broker without sending the bearer header", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    expect(await client().probe()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/pair/status`);
  });

  it("reports no broker when nothing answers", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await client().probe()).toBe(false);
  });
});

describe("exchanging a pairing code", () => {
  it("stores the token it gets back, encrypted, like a pasted one", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ token: "cap-tok" }),
    });
    expect(await client().exchange("418302")).toEqual({ ok: true });
    expect(encStore.get(KEY)).toBe("cap-tok");
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "418302" }),
    });
  });

  it("surfaces the broker's refusal and keeps no token", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: "wrong code" }),
    });
    expect(await client().exchange("000000")).toEqual({ ok: false, error: "wrong code" });
    expect(encStore.get(KEY)).toBeUndefined();
  });

  it("turns a throttled attempt into a wait the human can act on", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ error: "too many attempts, wait a moment", retryAfterMs: 24_000 }),
    });
    expect(await client().exchange("000000")).toEqual({
      ok: false,
      error: "Too many attempts. Try again in 24s.",
    });
  });

  it("reports a broker that stopped answering rather than throwing", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const outcome = await client().exchange("418302");
    expect(outcome.ok).toBe(false);
  });
});

describe("a host that needs no pairing", () => {
  const unpaired = (open = vi.fn()) =>
    new BrokerClient({
      baseUrl: URL,
      tokenKey: KEY,
      storage: host.storage,
      open,
      delivered: vi.fn(),
      renewed: vi.fn(),
      pairing: "none",
    });
  const pairingHeaders = () =>
    fetchMock.mock.calls.map(([, init]) => init?.headers?.["X-Gatekeeper-Pairing"]);

  it("says so on every authenticated request, the lease call included", async () => {
    const c = unpaired();
    await c.setToken("secret");
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValue({ ok: true, status: 204, headers: new Headers() });
    await c.pending("app");
    await c.sessions("app");
    await c.touchSchema();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(pairingHeaders()).toEqual(["none", "none", "none", "none"]);
  });

  it("a host that pairs by code never sends it", async () => {
    const c = client();
    await c.setToken("secret");
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValue({ ok: true, status: 204, headers: new Headers() });
    await c.pending("app");
    await c.sessions("app");
    expect(pairingHeaders()).toEqual([undefined, undefined, undefined]);
  });

  // A host that declares none and then paired by code would keep the broker minting codes.
  it("never pairs by code: no exchange, no token, no pairing page", async () => {
    const open = vi.fn();
    const c = unpaired(open);
    expect(await c.exchange("418302")).toEqual({ ok: false, error: "Pairing failed." });
    await c.openPairingPage();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(encStore.get(KEY)).toBeUndefined();
  });
});

describe("endpoint requests", () => {
  // Sent even empty: an absent list is how the broker recognises a plugin that never calls a
  // human, whose submissions must keep ringing.
  it("pending always sends its attention list, with the connection header", async () => {
    const c = client();
    await c.setToken("secret");
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValue({ ok: true, status: 204, headers: new Headers() });
    await c.pending("app");
    await c.pending(undefined, ["req_a", "req_b"]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${URL}/host/lease`,
      `${URL}/pending?attention=`,
      `${URL}/pending?attention=req_a%2Creq_b`,
    ]);
    expect(fetchMock.mock.calls[1][1].headers).toEqual({
      "X-Gatekeeper-Connection": "app",
      "X-Gatekeeper-Host": HOST_ID,
      "X-Gatekeeper-Generation": "7",
      Authorization: "Bearer secret",
    });
  });

  // The caller acknowledges the answer and reads its header before it reports the failure.
  it.each([
    ["an unparsable body", async () => JSON.parse("{"), "SyntaxError"],
    ["a null body", async () => null, "Error"],
  ])(
    "answers a 200 with %s as unreadable, with its header, and delivers nothing",
    async (_, json, name) => {
      const delivered = vi.fn();
      const c = new BrokerClient({
        baseUrl: URL,
        tokenKey: KEY,
        storage: host.storage,
        open: vi.fn(),
        delivered,
        renewed: vi.fn(),
      });
      const headers = new Headers({ "X-Gatekeeper-Server": "identity" });
      fetchMock.mockResolvedValueOnce(granted());
      fetchMock.mockResolvedValue({ ok: true, status: 200, headers, json });
      const answer = await c.pending("app");
      expect(answer).toMatchObject({
        status: 200,
        serverIdentity: "identity",
        unreadable: { name },
      });
      expect(answer.proposal).toBeUndefined();
      expect(delivered).not.toHaveBeenCalled();
    },
  );

  it("delivers every proposal it hands out, from pending and from inflight", async () => {
    const delivered = vi.fn();
    const c = new BrokerClient({
      baseUrl: URL,
      tokenKey: KEY,
      storage: host.storage,
      open: vi.fn(),
      delivered,
      renewed: vi.fn(),
    });
    const proposal = { id: "req_0123456789ab", sql: "SELECT 1" };
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      json: async () => proposal,
    });
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ inflight: [proposal] }) });
    expect((await c.pending("app")).proposal).toEqual(proposal);
    expect(await c.inflight("app")).toEqual([proposal]);
    expect(delivered.mock.calls).toEqual([[proposal], [proposal]]);
  });

  it("renew posts the lease id with the bearer header and returns the new expiry", async () => {
    const renewed = vi.fn();
    const c = new BrokerClient({
      baseUrl: URL,
      tokenKey: KEY,
      storage: host.storage,
      open: vi.fn(),
      delivered: vi.fn(),
      renewed,
    });
    await c.setToken("secret");
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ leaseExpiresAt: 4242 }),
    });
    expect(await c.renew("req-1", "lease-9")).toEqual({ ok: true, leaseExpiresAt: 4242 });
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/lease/renew`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gatekeeper-Host": HOST_ID,
        "X-Gatekeeper-Generation": "7",
        Authorization: "Bearer secret",
      },
      body: JSON.stringify({ id: "req-1", leaseId: "lease-9" }),
    });
    // The execution hears of it, so a run's deadline follows the lease.
    expect(renewed).toHaveBeenCalledWith({ id: "req-1", leaseId: "lease-9", leaseExpiresAt: 4242 });
  });

  it("renew reports a refused lease without throwing", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({}) });
    expect(await c.renew("req-1", "lease-9")).toEqual({ ok: false });
  });

  it("renew carries the settled state, so a dead proposal is told apart from a re-offered one", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: "gone", code: "LEASE_CONFLICT", state: "cancelled" }),
    });
    expect(await c.renew("req-1", "lease-9")).toEqual({ ok: false, state: "cancelled" });
  });

  // An older broker, a 401, a truncated body: no state, and the caller stays conservative.
  it("renew survives a refusal whose body cannot be read", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => {
        throw new Error("not json");
      },
    });
    expect(await c.renew("req-1", "lease-9")).toEqual({ ok: false });
  });

  it("sessions sends the connection header and unwraps the payload", async () => {
    const c = client();
    await c.setToken("secret");
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sessions: [{ sessionId: "s1" }] }),
    });
    expect(await c.sessions("main-db")).toEqual([{ sessionId: "s1" }]);
    // A read: the host names itself, and needs no lease.
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/sessions`, {
      headers: {
        "X-Gatekeeper-Connection": "main-db",
        "X-Gatekeeper-Host": HOST_ID,
        Authorization: "Bearer secret",
      },
    });
  });

  it("activity asks for the page older than the given entry and returns it whole", async () => {
    const c = client();
    await c.setToken("secret");
    const page = { activity: [{ id: "req_00000000000a" }], more: true };
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => page });
    expect(await c.activity("main-db", { decidedAt: 1700, id: "req_00000000000b" })).toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      `${URL}/activity?before=1700&beforeId=req_00000000000b`,
      {
        headers: {
          "X-Gatekeeper-Connection": "main-db",
          "X-Gatekeeper-Host": HOST_ID,
          Authorization: "Bearer secret",
        },
      },
    );
  });

  it("omits the connection header when no connection name is given", async () => {
    const c = client();
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    expect(await c.sessions()).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/sessions`, {
      headers: { "X-Gatekeeper-Host": HOST_ID, Authorization: "Bearer null" },
    });
  });

  it("percent-encodes the composite scope key in the connection header", async () => {
    const c = client();
    await c.setToken("secret");
    fetchMock.mockResolvedValueOnce(granted());
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ inflight: [] }) });
    // The key holds a control-char separator; Node rejects a raw control char in a header
    // value, so the plugin percent-encodes it and the server decodes it back.
    const scope = connectionScopeKey({
      connectionName: "gatekeeper_test",
      databaseType: "mysql",
      databaseName: "gatekeeper_test",
    });
    await c.inflight(scope);
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/inflight`, {
      headers: {
        "X-Gatekeeper-Connection": encodeURIComponent(scope),
        "X-Gatekeeper-Host": HOST_ID,
        "X-Gatekeeper-Generation": "7",
        Authorization: "Bearer secret",
      },
    });
    expect(decodeURIComponent(encodeURIComponent(scope))).toBe(scope);
  });
});

describe("the host lease", () => {
  const SNAPSHOT = {
    connectionName: "app",
    databaseType: "postgresql",
    databaseName: "app",
    schema: "public",
    readOnly: false,
    mode: "read" as const,
  };
  const reply = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  });
  const urls = () => fetchMock.mock.calls.map(([url]) => String(url).replace(URL, ""));

  it("carries the connection given before the first lease call, and writes it before claiming", async () => {
    const c = new BrokerClient({
      baseUrl: URL,
      tokenKey: KEY,
      storage: host.storage,
      open: vi.fn(),
      delivered: vi.fn(),
      renewed: vi.fn(),
      name: "Beekeeper Studio",
    });
    fetchMock.mockResolvedValueOnce(granted()).mockResolvedValue(reply(204, undefined));
    await c.postConnection(SNAPSHOT);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await c.pending("app")).toMatchObject({ status: 204, generation: 7 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      name: "Beekeeper Studio",
      connection: SNAPSHOT,
    });
    // A resume writes no connection: the client posts it under the granted generation before
    // the first claim, so a submission meanwhile is stamped with this one, not the one on file.
    expect(urls()).toEqual(["/host/lease", "/connection", "/pending?attention="]);
    expect(fetchMock.mock.calls[1][1].headers["X-Gatekeeper-Generation"]).toBe("7");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual(SNAPSHOT);
    await c.postConnection({ ...SNAPSHOT, mode: "write" });
    expect(urls()).toEqual(["/host/lease", "/connection", "/pending?attention=", "/connection"]);
    expect(fetchMock.mock.calls[3][1].headers["X-Gatekeeper-Generation"]).toBe("7");
  });

  // The acquisition is the lease and the connection post together.
  it("acquires nothing when the connection post is refused, and answers what the lease says next", async () => {
    const c = client();
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValueOnce(reply(409, { error: "not the active host", code: "NOT_HOLDER" }))
      .mockResolvedValueOnce(reply(200, { held: false }));
    await c.postConnection(SNAPSHOT);
    expect(await c.pending("app")).toEqual({ status: 409, serverIdentity: null, standby: true });
    expect(urls()).toEqual(["/host/lease", "/connection", "/host/lease"]);
  });

  it("keeps no generation when the connection post fails, so the next poll leases and posts first", async () => {
    const c = client();
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(granted())
      .mockResolvedValueOnce(reply(200, { ok: true }))
      .mockResolvedValueOnce(reply(204, undefined));
    await c.postConnection(SNAPSHOT);
    await expect(c.pending("app")).rejects.toThrow("Failed to fetch");
    expect(await c.pending("app")).toMatchObject({ status: 204, generation: 7 });
    expect(urls()).toEqual([
      "/host/lease",
      "/connection",
      "/host/lease",
      "/connection",
      "/pending?attention=",
    ]);
  });

  it("asks once for every route that needs the lease at the same time", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(granted()).mockResolvedValue(reply(200, { inflight: [] }));
    await Promise.all([c.inflight(), c.inflight(), c.touchSchema()]);
    expect(urls().filter((u) => u === "/host/lease")).toHaveLength(1);
  });

  it("answers standby while another host holds it, without asking for a proposal", async () => {
    const c = client();
    fetchMock.mockResolvedValue(reply(200, { held: false }));
    expect(await c.pending("app")).toMatchObject({ standby: true });
    expect(await c.inflight()).toBeNull();
    expect(urls()).toEqual(["/host/lease", "/host/lease"]);
  });

  // Only requests no host holds any more are in the way: nothing is open somewhere else.
  it("answers a lease that is settling like an empty poll, not as standby", async () => {
    const c = client();
    fetchMock.mockResolvedValue(reply(200, { held: false, settling: true }));
    expect(await c.pending("app")).toEqual({ status: 409, serverIdentity: null });
  });

  it("answers a missing connection like an empty poll, and a lost pairing as such", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(
      reply(409, { error: "connection snapshot required", code: "SNAPSHOT_REQUIRED" }),
    );
    const missing = await c.pending("app");
    expect(missing).toEqual({ status: 409, serverIdentity: null });
    fetchMock.mockResolvedValueOnce(reply(401, { error: "unauthorized" }));
    expect((await c.pending("app")).status).toBe(401);
  });

  it("leases again at once when the broker refuses its generation, and claims in the same poll", async () => {
    const c = client();
    const proposal = { id: "req_0123456789ab", sql: "SELECT 1" };
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValueOnce(reply(204, undefined))
      .mockResolvedValueOnce(reply(409, { error: "not the active host", code: "NOT_HOLDER" }))
      .mockResolvedValueOnce(reply(200, { held: true, generation: 9, expiresAt: 0 }))
      .mockResolvedValueOnce(reply(200, proposal));
    await c.pending("app");
    expect(await c.pending("app")).toMatchObject({ generation: 9, proposal });
    expect(urls()).toEqual([
      "/host/lease",
      "/pending?attention=",
      "/pending?attention=",
      "/host/lease",
      "/pending?attention=",
    ]);
    expect(fetchMock.mock.calls[4][1].headers["X-Gatekeeper-Generation"]).toBe("9");
  });

  it("drops a schema collected under another generation", async () => {
    const c = client();
    fetchMock.mockResolvedValueOnce(granted()).mockResolvedValue(reply(204, undefined));
    await c.pending("app");
    const schema = { connectionName: "app", scope: "s", access: false, tables: [] };
    await c.postSchema(schema as never, 6);
    expect(urls()).not.toContain("/schema");
    await c.postSchema(schema as never, 7);
    expect(urls()).toContain("/schema");
  });

  it("names one host per installation, kept in plain storage and shared by a fresh client", async () => {
    fetchMock.mockResolvedValue(reply(200, { sessions: [] }));
    await client().sessions();
    await client().sessions();
    const [first, second] = fetchMock.mock.calls.map(
      ([, init]) => init.headers["X-Gatekeeper-Host"],
    );
    expect(first).toBe(second);
    expect(plainStore.get("gatekeeper.hostId")).toBe(first);
  });

  it("returns the reservation and names its attempt on withdrawal", async () => {
    const c = client();
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValueOnce(
        reply(200, { ok: true, attemptId: "attempt_000000000001", leaseExpiresAt: 99 }),
      )
      .mockResolvedValueOnce(reply(200, { ok: true }));
    expect(await c.executing("req-1", "lease-1")).toEqual({
      attemptId: "attempt_000000000001",
      leaseExpiresAt: 99,
    });
    // Undeclared, the body stays as an older plugin sent it.
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("access");
    expect(await c.withdrawExecution("req-1", "lease-1", "attempt_000000000001")).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      id: "req-1",
      leaseId: "lease-1",
      attemptId: "attempt_000000000001",
    });
  });

  it("posts the access the gate declared with the reservation", async () => {
    const c = client();
    fetchMock
      .mockResolvedValueOnce(granted())
      .mockResolvedValueOnce(
        reply(200, { ok: true, attemptId: "attempt_000000000001", leaseExpiresAt: 99 }),
      );
    const approval = { source: "automatic" as const };
    await c.executing("req-1", "lease-1", approval, undefined, undefined, "read");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      id: "req-1",
      leaseId: "lease-1",
      approval,
      access: "read",
    });
  });
});

describe("request headers", () => {
  // Every route answered as the client expects, so each call reaches the network.
  const answers: Record<string, unknown> = {
    "/host/lease": { held: true, generation: 7, expiresAt: 0 },
    "/pair/exchange": { token: "cap-tok" },
    "/inflight": { inflight: [] },
    "/sessions": { sessions: [] },
    "/activity": { activity: [], more: false },
    "/results/req_0123456789ab": { payload: "c2VhbGVk" },
    "/lease/renew": { leaseExpiresAt: 99 },
    "/executing": { ok: true, attemptId: "attempt_000000000001", leaseExpiresAt: 99 },
    "/evaluate/check": { status: "valid" },
  };

  it("sends only the headers every server in the window allows", async () => {
    const names = new Set<string>();
    const routes: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const { pathname } = new globalThis.URL(url);
      routes.push(`${init?.method ?? "GET"} ${pathname}`);
      for (const name of new Headers(init?.headers).keys()) names.add(name);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => answers[pathname] ?? { ok: true },
      };
    });
    const c = client();
    const scope = "gatekeeper_test";
    const snapshot = {
      connectionName: scope,
      databaseType: "postgresql",
      databaseName: "gatekeeper_test",
      schema: "public",
      readOnly: false,
      mode: "read" as const,
    };
    // In call order, as the app starts: the connection is remembered, then the lease pending()
    // takes posts it, then the later calls post as holder.
    const drive: Record<string, () => Promise<unknown>> = {
      probe: () => c.probe(),
      exchange: () => c.exchange("418302"),
      postConnection: () => c.postConnection(snapshot),
      pending: () => c.pending(scope, ["req_0123456789ab"]),
      inflight: () => c.inflight(scope),
      sessions: () => c.sessions(scope),
      activity: () => c.activity(scope, { decidedAt: 1, id: "req_0123456789ab" }, 10),
      resultArchive: () => c.resultArchive("req_0123456789ab", scope),
      renew: () => c.renew("req-1", "lease-1"),
      executing: () =>
        c.executing("req-1", "lease-1", { source: "human" }, undefined, undefined, "read"),
      withdrawExecution: () => c.withdrawExecution("req-1", "lease-1", "attempt_000000000001"),
      evaluate: () =>
        c.evaluate("req-1", "lease-1", scope, "key", {} as never, new AbortController().signal, {
          config: {} as never,
          cutoffs: {} as never,
          builtIn: true,
        }),
      checkEvaluator: () => c.checkEvaluator({} as never, "key"),
      result: () => c.result("req-1", "lease-1", { status: "rejected" }),
      postSchema: () => c.postSchema({ connectionName: scope, scope, access: true } as never, 7),
      touchSchema: () => c.touchSchema(),
    };
    for (const call of Object.values(drive)) await call();
    await c.postConnection(snapshot);
    // Once from the lease, before the first poll, and once as holder.
    const leased = routes.indexOf("POST /host/lease");
    expect(routes.slice(leased, leased + 3)).toEqual([
      "POST /host/lease",
      "POST /connection",
      "GET /pending",
    ]);
    expect(routes.filter((r) => r === "POST /connection")).toHaveLength(2);

    // Token storage and the pairing page's browser window send nothing to the broker; the
    // private helpers are reached through the calls above.
    const noRequest = ["loadToken", "paired", "setToken", "clearToken", "openPairingPage"];
    const internal = ["identity", "lease", "holder", "read", "request", "connHeader"];
    expect(
      Object.getOwnPropertyNames(BrokerClient.prototype)
        .filter((name) => name !== "constructor")
        .sort(),
      "Drive every new BrokerClient method here, or list it as sending nothing to the broker.",
    ).toEqual([...Object.keys(drive), ...noRequest, ...internal].sort());
    expect([...new Set(routes)].sort()).toEqual([
      "GET /activity",
      "GET /inflight",
      "GET /pair/status",
      "GET /pending",
      "GET /results/req_0123456789ab",
      "GET /sessions",
      "POST /connection",
      "POST /evaluate",
      "POST /evaluate/check",
      "POST /executing",
      "POST /execution/withdraw",
      "POST /host/lease",
      "POST /lease/renew",
      "POST /pair/exchange",
      "POST /result",
      "POST /schema",
      "POST /schema/touch",
    ]);
    expect(
      [...names].sort(),
      "A new request header breaks an older server's CORS preflight. Stage it: the oldest server in the window must allow it first (docs/ARCHITECTURE.md, Compatibility).",
    ).toEqual(
      Object.keys(PLUGIN_REQUEST_HEADERS)
        .map((name) => name.toLowerCase())
        .sort(),
    );
  });

  it("sends no header a server the next release must reach does not allow", () => {
    // package.json holds the last release; the plugin switches to a staged header only in a
    // minor, so the next plugin must reach every server from the first patch of that minor on.
    const [major, minor] = pluginPackage.version.split(".");
    const oldest = `${major}.${minor}.0`;
    for (const [name, since] of Object.entries(PLUGIN_REQUEST_HEADERS)) {
      expect(
        compareVersions(since, oldest),
        `${name} was first allowed by server ${since}, newer than ${oldest}. Stage it: the oldest server in the window must allow it first (docs/ARCHITECTURE.md, Compatibility).`,
      ).toBeLessThanOrEqual(0);
    }
  });
});
