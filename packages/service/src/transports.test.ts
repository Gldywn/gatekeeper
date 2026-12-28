import { execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { getEventListeners, once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccessRegistry } from "./access.js";
import { SESSION_HEARTBEAT_MS } from "./config.js";
import { collect, complete } from "./metadata.js";
import { MAX_INPUT } from "./protocol.js";
import { createTemporaryTables, setProfiles } from "./queue.js";
import { appSessions } from "./service.js";
import { MAX_SESSIONS_PER_ACCESS, type ServiceSessions } from "./sessions.js";
import { listenSocket, serviceProof } from "./socket.js";
import { createContext, migrate, type StoreContext } from "./store/db.js";
import { claimNext, get, listSessionRequests, resolve } from "./store/requests.js";
import { getSession } from "./store/sessions.js";

// The relay carries the app's own MCP sessions (appSessions in service.ts) over a store
// with one saved database, "test", that every registration below is allowed to read.
let ctx: StoreContext;
let service: ServiceSessions;
let resume: () => void;
let accesses: AccessRegistry;
let relayAccess: ReturnType<AccessRegistry["register"]>;
const signing = generateKeyPairSync("ed25519");
const database = { profileId: "profile", destinationRevision: "revision", name: "test" };

function register() {
  const access = accesses.register();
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

const cleanup: (() => unknown)[] = [];
const clientInfo = { name: "test", version: "0" };
const info = { name: "get_connection_info", arguments: { target: "test" } };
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
  setProfiles(ctx, "installation", [{ ...database, readOnly: false }]);
  relayAccess = register();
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

it("keeps the relay registration across restart and renewal, never across revocation", () => {
  const { dir } = socketPath();
  const path = join(dir, "registry");
  const original = new Database(path);
  migrate(original);
  const first = new AccessRegistry(original).register();
  original.close();
  const db = new Database(path);
  cleanup.push(() => db.close());
  const registry = new AccessRegistry(db);
  expect(registry.authenticate(first.secret)).toBe(first.registrationId);
  expect(registry.authenticate(first.registrationId)).toBeUndefined();
  const renewed = registry.renew(first.registrationId);
  expect(registry.authenticate(first.secret)).toBeUndefined();
  expect(registry.authenticate(renewed)).toBe(first.registrationId);
  registry.revoke(first.registrationId);
  expect(registry.authenticate(renewed)).toBeUndefined();
  expect(registry.renew(first.registrationId)).toBeUndefined();
  expect(registry.register().registrationId).not.toBe(first.registrationId);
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

// The app's tools answer a refused call with a fixed text rather than a coded JSON error.
async function call(client: Client, tool: Parameters<Client["callTool"]>[0]) {
  const { content, isError } = await client.callTool({ arguments: {}, ...tool });
  if (!Array.isArray(content)) throw new Error();
  const item = content[0];
  if (item.type !== "text") throw new Error();
  return isError ? { error: item.text } : JSON.parse(item.text);
}
const unavailable = { error: "Request unavailable." };

async function answerInfo() {
  await vi.waitFor(() => {
    const batch = collect(ctx) as { batch?: string };
    if (!batch.batch) throw Error();
    expect(
      complete(ctx, {
        command: "collected",
        ...database,
        batch: batch.batch,
        result: { databaseName: "billing", schema: "public", capturedAt: ctx.now() },
      }),
    ).toEqual({});
  });
}

function prepared(value: { databaseName: string; databaseRef: string }) {
  expect(value.databaseName).toBe("billing");
  expect(value.databaseRef).toEqual(expect.any(String));
  return { ...submit, arguments: { ...submit.arguments, database_ref: value.databaseRef } };
}

async function prepare(client: Client) {
  const reply = call(client, info);
  await answerInfo();
  return prepared(await reply);
}

async function checkOwners(clients: Client[], registrations: string[]) {
  const inputs: ReturnType<typeof prepared>[] = [];
  for (const client of clients) inputs.push(await prepare(client));
  expect(new Set(inputs.map((input) => input.arguments.database_ref)).size).toBe(clients.length);
  if (clients.length > 1)
    expect((await call(clients[1], inputs[0])).error).toContain("get_connection_info");
  const ids = await Promise.all(
    clients.map(async (client, i) => (await call(client, inputs[i])).requestId),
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
    expect(await call(client, inputs[i])).toMatchObject(own);
    for (const request_id of ids) {
      expect(
        await call(client, { name: "get_query_result", arguments: { request_id } }),
      ).toMatchObject(request_id === ids[i] ? own : unavailable);
    }
  }
  return ids;
}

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

it("keeps streams on one registration independent and drops presence with the last stream", async () => {
  async function connect(access = relayAccess, info = clientInfo) {
    const client = new Client(info);
    cleanup.push(() => client.close());
    const [remote, local] = InMemoryTransport.createLinkedPair();
    const session = service.open(local, access.registrationId)!;
    await Promise.all([session.connected, client.connect(remote)]);
    await client.callTool(label);
    return { client, sessionId: session.sessionId };
  }
  const a = await connect();
  const b = await connect();
  const other = register();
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

it("counts incomplete relay handshakes against their registration until closed", async () => {
  const open = (id: string = relayAccess.registrationId) =>
    service.open(InMemoryTransport.createLinkedPair()[1], id);
  expect(open("")).toBeUndefined();
  const first = open()!;
  await first.connected;
  for (let i = 1; i < MAX_SESSIONS_PER_ACCESS; i++) await open()!.connected;
  expect(open()).toBeUndefined();
  await open(register().registrationId)!.connected;
  await first.close();
  await open()!.connected;
  expect(open()).toBeUndefined();
});

function socketPath() {
  const dir = mkdtempSync(join(tmpdir(), "gk-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "mcp") };
}

function startSocket(path: string) {
  return listenSocket(service, path, accesses, signing.privateKey);
}

function handshake(path: string, version = 1, secret = relayAccess.secret) {
  const socket = createConnection(path);
  cleanup.push(() => socket.destroy());
  const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(`Gatekeeper/${version} 1.1.0 ${randomBytes(32).toString("base64")}\n${secret}\n`);
  return { socket, read: async () => (await reader.next()).value };
}

function stream(
  path: string,
  version: number,
  protocolVersion = "2025-06-18",
  secret = relayAccess.secret,
) {
  const connection = handshake(path, version, secret);
  const request = { ...initialize, params: { ...initialize.params, protocolVersion } };
  connection.socket.write(`${JSON.stringify(request)}\n${JSON.stringify(initialized)}\n`);
  return connection;
}

it.skipIf(process.platform === "win32")(
  "releases a silent relay handshake without a client close",
  async () => {
    const { path } = socketPath();
    const listener = await startSocket(path);
    cleanup.push(listener.close);
    const open = vi.spyOn(service, "open");
    const { read } = handshake(path);
    await read();
    expect(await read()).toBe("Gatekeeper/1");
    const { sessionId } = open.mock.results[0].value!;
    expect(service.registrationFor(sessionId)).toBe(relayAccess.registrationId);
    expect(await read()).toBeUndefined();
    await vi.waitFor(() => expect(service.registrationFor(sessionId)).toBeUndefined());
  },
  10000,
);

it.skipIf(process.platform === "win32")("refuses a relay call before initialize", async () => {
  const { path } = socketPath();
  const listener = await startSocket(path);
  cleanup.push(listener.close);
  const { socket, read } = handshake(path);
  await read();
  expect(await read()).toBe("Gatekeeper/1");
  socket.write(`${JSON.stringify(proposal)}\n`);
  expect(await read()).toBe("Unsupported");
  expect(submissions()).toBe(0);
});

async function connectedRelay(protocolVersion = "2025-06-18") {
  const { path } = socketPath();
  const listener = await startSocket(path);
  cleanup.push(listener.close);
  const { socket, read } = stream(path, 1, protocolVersion);
  await read();
  expect(await read()).toBe("Gatekeeper/1");
  expect(JSON.parse(await read()).result.protocolVersion).toBe(protocolVersion);
  const send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
  send({ ...proposal, params: label });
  expect(JSON.parse(await read()).result.isError).toBeFalsy();
  const prepareCall = async () => {
    send({ ...proposal, id: 9, params: info });
    await answerInfo();
    const params = prepared(JSON.parse(JSON.parse(await read()).result.content[0].text));
    return { ...proposal, params };
  };
  return { socket, read, send, prepareCall };
}

it.skipIf(process.platform === "win32").each(["2025-06-18", "2025-11-25"])(
  "requires preparation on %s and keeps the relay session",
  async (version) => {
    const { send, read, prepareCall } = await connectedRelay(version);
    send(proposal);
    const legacy = JSON.parse(await read()).result;
    expect(legacy.isError).toBe(true);
    expect(JSON.stringify(legacy.content)).toContain("database_ref");
    expect(submissions()).toBe(0);
    send(await prepareCall());
    expect(JSON.parse(JSON.parse(await read()).result.content[0].text)).toMatchObject({
      state: "pending",
    });
  },
);

it.skipIf(process.platform === "win32")("ends a relay wait after sleep", async () => {
  const { send, read, prepareCall } = await connectedRelay();
  send(await prepareCall());
  const { requestId } = JSON.parse(JSON.parse(await read()).result.content[0].text);
  vi.useFakeTimers({ toFake: ["Date"] });
  send(waitFor(requestId));
  await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
  vi.setSystemTime(Date.now() + 30_000);
  expect(JSON.parse(JSON.parse(await read()).result.content[0].text)).toMatchObject({
    requestId,
    state: "pending",
  });
  expect(ctx.waiters.size).toBe(0);
});

it.skipIf(process.platform === "win32").each([
  ["cancel", 10],
  ["revoke", 10],
  ["disconnect", 0],
  ["disconnect", ""],
  ["disconnect", 10],
] as const)("releases the relay wait on %s with ID %j and keeps the proposal", async (end, id) => {
  const { socket, read, send, prepareCall } = await connectedRelay();
  send(await prepareCall());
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
        content: [{ type: "text", text: requestInfo || authInfo ? "exposed" : "private" }],
      }));
      return connect.call(this, t);
    });
    const { send, read } = await connectedRelay();
    send({ ...proposal, params: { name: "probe" } });
    expect(JSON.parse(await read()).result.content[0].text).toBe("private");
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
    expect(accesses.authenticate(relayAccess.secret)).toBeUndefined();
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
    await connect(register());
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
    const old = register();
    ctx.db.prepare("UPDATE registrations SET channel='https' WHERE id=?").run(old.registrationId);
    const wrong = stream(path, 1, undefined, old.secret);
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
    const other = register();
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
    await client.callTool(await prepare(client));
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
    const prior = await prepare(client);
    const { requestId } = await call(client, prior);
    const original = get(ctx, requestId)!;
    const lost = expect(client.callTool(waitFor(requestId).params)).rejects.toThrow("Audit Trail");
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
    await listener.close();
    await lost;
    await expect(client.callTool(prior)).rejects.toThrow("unavailable");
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
    expect(JSON.stringify(await client.callTool(prior))).toContain("set_session_label");
    expect(submissions()).toBe(1);
    expect(listSessionRequests(ctx, fresh)).toEqual([]);
    await client.callTool(label);
    expect((await call(client, prior)).error).toContain("get_connection_info");
    expect(submissions()).toBe(1);
    const current = await prepare(client);
    expect(current.arguments.database_ref).not.toBe(prior.arguments.database_ref);
    await client.callTool(current);
    expect(listSessionRequests(ctx, fresh)[0].id).not.toBe(original.id);
    expect(get(ctx, original.id)?.state).toBe("pending");
  },
  30000,
);
