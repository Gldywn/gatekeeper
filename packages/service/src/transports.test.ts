import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  X509Certificate,
} from "node:crypto";
import { getEventListeners, once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpsServer, request } from "node:https";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccessRegistry } from "./access.js";
import { SESSION_HEARTBEAT_MS } from "./config.js";
import { listenHttp } from "./http.js";
import { hasOpenSSL, issueIdentity, trustLocal } from "./identity.js";
import { MAX_INPUT } from "./protocol.js";
import { createTemporaryTables, setProfiles } from "./queue.js";
import { appSessions } from "./service.js";
import { MAX_SESSIONS_PER_ACCESS, type ServiceSessions } from "./sessions.js";
import { listenSocket, serviceProof } from "./socket.js";
import { createContext, migrate, type StoreContext } from "./store/db.js";
import { claimNext, get, listSessionRequests, resolve } from "./store/requests.js";
import { getSession } from "./store/sessions.js";

// The transports carry the app's own MCP sessions (appSessions in service.ts) over a store
// with one saved database, "test", that every registration below is allowed to read.
let ctx: StoreContext;
let service: ServiceSessions;
let resume: () => void;
let accesses: AccessRegistry;
let relayAccess: ReturnType<AccessRegistry["register"]>;
const signing = generateKeyPairSync("ed25519");
let identity: Awaited<ReturnType<typeof issueIdentity>>;
const helper = fileURLToPath(new URL("./headers-fixture.mjs", import.meta.url));
const database = { profileId: "profile", destinationRevision: "revision", name: "test" };

function headers(secret: string): Record<string, string> {
  const result = spawnSync(process.execPath, [helper], { input: secret });
  if (result.status !== 0) throw new Error();
  return JSON.parse(result.stdout.toString());
}

function register(channel: "https" | "relay") {
  const access = accesses.register(channel);
  ctx.db
    .prepare(`INSERT INTO grants
      (installation_id, registration_id, profile_id, destination_revision, generation, allowed)
      VALUES ('installation', ?, ?, ?, ?, 1)`)
    .run(access.registrationId, database.profileId, database.destinationRevision, randomUUID());
  return access;
}

// Sessions in the order they connected.
const sessionIds = () =>
  ctx.db.prepare("SELECT session_id FROM sessions ORDER BY rowid").pluck().all() as string[];
const submissions = () => ctx.db.prepare("SELECT COUNT(*) FROM requests").pluck().get() as number;
const claim = () => claimNext(ctx, "test", 30_000, database);

const fetchLocal: FetchLike = (url, init) => trustLocal(identity.ca)(url, init);

const cleanup: (() => unknown)[] = [];
const clientInfo = { name: "test", version: "0" };
const submit = {
  name: "submit_query",
  arguments: { target: "test", sql: "SELECT 1", idempotency_key: "same" },
};
const label = { name: "set_session_label", arguments: { label: "same" } };
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { clientInfo, protocolVersion: "2025-06-18", capabilities: {} },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

beforeEach(() => {
  // Read the clock on each call, so a test that fakes Date moves the store with it.
  ctx = createContext({ now: () => Date.now() });
  migrate(ctx.db);
  accesses = new AccessRegistry(ctx.db);
  createTemporaryTables(ctx);
  setProfiles(ctx, "installation", [database]);
  relayAccess = register("relay");
  vi.spyOn(console, "error").mockImplementation(() => {});
  ({ sessions: service, resume } = appSessions(ctx, "0.0.0", {
    ready: () => true,
    agents: new Map(),
  }));
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await service.disconnect();
  ctx.db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const httpsTest = it.runIf(hasOpenSSL);
if (!hasOpenSSL) {
  const reason = "HTTPS tests require OpenSSL 3 or newer on PATH.";
  if (process.env.CI) throw new Error(reason);
  process.stderr.write(`${reason}\n`);
}

async function http() {
  identity ??= await issueIdentity();
  const listener = await listenHttp(service, accesses, identity);
  cleanup.push(listener.close);
  const access = register("https");
  const auth = headers(access.secret);
  const connect = async (proof = auth, info = clientInfo, fetch = fetchLocal) => {
    const client = new Client(info);
    cleanup.push(() => client.close());
    const transport = new StreamableHTTPClientTransport(listener.url, {
      requestInit: { headers: proof },
      fetch,
    });
    await client.connect(transport);
    await client.callTool(label);
    return { client, transport };
  };
  const post = async (body: unknown, headers: Record<string, string>, signal?: AbortSignal) => {
    const response = await fetchLocal(listener.url, {
      method: "POST",
      signal,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    await response.text();
    return response.status;
  };
  return { connect, post, auth, access, ...listener };
}

it.each(["https", "relay"] as const)(
  "keeps the %s registration across restart and renewal, never across revocation",
  (channel) => {
    const { dir } = socketPath();
    const path = join(dir, "registry");
    const original = new Database(path);
    migrate(original);
    const first = new AccessRegistry(original).register(channel);
    original.close();
    const db = new Database(path);
    cleanup.push(() => db.close());
    const registry = new AccessRegistry(db);
    expect(registry.authenticate(channel, first.secret)).toBe(first.registrationId);
    expect(
      registry.authenticate(channel === "relay" ? "https" : "relay", first.secret),
    ).toBeUndefined();
    expect(registry.authenticate(channel, first.registrationId)).toBeUndefined();
    const renewed = registry.renew(first.registrationId);
    expect(registry.authenticate(channel, first.secret)).toBeUndefined();
    expect(registry.authenticate(channel, renewed)).toBe(first.registrationId);
    registry.revoke(first.registrationId);
    expect(registry.authenticate(channel, renewed)).toBeUndefined();
    expect(registry.renew(first.registrationId)).toBeUndefined();
    expect(registry.register(channel).registrationId).not.toBe(first.registrationId);
    const result = spawnSync(process.execPath, [helper, first.registrationId], { input: "" });
    expect(result.status).toBe(1);
    expect(result.stdout.length).toBe(0);
  },
);

httpsTest("discards the issuer and refuses a new CA on the same port", async () => {
  identity ??= await issueIdentity();
  const { dir } = socketPath();
  const replacement = await issueIdentity(dir);
  expect(readdirSync(dir)).toEqual([]);
  const root = new X509Certificate(replacement.ca);
  const leaf = new X509Certificate(replacement.cert);
  const key = createPrivateKey(replacement.key);
  expect(root.ca).toBe(true);
  expect(leaf.ca).toBe(false);
  expect(leaf.verify(root.publicKey)).toBe(true);
  expect(leaf.checkPrivateKey(key)).toBe(true);
  expect(root.checkPrivateKey(key)).toBe(false);
  expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1");
  expect(leaf.checkHost("localhost")).toBeUndefined();
  const listener = await listenHttp(service, accesses, identity);
  const auth = headers(register("https").secret);
  const { url } = listener;
  expect(url.hostname).toBe("127.0.0.1");
  expect((await fetchLocal(url, { headers: auth })).status).toBe(400);
  await listener.close();
  const received = vi.fn();
  const other = createHttpsServer(replacement, (_req, res) => {
    received();
    res.end();
  });
  other.listen(Number(url.port), url.hostname);
  await once(other, "listening");
  cleanup.push(() => {
    other.close();
  });
  await expect(fetchLocal(url, { headers: auth })).rejects.toThrow(/certificate|issuer/i);
  expect(received).not.toHaveBeenCalled();
  const trusted = request(url, { ca: replacement.ca, agent: false });
  trusted.end();
  const [response] = await once(trusted, "response");
  response.resume();
  expect(received).toHaveBeenCalledOnce();
});

httpsTest("keeps the bearer credential out of SDK tool metadata", async () => {
  const connectServer = McpServer.prototype.connect;
  let stripped = false;
  vi.spyOn(McpServer.prototype, "connect").mockImplementationOnce(function (this: McpServer, t) {
    this.registerTool("probe", {}, async ({ requestInfo }) => {
      const headers = requestInfo?.headers;
      stripped = !!headers?.["mcp-session-id"] && !("authorization" in headers);
      return { content: [] };
    });
    return connectServer.call(this, t);
  });
  const { connect } = await http();
  const { client } = await connect();
  await client.callTool({ name: "probe" });
  expect(stripped).toBe(true);
});

httpsTest("rejects foreign hosts, origins and unregistered clients", async () => {
  const { auth, post, url } = await http();
  const sessions = vi.spyOn(service, "open");
  for (const host of ["127.0.0.1", "127.0.0.1:1", `localhost:${url.port}`]) {
    expect(await post(initialize, { ...auth, host })).toBe(421);
  }
  for (const origin of ["null", url.origin, "https://example.org"]) {
    expect(await post(initialize, { ...auth, origin })).toBe(403);
  }
  for (const authorization of ["Bearer test-token", `Bearer ${relayAccess.secret}`, ""]) {
    expect(await post(initialize, { authorization })).toBe(401);
  }
  for (const method of ["GET", "DELETE"]) {
    expect((await fetchLocal(url, { method })).status).toBe(401);
  }
  const duplicate = request(url, {
    ca: identity.ca,
    agent: false,
    headers: [
      "Host",
      url.host,
      "Authorization",
      auth.Authorization,
      "Authorization",
      auth.Authorization,
    ],
  });
  duplicate.end();
  const [reply] = await once(duplicate, "response");
  reply.resume();
  expect(reply.statusCode).toBe(401);
  expect(sessions).not.toHaveBeenCalled();
});

const proposal = {
  jsonrpc: "2.0",
  id: 8,
  method: "tools/call",
  params: {
    name: "submit_query",
    arguments: { target: "test", sql: "SELECT 1" },
  },
};
const waitFor = (request_id: string) => ({
  ...proposal,
  params: { name: "get_query_result", arguments: { request_id, wait_ms: 25000 } },
});
const submitters = () =>
  ctx.db.prepare("SELECT session_id FROM requests ORDER BY rowid").pluck().all() as string[];

httpsTest("dispatches a keyless submit once when the client refreshes headers on 401", async () => {
  const { connect, access, auth } = await http();
  let replacement: string | undefined;
  const refresh = vi.fn(headers);
  const { client } = await connect(auth, clientInfo, async (url, init) => {
    const response = await fetchLocal(url, init);
    if (response.status !== 401 || !replacement) return response;
    await response.text();
    expect(submissions()).toBe(0);
    const renewed = new Headers(init?.headers);
    renewed.set("Authorization", refresh(replacement).Authorization);
    return fetchLocal(url, { ...init, headers: renewed });
  });
  replacement = accesses.renew(access.registrationId);
  expect((await client.callTool(proposal.params)).isError).toBeFalsy();
  expect(refresh).toHaveBeenCalledOnce();
  expect(submissions()).toBe(1);
  expect(service.registrationFor(submitters()[0])).toBe(access.registrationId);
});

httpsTest("records only the retry after 401 or 404 without a repetition key", async () => {
  const { connect, post, access, auth } = await http();
  const a = await connect();
  const id = { "mcp-session-id": a.transport.sessionId! };
  const fresh = headers(accesses.renew(access.registrationId)!);
  expect(await post(proposal, { ...id, ...auth })).toBe(401);
  expect(submissions()).toBe(0);
  expect(await post(proposal, { ...id, ...fresh })).toBe(200);
  expect(submissions()).toBe(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
  expect(await post(proposal, { ...id, ...fresh })).toBe(404);
  expect(submissions()).toBe(1);
  const b = await connect(fresh);
  expect(await post(proposal, { ...fresh, "mcp-session-id": b.transport.sessionId! })).toBe(200);
  expect(submissions()).toBe(2);
  for (const sessionId of submitters()) {
    expect(listSessionRequests(ctx, sessionId)).toHaveLength(1);
  }
});

httpsTest("rechecks access after upload and closes a revoked session before a retry", async () => {
  const { connect, url, access, auth } = await http();
  const { transport } = await connect();
  const [sessionId] = sessionIds();
  const req = request(url, {
    method: "POST",
    ca: identity.ca,
    agent: false,
    headers: {
      ...auth,
      "mcp-session-id": transport.sessionId!,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
  });
  const reply = once(req, "response");
  const check = vi.spyOn(accesses, "authenticate");
  const data = JSON.stringify(proposal);
  req.write(data.slice(0, -1));
  await vi.waitFor(() => expect(check.mock.calls.length).toBeGreaterThan(0));
  accesses.revoke(access.registrationId);
  req.end("}");
  const [response] = await reply;
  response.resume();
  expect(response.statusCode).toBe(401);
  expect(getSession(ctx, sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(listSessionRequests(ctx, sessionId)).toEqual([]);
});

// The signals a decision wait listens on, found by its listener's name (waitForDecision in
// tools.ts), so a test can check the wait let go of each one.
function waitSignals() {
  const seen = new Set<AbortSignal>();
  const add = EventTarget.prototype.addEventListener;
  vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (
    this: EventTarget,
    type,
    listener,
    options,
  ) {
    if (type === "abort" && typeof listener === "function" && listener.name === "wake")
      seen.add(this as AbortSignal);
    return add.call(this, type, listener, options);
  });
  return seen;
}

function expectReleased(signals: Set<AbortSignal>) {
  expect(signals.size).toBe(1);
  for (const signal of signals) {
    expect(signal.aborted).toBe(true);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  }
}

httpsTest("keeps the proposal on revocation during a wait without prompting retry", async () => {
  const { connect, post, access, auth } = await http();
  const { client, transport } = await connect();
  const [sessionId] = sessionIds();
  const { requestId } = await call(client, proposal.params);
  const wait = waitFor(requestId);
  const signals = waitSignals();
  const pending = post(wait, { ...auth, "mcp-session-id": transport.sessionId! });
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  accesses.revoke(access.registrationId);
  expect(await pending).toBe(200);
  expect(ctx.waiters.size).toBe(0);
  expectReleased(signals);
  expect(listSessionRequests(ctx, sessionId).map((row) => row.state)).toEqual(["pending"]);
});

// The app's tools answer a refused call with a fixed text rather than a coded JSON error.
async function call(client: Client, tool: Parameters<Client["callTool"]>[0]) {
  const { content, isError } = await client.callTool({ arguments: {}, ...tool });
  if (!Array.isArray(content)) throw new Error();
  const item = content[0];
  if (item.type !== "text") throw new Error();
  return isError ? { error: item.text } : JSON.parse(item.text);
}
const unavailable = { error: "Request unavailable." };

async function checkOwners(clients: Client[], registrations: string[]) {
  const ids = await Promise.all(
    clients.map(async (client) => (await call(client, submit)).requestId),
  );
  expect(new Set(ids).size).toBe(clients.length);
  const sessions = ids.map((id) => get(ctx, id)!.sessionId);
  expect(sessions.map((id) => service.registrationFor(id))).toEqual(registrations);
  for (const id of sessions) {
    expect(getSession(ctx, id)).toMatchObject({ project: null, sessionLabel: "same" });
  }
  await call(clients[0], { ...label, arguments: { label: "changed" } });
  expect(sessions.map((id) => getSession(ctx, id)?.sessionLabel)).toEqual(
    clients.map((_, i) => (i ? "same" : "changed")),
  );
  for (const [i, client] of clients.entries()) {
    for (const request_id of ids) {
      if (request_id === ids[i]) continue;
      expect(await call(client, { name: "cancel_query", arguments: { request_id } })).toMatchObject(
        unavailable,
      );
    }
  }
  for (const _ of ids) {
    const { id, leaseId } = claim()!;
    resolve(ctx, id, leaseId!, {
      status: "approved",
      rows: [{ value: ids.indexOf(id) }],
      fields: [],
    });
  }
  for (const [i, client] of clients.entries()) {
    expect((await call(client, { name: "poll_results" })).results).toEqual([
      { requestId: ids[i], state: "approved", intent: null },
    ]);
    const own = { requestId: ids[i], terminal: { rows: [{ value: i }] } };
    expect(await call(client, submit)).toMatchObject(own);
    for (const request_id of ids) {
      expect(
        await call(client, { name: "get_query_result", arguments: { request_id } }),
      ).toMatchObject(request_id === ids[i] ? own : unavailable);
    }
  }
  return ids;
}

httpsTest(
  "isolates sessions across matching names, registrations and a changed clientInfo",
  async () => {
    const { connect, access, auth } = await http();
    const other = register("https");
    const clients = [
      await connect(),
      await connect(),
      await connect(headers(other.secret)),
      await connect(auth, { name: "renamed", version: "2" }),
    ];
    await checkOwners(
      clients.map(({ client }) => client),
      [access.registrationId, access.registrationId, other.registrationId, access.registrationId],
    );
  },
);

httpsTest("checks access and session before dispatch, including after DELETE", async () => {
  const { connect, post, auth } = await http();
  const a = await connect();
  const b = await connect();
  const [first] = sessionIds();
  expect(getSession(ctx, first)?.project).toBeNull();
  expect(a.transport.sessionId).not.toBe(first);
  const id = { "mcp-session-id": a.transport.sessionId! };
  const request = { jsonrpc: "2.0", id: 8, method: "tools/call", params: submit };
  expect(await post(request, id)).toBe(401);
  const other = headers(register("https").secret);
  expect(await post(request, { ...id, ...other })).toBe(404);
  expect(await post(request, { ...id, ...auth, origin: "null" })).toBe(403);
  expect(await post(request, auth)).toBe(400);
  expect(await post(initialize, auth)).toBe(200);
  expect(submissions()).toBe(0);

  for (const { client } of [a, b]) expect((await client.callTool(submit)).isError).toBeFalsy();
  const [ours, theirs] = submitters().map((sessionId) => ({
    sessionId,
    ...listSessionRequests(ctx, sessionId)[0],
  }));
  expect(ours.id).not.toBe(theirs.id);
  for (const name of ["get_query_result", "cancel_query"]) {
    expect(await call(b.client, { name, arguments: { request_id: ours.id } })).toEqual(unavailable);
  }
  await a.transport.terminateSession();
  expect(service.registrationFor(ours.sessionId)).toBeUndefined();
  expect(getSession(ctx, ours.sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(await post(request, { ...id, ...auth })).toBe(404);
  expect(submissions()).toBe(2);
  expect((await b.client.callTool(submit)).isError).toBeFalsy();
  expect(listSessionRequests(ctx, theirs.sessionId)).toHaveLength(1);
  const fresh = await connect();
  expect((await call(fresh.client, { name: "poll_results" })).results).toEqual([]);
  expect(
    await call(fresh.client, { name: "get_query_result", arguments: { request_id: ours.id } }),
  ).toEqual(unavailable);
});

httpsTest("bounds silent handshakes per registration and reclaims them on wake", async () => {
  const { connect, post, auth } = await http();
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const { transport } = await connect();
  const id = sessionIds()[0];
  for (let i = 1; i < MAX_SESSIONS_PER_ACCESS; i++) expect(await post(initialize, auth)).toBe(200);
  expect(await post(initialize, auth)).toBe(503);
  expect(await post(initialize, headers(register("https").secret))).toBe(200);
  await transport.terminateSession();
  expect(service.registrationFor(id)).toBeUndefined();
  expect(await post(initialize, auth)).toBe(200);
  expect(await post(initialize, auth)).toBe(503);
  vi.setSystemTime(Date.now() + 30 * 60_000);
  expect(await post(initialize, auth)).toBe(200);
});

httpsTest("expires an idle session despite pings and an open event stream", async () => {
  const { connect, post, auth } = await http();
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const { client, transport } = await connect();
  const [sessionId] = sessionIds();
  const { requestId } = await call(client, submit);
  await vi.advanceTimersByTimeAsync(60_000);
  await call(client, { name: "poll_results" });
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1000);
  expect(getSession(ctx, sessionId)?.leftAt).toBeNull();
  await client.ping();
  await vi.advanceTimersByTimeAsync(1000);
  expect(getSession(ctx, sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(await post(initialize, { "mcp-session-id": transport.sessionId!, ...auth })).toBe(404);
  const replacement = await connect();
  expect(replacement.transport.sessionId).not.toEqual(transport.sessionId);
  expect((await call(replacement.client, { name: "poll_results" })).results).toEqual([]);
  expect(
    await call(replacement.client, {
      name: "get_query_result",
      arguments: { request_id: requestId },
    }),
  ).toEqual(unavailable);
  expect((await replacement.client.callTool(submit)).isError).toBeFalsy();
  expect(get(ctx, requestId)?.sessionId).toBe(sessionId);
});

const waiting = (id: number | string) => ({
  jsonrpc: "2.0" as const,
  id,
  method: "tools/call",
  params: { name: "poll_results", arguments: { wait_ms: 25000 } },
});
const cancel = (requestId: number) => ({
  jsonrpc: "2.0" as const,
  method: "notifications/cancelled",
  params: { requestId },
});

httpsTest("skips stale presence after sleep and ends the pending call", async () => {
  const { connect, post, auth } = await http();
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const seen = (id: string) =>
    ctx.db.prepare("SELECT last_seen FROM sessions WHERE session_id = ?").pluck().get(id);
  await connect();
  const idle = sessionIds()[0];
  const { client, transport } = await connect();
  const { requestId } = await call(client, submit);
  const sessionId = get(ctx, requestId)!.sessionId;
  const pending = call(client, waiting(10).params);
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  vi.setSystemTime(Date.now() + 30 * 60_000);
  expect(await post(proposal, { ...auth, "mcp-session-id": transport.sessionId! })).toBe(404);
  expect(ctx.waiters.size).toBe(1);
  const before = [seen(idle), seen(sessionId)];
  // What the app runs on wake and on its heartbeat interval.
  resume();
  expect([seen(idle), seen(sessionId)]).toEqual(before);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await pending).toEqual({ error: "Session unavailable." });
  expect(service.registrationFor(idle)).toBeUndefined();
  await vi.waitFor(() => expect(getSession(ctx, idle)?.leftAt).toEqual(expect.any(Number)));
  await vi.waitFor(() => expect(service.registrationFor(sessionId)).toBeUndefined());
});

it("keeps streams on one registration independent and drops presence with the last stream", async () => {
  async function connect(access = relayAccess, info = clientInfo) {
    const client = new Client(info);
    cleanup.push(() => client.close());
    const [remote, local] = InMemoryTransport.createLinkedPair();
    const session = service.open(local, "relay", access.registrationId)!;
    await Promise.all([session.connected, client.connect(remote)]);
    await client.callTool(label);
    return { client, sessionId: session.sessionId };
  }
  const a = await connect();
  const b = await connect();
  const other = register("relay");
  const c = await connect(other);
  const d = await connect(relayAccess, { name: "renamed", version: "2" });
  const ids = await checkOwners(
    [a.client, b.client, c.client, d.client],
    [
      relayAccess.registrationId,
      relayAccess.registrationId,
      other.registrationId,
      relayAccess.registrationId,
    ],
  );
  await c.client.close();
  await d.client.close();
  await a.client.close();
  await vi.waitFor(() => expect(service.registrationFor(a.sessionId)).toBeUndefined());
  expect(getSession(ctx, a.sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(service.registrationFor(b.sessionId)).toBe(relayAccess.registrationId);
  expect(getSession(ctx, b.sessionId)?.leftAt).toBeNull();
  expect(get(ctx, ids[0])?.state).toBe("approved");
  const fresh = await connect();
  expect((await call(fresh.client, { name: "poll_results" })).results).toEqual([]);
  expect(
    await call(fresh.client, { name: "get_query_result", arguments: { request_id: ids[0] } }),
  ).toEqual(unavailable);
  await fresh.client.close();
  // The next heartbeat refreshes the surviving stream's presence alone, never its activity.
  const seen = (id: string) =>
    ctx.db.prepare("SELECT last_seen, last_active FROM sessions WHERE session_id = ?").get(id) as {
      last_seen: number;
      last_active: number | null;
    };
  const [gone, survivor] = [seen(a.sessionId), seen(b.sessionId)];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + SESSION_HEARTBEAT_MS);
  resume();
  expect(seen(a.sessionId)).toEqual(gone);
  expect(seen(b.sessionId)).toEqual({ last_seen: Date.now(), last_active: survivor.last_active });
  vi.useRealTimers();
  await b.client.close();
  await vi.waitFor(() => expect(getSession(ctx, b.sessionId)?.leftAt).toEqual(expect.any(Number)));
});

it.each([false, true])(
  "does not revive an HTTP session after sleep (waiting %s)",
  async (waitingOnQuery) => {
    vi.useFakeTimers();
    const [remote, local] = InMemoryTransport.createLinkedPair();
    const session = service.open(local, "http", register("https").registrationId)!;
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    await Promise.all([session.connected, client.connect(remote)]);
    await client.callTool(label);
    if (waitingOnQuery) {
      const { requestId } = await call(client, submit);
      const pending = call(client, waitFor(requestId).params);
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.waiters.size).toBe(1);
      vi.setSystemTime(Date.now() + 30 * 60_000);
      expect(session.expired()).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(await pending).toEqual({ error: "Session unavailable." });
      expect(get(ctx, requestId)?.state).toBe("pending");
      expect(submissions()).toBe(1);
      expect(service.registrationFor(session.sessionId)).toBeUndefined();
      return;
    }
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await expect(client.callTool(submit)).rejects.toThrow();
    expect(submissions()).toBe(0);
    expect(listSessionRequests(ctx, session.sessionId)).toEqual([]);
  },
);

it("caps sessions per registration and expires idle HTTP sessions", async () => {
  vi.useFakeTimers();
  const { registrationId } = register("https");
  const open = (id: string = registrationId) =>
    service.open(InMemoryTransport.createLinkedPair()[1], "http", id);
  expect(open("")).toBeUndefined();
  for (let i = 0; i < MAX_SESSIONS_PER_ACCESS; i++) await open()!.connected;
  expect(open()).toBeUndefined();
  await open(register("https").registrationId)!.connected;
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(vi.getTimerCount()).toBe(0);
  const next = open()!;
  await next.connected;
  expect(service.registrationFor(next.sessionId)).toBe(registrationId);
  await next.close();
});

it("counts incomplete relay handshakes against their registration until closed", async () => {
  const open = (id: string = relayAccess.registrationId) =>
    service.open(InMemoryTransport.createLinkedPair()[1], "relay", id);
  expect(open("")).toBeUndefined();
  const first = open()!;
  await first.connected;
  for (let i = 1; i < MAX_SESSIONS_PER_ACCESS; i++) await open()!.connected;
  expect(open()).toBeUndefined();
  await open(register("relay").registrationId)!.connected;
  await first.close();
  await open()!.connected;
  expect(open()).toBeUndefined();
});

httpsTest.each([0, "", 10])(
  "releases a disconnected POST with ID %j without closing the session",
  async (id) => {
    const { connect, post, auth } = await http();
    const { client, transport } = await connect();
    await client.callTool(submit);
    const controller = new AbortController();
    const signals = waitSignals();
    const pending = post(
      waiting(id),
      { "mcp-session-id": transport.sessionId!, ...auth },
      controller.signal,
    );
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(0));
    expectReleased(signals);
    await client.ping();
  },
);

httpsTest("closes a cancelled HTTP wait without cancelling the proposal", async () => {
  const { connect, post, auth } = await http();
  const { client, transport } = await connect();
  await client.callTool(submit);
  const headers = { "mcp-session-id": transport.sessionId!, ...auth };
  const pending = post(waiting(10), headers);
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  expect(await post(cancel(10), headers)).toBe(202);
  expect(await pending).toBe(200);
  expect(listSessionRequests(ctx, sessionIds()[0])[0].state).toBe("pending");
});

function socketPath() {
  const dir = mkdtempSync(join(tmpdir(), "gk-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "mcp") };
}

function startSocket(path: string) {
  return listenSocket(service, path, accesses, signing.privateKey);
}

function stream(
  path: string,
  version: number,
  protocolVersion = "2025-06-18",
  secret = relayAccess.secret,
) {
  const socket = createConnection(path);
  cleanup.push(() => socket.destroy());
  const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
  const request = { ...initialize, params: { ...initialize.params, protocolVersion } };
  socket.write(
    `Gatekeeper/${version} 1.1.0 ${randomBytes(32).toString("base64")}\n${secret}\n${JSON.stringify(request)}\n${JSON.stringify(initialized)}\n`,
  );
  return { socket, read: async () => (await reader.next()).value };
}

async function connectedRelay() {
  const { path } = socketPath();
  const listener = await startSocket(path);
  cleanup.push(listener.close);
  const { socket, read } = stream(path, 1);
  await read();
  expect(await read()).toBe("Gatekeeper/1");
  expect(JSON.parse(await read()).result.protocolVersion).toBe("2025-06-18");
  const send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
  send({ ...proposal, params: label });
  expect(JSON.parse(await read()).result.isError).toBeFalsy();
  return { socket, read, send };
}

it.skipIf(process.platform === "win32").each([
  ["cancel", 10],
  ["revoke", 10],
  ["disconnect", 0],
  ["disconnect", ""],
  ["disconnect", 10],
] as const)("releases the relay wait on %s with ID %j and keeps the proposal", async (end, id) => {
  const { socket, read, send } = await connectedRelay();
  send(proposal);
  const { requestId } = JSON.parse(JSON.parse(await read()).result.content[0].text);
  const signals = waitSignals();
  send(end === "revoke" ? waitFor(requestId) : waiting(id));
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  if (end === "cancel") {
    send(cancel(id));
    send({ jsonrpc: "2.0", method: "ping", id: 11 });
    expect(JSON.parse(await read())).toMatchObject({ id: 11, result: {} });
  } else {
    if (end === "revoke") accesses.revoke(relayAccess.registrationId);
    else socket.end();
    await once(socket, "close");
  }
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(0));
  expectReleased(signals);
  expect(get(ctx, requestId)?.state).toBe("pending");
  expect(submissions()).toBe(1);
});

it.skipIf(process.platform === "win32")(
  "keeps the relay credential out of SDK tool metadata",
  async () => {
    const connect = McpServer.prototype.connect;
    vi.spyOn(McpServer.prototype, "connect").mockImplementationOnce(function (this: McpServer, t) {
      this.registerTool("probe", {}, async ({ requestInfo, authInfo }) => ({
        content: [{ type: "text", text: JSON.stringify({ requestInfo, authInfo }) }],
      }));
      return connect.call(this, t);
    });
    const { send, read } = await connectedRelay();
    send({ ...proposal, params: { name: "probe" } });
    expect(JSON.parse(await read()).result.content[0].text).toBe("{}");
  },
);

it.skipIf(process.platform === "win32")("forgets a cancelled relay metadata wait", async () => {
  const { send } = await connectedRelay();
  const signals = waitSignals();
  send({ ...waiting(10), params: { name: "get_connection_info", arguments: { target: "test" } } });
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  send(cancel(10));
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(0));
  expectReleased(signals);
  expect(ctx.db.prepare("SELECT id FROM metadata").get()).toBeUndefined();
});

it.skipIf(process.platform === "win32")(
  "checks the saved channel before each relay call",
  async () => {
    const { socket, send } = await connectedRelay();
    ctx.db
      .prepare("UPDATE registrations SET channel='https' WHERE id=?")
      .run(relayAccess.registrationId);
    send(proposal);
    await once(socket, "close");
    expect(submissions()).toBe(0);
    expect(accesses.authenticate("relay", relayAccess.secret)).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the relay socket private and bounds the first line before authentication",
  async () => {
    const { path } = socketPath();
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await expect(startSocket(path)).rejects.toMatchObject({ code: "EADDRINUSE" });
    const sessions = vi.spyOn(service, "open");
    async function send(line: string) {
      const socket = createConnection(path);
      cleanup.push(() => socket.destroy());
      socket.write(line);
      let reply = "";
      for await (const chunk of socket) reply += chunk;
      return reply;
    }
    const limit = " ".repeat(MAX_INPUT);
    expect(await send(`${limit}\n`)).toBe("Unsupported\n");
    expect(await send(`${limit} `)).toBe("");
    expect(sessions).not.toHaveBeenCalled();
  },
  // The five-second handshake timeout would also close an unterminated line.
  3000,
);

it.skipIf(process.platform === "win32")(
  "refuses a full relay registration until a stream ends",
  async () => {
    const { path } = socketPath();
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const create = vi.spyOn(service, "open");
    async function connect(access = relayAccess) {
      const connection = stream(path, 1, undefined, access.secret);
      await connection.read();
      expect(await connection.read()).toBe("Gatekeeper/1");
      await connection.read();
      return connection.socket;
    }
    const first = await connect();
    for (let i = 1; i < MAX_SESSIONS_PER_ACCESS; i++) await connect();
    const known = sessionIds().length;
    const full = stream(path, 1);
    expect(await full.read()).toBeTruthy();
    expect(await full.read()).toBeUndefined();
    expect(create.mock.results.filter(({ value }) => value)).toHaveLength(MAX_SESSIONS_PER_ACCESS);
    expect(sessionIds()).toHaveLength(known);
    await connect(register("relay"));
    first.end();
    await once(first, "close");
    await connect();
  },
);

it.skipIf(process.platform === "win32")(
  "accepts the previous minor over protocol 1 and refuses an unknown protocol before initialization",
  async () => {
    const { path, dir } = socketPath();
    chmodSync(dir, 0o755);
    await expect(startSocket(path)).rejects.toThrow("Private");
    chmodSync(dir, 0o700);
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const sessions = vi.spyOn(service, "open");
    expect(await stream(path, 2).read()).toBe("Unsupported");
    const wrong = stream(path, 1, undefined, register("https").secret);
    await wrong.read();
    expect(await wrong.read()).toBe("Denied");
    expect(sessions).not.toHaveBeenCalled();
    const a = stream(path, 1);
    const b = stream(path, 1, "2099-01-01");
    for (const [connection, expected] of [
      [a, "2025-06-18"],
      [b, "2025-11-25"],
    ] as const) {
      await connection.read();
      expect(await connection.read()).toBe("Gatekeeper/1");
      expect(JSON.parse(await connection.read()).result.protocolVersion).toBe(expected);
    }
    const [first, second] = sessions.mock.results.map((result) => result.value!.sessionId);
    expect(first).not.toEqual(second);
    a.socket.end();
    await once(a.socket, "close");
    await vi.waitFor(() => expect(getSession(ctx, first)?.leftAt).toEqual(expect.any(Number)));
    expect(service.registrationFor(first)).toBeUndefined();
    expect(service.registrationFor(second)).toBe(relayAccess.registrationId);
    expect(getSession(ctx, second)?.leftAt).toBeNull();
    accesses.revoke(relayAccess.registrationId);
    await once(b.socket, "close");
    await vi.waitFor(() => expect(getSession(ctx, second)?.leftAt).toEqual(expect.any(Number)));
  },
);

const nativeRelay =
  process.platform === "darwin" && spawnSync("/usr/bin/xcode-select", ["-p"]).status === 0;

function buildRelay(dir: string) {
  const command = join(dir, "relay");
  execFileSync("swiftc", [
    "-parse-as-library",
    fileURLToPath(new URL("./relay.swift", import.meta.url)),
    "-o",
    command,
  ]);
  return command;
}

function relayTransport(command: string, path: string, access = relayAccess) {
  const child = spawn(command, [path], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const done = once(child, "close");
  cleanup.push(async () => {
    child.stdin.end();
    await done;
  });
  const key = signing.publicKey.export({ format: "jwk" }).x!;
  const pipe = child.stdio[3];
  if (!pipe || !("end" in pipe)) throw new Error();
  pipe.end(Buffer.concat([Buffer.from(key, "base64url"), Buffer.from(access.secret)]));
  // Use the SDK's newline framing with our own child so fd 3 stays out of argv and MCP.
  const transport = new StdioServerTransport(child.stdout, child.stdin);
  child.once("close", () => transport.onclose?.());
  return transport;
}

it.runIf(nativeRelay)(
  "keeps ownership on each native relay stream regardless of clientInfo",
  async () => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const other = register("relay");
    const registrations = [relayAccess, relayAccess, other, relayAccess];
    const clients = await Promise.all(
      registrations.map(async (access, i) => {
        const client = new Client(i === 3 ? { name: "renamed", version: "2" } : clientInfo);
        cleanup.push(() => client.close());
        await client.connect(relayTransport(command, path, access));
        await client.callTool(label);
        return client;
      }),
    );
    await checkOwners(
      clients,
      registrations.map((access) => access.registrationId),
    );
  },
  30000,
);

it.runIf(nativeRelay)(
  "withholds access and initialization from a peer with a wrong key, PID or socket mode",
  async () => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const other = generateKeyPairSync("ed25519");
    let attempts = 0;
    let unexpected = false;
    const server = createServer((socket) => {
      createInterface({ input: socket }).on("line", (line) => {
        if (!line.startsWith("Gatekeeper/1 ")) {
          unexpected = true;
          return;
        }
        attempts++;
        const proof =
          attempts === 1
            ? serviceProof(line, other.privateKey)
            : sign(null, Buffer.from(`${line} 0`), signing.privateKey).toString("base64");
        socket.write(`${proof}\n`);
      });
    });
    server.listen(path);
    await once(server, "listening");
    cleanup.push(() => {
      server.close();
    });
    chmodSync(path, 0o666);
    const relay = relayTransport(command, path);
    cleanup.push(() => relay.close());
    await relay.start();
    await relay.send({ ...initialize, jsonrpc: "2.0" });
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(attempts).toBe(0);
    chmodSync(path, 0o600);
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(2), { timeout: 3500 });
    expect(unexpected).toBe(false);
  },
  30000,
);

it.runIf(nativeRelay).each(["renew", "revoke"] as const)(
  "stops the relay when the verified service refuses a stale credential after %s",
  async (change) => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const client = new Client(clientInfo);
    const closed = vi.fn();
    client.onclose = closed;
    await client.connect(relayTransport(command, path));
    accesses[change](relayAccess.registrationId);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 3000 });
    const stale = new Client(clientInfo);
    await expect(stale.connect(relayTransport(command, path))).rejects.toThrow(
      "Gatekeeper denied access. Ask the user to connect this agent again.",
    );
  },
  30000,
);

it.runIf(nativeRelay)(
  "announces its bundle version and stops on an incompatible service",
  async () => {
    const { path, dir } = socketPath();
    const bundle = join(dir, "Relay.app", "Contents");
    const bin = join(bundle, "MacOS");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bundle, "Info.plist"),
      `<plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>relay</string>
    <key>CFBundleShortVersionString</key><string>1.1.0</string>
  </dict></plist>`,
    );
    const command = buildRelay(bin);
    const frames: string[] = [];
    const incompatible = createServer((socket) => {
      socket.on("data", (chunk) => {
        frames.push(chunk.toString());
        if (frames.join("").endsWith("\n")) socket.end("Unsupported\n");
      });
    });
    incompatible.listen(path);
    await once(incompatible, "listening");
    chmodSync(path, 0o600);
    cleanup.push(() => incompatible.close());
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    await expect(
      client.connect(relayTransport(command, path), {
        timeout: 6500,
      }),
    ).rejects.toThrow("Gatekeeper version mismatch.");
    expect(frames.join("")).toMatch(/^Gatekeeper\/1 1\.1\.0 [\w+/]{43}=\n$/);
  },
  30000,
);

it.runIf(nativeRelay)(
  "replays the negotiated revision and accepts only compatible capability changes",
  async () => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const revisions: string[] = [];
    let completed = 0;
    const service = createServer((socket) => {
      createInterface({ input: socket }).on("line", (line) => {
        if (line.startsWith("Gatekeeper/1 Unknown "))
          return socket.write(`${serviceProof(line, signing.privateKey)}\n`);
        if (line === relayAccess.secret) return socket.write("Gatekeeper/1\n");
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          revisions.push(msg.params.protocolVersion);
          const tools = [
            { listChanged: true },
            { listChanged: true, added: true },
            { listChanged: false },
          ][completed];
          const result = {
            protocolVersion: "2025-11-25",
            capabilities: { tools },
            serverInfo: clientInfo,
          };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
        } else if (msg.method === "notifications/initialized") {
          completed++;
          socket.end();
        }
      });
    });
    service.listen(path);
    await once(service, "listening");
    chmodSync(path, 0o600);
    cleanup.push(() => service.close());
    const relay = relayTransport(command, path);
    cleanup.push(() => relay.close());
    const closed = vi.fn();
    relay.onclose = closed;
    relay.onmessage = vi.fn(() => relay.send({ ...initialized, jsonrpc: "2.0" }));
    await relay.start();
    await relay.send({
      ...initialize,
      jsonrpc: "2.0",
      params: { ...initialize.params, protocolVersion: "2099-01-01" },
    });
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5000 });
    expect(revisions).toEqual(["2099-01-01", "2025-11-25", "2025-11-25"]);
    expect(completed).toBe(2);
    expect(relay.onmessage).toHaveBeenCalledOnce();
  },
  30000,
);

it.runIf(nativeRelay)(
  "releases cancelled relay calls and delivers a dense result in the same session",
  async () => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    const transport = relayTransport(command, path);
    await client.connect(transport);
    await client.callTool(label);
    await client.callTool(submit);
    for (let id = 10; id < 140; id++) {
      await transport.send(waiting(id));
      await transport.send(cancel(id));
    }
    await client.ping();
    const { id, leaseId } = claim()!;
    const rows = Array(1000).fill({ values: Array(3000).fill(0) });
    resolve(ctx, id, leaseId!, { status: "approved", rows, fields: [] });
    const reply = await client.callTool({
      name: "get_query_result",
      arguments: { request_id: id },
    });
    expect(reply.isError).toBeFalsy();
    expect(JSON.stringify(reply.content).length).toBeGreaterThan(6_000_000);
    await client.ping();
  },
  30000,
);

it.runIf(nativeRelay)(
  "keeps the native relay alive, fails interrupted calls and replays only initialization",
  async () => {
    const { path, dir } = socketPath();
    const command = buildRelay(dir);
    const sessions = vi.spyOn(service, "open");
    let listener = await startSocket(path);
    cleanup.push(() => listener.close());
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    await client.connect(relayTransport(command, path), { timeout: 6500 });
    await client.callTool(label);
    const { requestId } = await call(client, submit);
    const original = get(ctx, requestId)!;
    const lost = expect(client.callTool(waitFor(requestId).params)).rejects.toThrow("Audit Trail");
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
    await listener.close();
    await lost;
    await expect(client.callTool(submit)).rejects.toThrow("unavailable");
    const connectServer = McpServer.prototype.connect;
    vi.spyOn(McpServer.prototype, "connect").mockImplementationOnce(function (this: McpServer, t) {
      this.server.registerCapabilities({ prompts: {} });
      return connectServer.call(this, t);
    });
    listener = await startSocket(path);
    await vi.waitFor(() => expect(sessions).toHaveBeenCalledTimes(2), { timeout: 3000 });
    const fresh = sessions.mock.results[1].value!.sessionId;
    await vi.waitFor(() => expect(getSession(ctx, fresh)).toBeTruthy());
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(await client.callTool(submit))).toContain("set_session_label");
    expect(submissions()).toBe(1);
    expect(listSessionRequests(ctx, fresh)).toEqual([]);
    await client.callTool(label);
    await client.callTool(submit);
    expect(listSessionRequests(ctx, fresh)[0].id).not.toBe(original.id);
    expect(get(ctx, original.id)?.state).toBe("pending");
  },
  30000,
);
