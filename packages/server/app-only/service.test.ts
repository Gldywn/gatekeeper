import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { type AddressInfo, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, duplexPair } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BROKER_HOST } from "../src/config.js";
import { startRuntime } from "../src/runtime.js";
import { stampAuto } from "../src/store/alerts.js";
import { createContext, migrate, queueTransaction, type StoreContext } from "../src/store/db.js";
import { pairedAt } from "../src/store/pairing.js";
import * as requests from "../src/store/requests.js";
import { claimNext, get, markExecuting, resolve, submit } from "../src/store/requests.js";
import { getSession, listSessions } from "../src/store/sessions.js";
import { SERVER_IDENTITY } from "../src/version.js";
import { listenHttp } from "./http.js";
import { hasOpenSSL, issueIdentity, trustLocal } from "./identity.js";
import { lines } from "./private.js";
import { decideTarget, type Profile, profileScope } from "./queue.js";
import { startAppService } from "./service.js";
import * as sockets from "./socket.js";
import { serviceProof } from "./socket.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const info = { name: "test", version: "1" };
const label = { name: "set_session_label", arguments: { label: "Find invoices" } };
type App = Awaited<ReturnType<typeof start>>;
const cleanup: (() => unknown)[] = [];

function root() {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gk-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function options(stateDir: string, socketDir = stateDir) {
  const [control, peer] = duplexPair();
  cleanup.push(() => peer.destroy());
  return { stateDir, socketDir, control, peer, key: privateKey, version: "1.0.0" };
}

async function start(dir: string, testHttps?: typeof listenHttp, testProfiles?: Profile[]) {
  const config = options(dir);
  // Observe the existing store and transport checks without exposing them to the host.
  const sweep = vi.spyOn(requests, "sweep");
  const listen = vi.spyOn(sockets, "listenSocket");
  const app = await startAppService({ ...config, testHttps, testProfiles });
  cleanup.push(app.close);
  const [ctx] = sweep.mock.calls[0];
  const [sessions, , accesses] = listen.mock.calls[0];
  sweep.mockRestore();
  listen.mockRestore();
  const replies = lines(config.peer);
  async function send(input: unknown) {
    config.peer.write(`${JSON.stringify(input)}\n`);
    return JSON.parse((await replies.next()).value!);
  }
  return { ...app, ...config, ctx, sessions, accesses, send };
}

const billing = { name: "Billing", profileId: "a", destinationRevision: "1" };
const warehouse = { name: "Warehouse", profileId: "b", destinationRevision: "1" };
const proposal = {
  target: billing.name,
  sql: "SELECT 1",
  intent: "Check invoices",
  idempotency_key: "same",
};
const propose = "submit_targeted_query";
const read = "get_query_result";
const poll = "poll_results";
const cancel = "cancel_query";

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name, arguments: args });
  expect(reply.isError).toBeFalsy();
  const [{ text }] = reply.content as { text: string }[];
  return JSON.parse(text);
}

async function checkTools(client: Client) {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([label.name, propose, poll, read, cancel]);
  expect(JSON.stringify(tools)).not.toMatch(/Beekeeper|plugin/i);
  expect(tools[1].inputSchema.required).toEqual(["target", "sql"]);
  const admin = ["register", "list", "renew", "revoke", "setIdentity"];
  const untargeted = ["submit_query", "run_query", "get_connection_info", "get_schema"];
  for (const name of [...admin, ...untargeted]) {
    const result = await client.callTool({ name, arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("not found") }]);
  }
  expect((await client.callTool(label)).isError).toBeFalsy();
}

async function connect(app: App, secret: string) {
  const id = app.accesses.authenticate("relay", secret);
  if (!id) throw new Error("Unregistered client.");
  const [remote, local] = InMemoryTransport.createLinkedPair();
  const session = app.sessions.open(local, "relay", id)!;
  await session.connected;
  const client = new Client(info);
  await client.connect(remote);
  return { client, sessionId: session.sessionId };
}

function seed(ctx: StoreContext, name: string) {
  const { request } = submit(ctx, { sessionId: name, sql: `SELECT '${name}'` });
  const lease = claimNext(ctx, name, 30_000)!.leaseId!;
  markExecuting(ctx, request.id, lease);
  resolve(ctx, request.id, lease, { status: "approved", rows: [name], fields: [] });
  stampAuto(ctx, name);
  return request.id;
}

function canaries(db: Database.Database) {
  return {
    requests: db.prepare("SELECT id, sql, result_json FROM requests").all(),
    alerts: db.prepare("SELECT auto_scope FROM alerts").pluck().all(),
  };
}

function settings(db: Database.Database) {
  return ["foreign_keys", "secure_delete", "journal_mode", "busy_timeout"].map((name) =>
    db.pragma(name, { simple: true }),
  );
}

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("standalone service", () => {
  it("reserves the same ticket shape before refusing missing, ambiguous or declined destinations", async () => {
    const app = await start(root(), undefined, [
      billing,
      warehouse,
      { ...warehouse, profileId: "c" },
    ]);
    const { secret, registrationId } = app.accesses.register("relay");
    const { client } = await connect(app, secret);
    const invalid = async (args: object) =>
      expect((await client.callTool({ name: propose, arguments: { ...args } })).isError).toBe(true);
    await invalid(proposal);
    await checkTools(client);
    for (const args of [
      { sql: "SELECT 1" },
      { target: billing.name },
      { ...proposal, target: " " },
      { ...proposal, target: "Billing\0" },
      { ...proposal, target: "a".repeat(201) },
      { ...proposal, sql: " " },
      { ...proposal, sql: "SELECT 1; SELECT 2" },
      { ...proposal, sql: "SELECT '\ud800'" },
      { ...proposal, idempotency_key: "" },
      { ...proposal, profileId: "a" },
    ])
      await invalid(args);
    expect(await call(client, poll)).toEqual({ results: [], pending: 0 });
    for (const target of ["billing", "Billing ", "Warehouse", "Billing"]) {
      const input = { ...proposal, target, idempotency_key: target };
      const ticket = await call(client, propose, input);
      expect(ticket).toEqual({
        requestId: expect.any(String),
        createdAt: expect.any(Number),
        expiresAt: ticket.createdAt + 900_000,
        state: "pending",
      });
      if (target === billing.name)
        expect(decideTarget(app.ctx, ticket.requestId, registrationId, billing, false)).toBe(true);
      const rejected = await call(client, read, { request_id: ticket.requestId });
      expect(rejected).toEqual({
        ...ticket,
        state: "rejected",
        terminal: { status: "rejected", reason: "Database unavailable." },
      });
      expect(await call(client, propose, input)).toEqual(rejected);
    }
    expect(app.ctx.db.prepare("SELECT id FROM requests WHERE connection IS NULL").all()).toEqual(
      [],
    );
    expect(app.ctx.db.prepare("SELECT * FROM connection").all()).toEqual([]);
  });

  it("keeps the original registration and revision through name reuse, parallel claims and restart", async () => {
    const dir = root();
    const profiles = [billing, warehouse];
    const app = await start(dir, undefined, profiles);
    const { ctx } = app;
    const { secret, registrationId } = app.accesses.register("relay");
    const a = await connect(app, secret);
    const b = await connect(app, secret);
    for (const { client } of [a, b]) await client.callTool(label);
    const second = { ...proposal, target: warehouse.name };
    const [first, other] = await Promise.all([
      call(a.client, propose, proposal),
      call(b.client, propose, second),
    ]);
    const id = first.requestId;
    expect(other.requestId).not.toBe(id);
    for (const input of [second, { ...proposal, sql: "SELECT 2" }])
      expect((await a.client.callTool({ name: propose, arguments: input })).isError).toBe(true);
    for (const name of [cancel, read])
      expect((await b.client.callTool({ name, arguments: { request_id: id } })).isError).toBe(true);
    const claim = (profile: Profile) => claimNext(ctx, "native", 30_000, profileScope(profile));
    expect(claimNext(ctx, "native", 30_000)).toBeNull();
    expect(claim(billing)).toBeNull();
    const edited = { ...billing, destinationRevision: "2" };
    profiles[0] = { ...billing, profileId: "replacement" };
    expect(await call(a.client, propose, proposal)).toEqual(first);
    const change = ctx.db.prepare(
      "UPDATE request_targets SET destination_revision = ? WHERE request_id = ?",
    );
    change.run("2", id);
    expect((await a.client.callTool({ name: propose, arguments: proposal })).isError).toBe(true);
    change.run("1", id);
    expect(decideTarget(ctx, id, registrationId, edited, true)).toBe(false);
    expect(decideTarget(ctx, id, "another", billing, true)).toBe(false);
    expect(decideTarget(ctx, id, registrationId, billing, true)).toBe(true);
    expect(decideTarget(ctx, other.requestId, registrationId, warehouse, true)).toBe(true);
    expect(claim(edited)).toBeNull();
    expect(claim(profiles[0])).toBeNull();
    const claims = await Promise.all(
      [warehouse, billing, billing].map((profile) =>
        Promise.resolve().then(() => claim(profile)?.id),
      ),
    );
    expect(claims).toEqual([other.requestId, id, undefined]);
    expect((await call(a.client, cancel, { request_id: id })).state).toBe("cancelled");
    expect(decideTarget(ctx, id, registrationId, billing, true)).toBe(false);
    await app.close();
    const next = await start(dir, undefined, profiles);
    const fresh = await connect(next, secret);
    expect(await call(fresh.client, poll)).toEqual({ results: [], pending: 0 });
    expect(
      next.ctx.db.prepare("SELECT * FROM request_targets WHERE request_id = ?").get(id),
    ).toEqual({
      request_id: id,
      registration_id: registrationId,
      target: "Billing",
      profile_id: "a",
      destination_revision: "1",
    });
  });

  async function labeled() {
    const app = await start(root(), undefined, [billing]);
    const { secret, registrationId } = app.accesses.register("relay");
    const { client } = await connect(app, secret);
    await client.callTool(label);
    return { client, registrationId, ctx: app.ctx };
  }

  it("rolls back the reservation, audit and decision signal together", async () => {
    const { ctx, client, registrationId } = await labeled();
    ctx.db.exec(
      "CREATE TRIGGER broken BEFORE INSERT ON request_targets BEGIN SELECT RAISE(ABORT, 'private'); END",
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await client.callTool({ name: propose, arguments: proposal });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain("private");
    expect(log.mock.calls).toEqual([["[gatekeeper] tool call failed"]]);
    expect(ctx.db.prepare("SELECT * FROM requests").all()).toEqual([]);
    expect(ctx.db.prepare("SELECT * FROM audit").all()).toEqual([]);
    ctx.db.exec("DROP TRIGGER broken");
    const { requestId } = await call(client, propose, proposal);
    const status = call(client, poll, { wait_ms: 25_000 });
    const result = call(client, read, { request_id: requestId, wait_ms: 25_000 });
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(2));
    const decline = () => {
      expect(decideTarget(ctx, requestId, registrationId, billing, false)).toBe(true);
      expect(ctx.waiters.size).toBe(2);
    };
    expect(() =>
      queueTransaction(ctx, () => {
        decline();
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(ctx.waiters.size).toBe(2);
    expect(get(ctx, requestId)?.state).toBe("pending");
    queueTransaction(ctx, decline);
    expect(ctx.waiters.size).toBe(0);
    expect(await status).toEqual({
      pending: 0,
      results: [{ requestId, intent: proposal.intent, state: "rejected" }],
    });
    expect(await result).toMatchObject({ state: "rejected" });
  });

  it("counts permission waits, bounds polling, and stops waits on abort or disconnect", async () => {
    const { ctx, client, registrationId } = await labeled();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await call(client, propose, proposal);
    const input = { target: billing.name, sql: proposal.sql };
    for (let i = 1; i < 32; i++) await call(client, propose, input);
    expect((await client.callTool({ name: propose, arguments: input })).isError).toBe(true);
    expect(await call(client, propose, proposal)).toEqual(first);
    expect((await call(client, poll, { wait_ms: 1 })).pending).toBe(32);
    const waiting = { name: poll, arguments: { wait_ms: 25_000 } };
    expect((await client.callTool({ name: poll, arguments: { wait_ms: 25_001 } })).isError).toBe(
      true,
    );
    const controller = new AbortController();
    const aborted = client.callTool(waiting, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(1));
    controller.abort();
    await expect(aborted).rejects.toThrow();
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(0));
    vi.spyOn(ctx, "now").mockReturnValue(first.expiresAt + 100);
    expect(decideTarget(ctx, first.requestId, registrationId, billing, true)).toBe(false);
    expect(await call(client, propose, proposal)).toMatchObject({ state: "expired" });
    const { requestId } = await call(client, propose, input);
    const lost = Promise.allSettled(Array.from({ length: 32 }, () => client.callTool(waiting)));
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(32));
    expect((await call(client, read, { request_id: requestId, wait_ms: 25_000 })).state).toBe(
      "pending",
    );
    expect(ctx.waiters.size).toBe(32);
    await client.close();
    expect((await lost).every(({ status }) => status === "rejected")).toBe(true);
    expect(ctx.waiters.size).toBe(0);
    expect(get(ctx, requestId)?.state).toBe("pending");
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps open tickets visible when recent decisions fill the poll response", async () => {
    const { client } = await labeled();
    const pending = await call(client, propose, proposal);
    const input = { target: "Unknown", sql: proposal.sql, intent: "\u0001".repeat(2000) };
    const ids = [];
    for (let i = 0; i < 201; i++) ids.push((await call(client, propose, input)).requestId);
    const { results, truncated, pending: count } = await call(client, poll);
    expect(count).toBe(1);
    expect(truncated).toBe(true);
    expect(results.map((row: { requestId: string }) => row.requestId)).toEqual([
      pending.requestId,
      ...ids.slice(1).reverse(),
    ]);
    expect((await call(client, read, { request_id: ids[0] })).state).toBe("rejected");
  });

  it("keeps dense frames compact and withholds rows on both read paths before cleanup", async () => {
    const { ctx, client, registrationId } = await labeled();
    const { requestId } = await call(client, propose, proposal);
    expect(decideTarget(ctx, requestId, registrationId, billing, true)).toBe(true);
    const lease = claimNext(ctx, "native", 30_000, profileScope(billing))!.leaseId!;
    const rows = Array(1000).fill({ values: Array(3000).fill(0) });
    const { decidedAt } = resolve(ctx, requestId, lease, {
      status: "approved",
      rows,
      fields: ["values"],
    });
    const args = { request_id: requestId };
    const reply = await client.callTool({ name: read, arguments: args });
    const size = JSON.stringify(reply.content).length;
    expect(size).toBeGreaterThan(6_000_000);
    expect(size).toBeLessThan(7_000_000);
    vi.spyOn(ctx, "now").mockReturnValue(decidedAt! + 600_000);
    const purged = { status: "approved", rows: [], fields: [], rowCount: 1000, purged: true };
    expect((await call(client, read, args)).terminal).toEqual(purged);
    expect((await call(client, propose, proposal)).terminal).toEqual(purged);
    expect(
      ctx.db.prepare("SELECT length(result_json) FROM requests").pluck().get(),
    ).toBeGreaterThan(6_000_000);
  });

  it("accepts only strict commands and isolates registrations with identical client names", async () => {
    const app = await start(root());
    const { send } = app;
    for (const invalid of [
      { command: "register", channel: "stdio" },
      { command: "list", extra: true },
      { command: "revoke", registrationId: "unknown" },
      { command: "openPairing" },
    ])
      expect(await send(invalid)).toBeNull();
    const register = { command: "register", channel: "relay" };
    const a = await send(register);
    const b = await send(register);
    const { registrationId } = a;
    expect(b.registrationId).not.toBe(registrationId);
    const first = await connect(app, a.secret);
    const other = await connect(app, b.secret);
    const list = { command: "list" };
    const accesses = [a, b].map(({ registrationId }) => ({ registrationId, channel: "relay" }));
    expect(await send(list)).toEqual({ accesses });
    const digest = app.ctx.db.prepare("SELECT digest FROM registrations WHERE id = ?").pluck();
    expect(digest.get(registrationId)).toEqual(createHash("sha256").update(a.secret).digest());
    const upper = registrationId.toUpperCase();
    const renewed = await send({ command: "renew", registrationId: upper });
    expect(renewed).toEqual({ secret: expect.any(String) });
    expect(digest.get(registrationId)).toEqual(
      createHash("sha256").update(renewed.secret).digest(),
    );
    expect(await send(list)).toEqual({ accesses });
    expect(app.sessions.registrationFor(first.sessionId)).toBeUndefined();
    const fresh = await connect(app, renewed.secret);
    expect(app.sessions.registrationFor(fresh.sessionId)).toBe(registrationId);
    expect(await send({ command: "revoke", registrationId: upper })).toEqual({});
    expect(app.sessions.registrationFor(fresh.sessionId)).toBeUndefined();
    expect(app.accesses.authenticate("relay", renewed.secret)).toBeUndefined();
    expect(await send({ command: "revoke", registrationId })).toEqual({});
    expect(await send({ command: "renew", registrationId })).toBeNull();
    expect(await send(list)).toEqual({ accesses: [accesses[1]] });
    expect((await send(register)).registrationId).not.toBe(registrationId);
    expect((await other.client.callTool(label)).isError).toBeFalsy();
  });

  it.runIf(hasOpenSSL)(
    "validates identity, retries a failed bind and keeps admin off HTTPS",
    async () => {
      const dir = root();
      const { key, cert, ca } = await issueIdentity(dir);
      const input = { command: "setIdentity", key, cert: cert.toString() };
      const disabled = await start(dir);
      expect(await disabled.send(input)).toBeNull();
      await disabled.close();
      const bind = vi.fn(listenHttp).mockRejectedValueOnce(new Error());
      const { send, ctx, sessions, peer } = await start(dir, bind);
      const wrong = await issueIdentity(dir, "127.0.0.2");
      expect(await send({ ...input, key: wrong.key, cert: wrong.cert.toString() })).toBeNull();
      expect(await send({ ...input, key: wrong.key })).toBeNull();
      expect(bind).not.toHaveBeenCalled();
      expect(await send(input)).toBeNull();
      const { url } = await send(input);
      expect(await send(input)).toEqual({ url });
      expect(await send({ ...input, key: wrong.key })).toBeNull();
      const replacement = await issueIdentity(dir);
      expect(
        await send({ ...input, key: replacement.key, cert: replacement.cert.toString() }),
      ).toBeNull();
      expect(bind).toHaveBeenCalledTimes(2);
      const { secret, registrationId } = await send({ command: "register", channel: "https" });
      const fetch = trustLocal(ca);
      const client = new Client(info);
      cleanup.push(() => client.close());
      const headers = { authorization: `Bearer ${secret}` };
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers },
        fetch,
      });
      await client.connect(transport);
      await checkTools(client);
      const [{ sessionId }] = listSessions(ctx, null);
      const renewed = await send({ command: "renew", registrationId });
      expect((await fetch(url, { headers })).status).toBe(401);
      headers.authorization = `Bearer ${renewed.secret}`;
      expect((await client.callTool(label)).isError).toBeFalsy();
      expect(sessions.registrationFor(sessionId)).toBe(registrationId);
      await send({ command: "revoke", registrationId });
      expect((await fetch(url, { headers })).status).toBe(401);
      expect(getSession(ctx, sessionId)?.leftAt).toEqual(expect.any(Number));
      const pending = createConnection(Number(new URL(url).port), BROKER_HOST);
      cleanup.push(() => pending.destroy());
      await once(pending, "connect");
      // Shutdown can reset the connection before the TLS handshake starts.
      const closed = once(pending, "close").catch((error) =>
        expect(error).toMatchObject({ code: "ECONNRESET" }),
      );
      pending.resume();
      peer.end();
      await closed;
      await vi.waitFor(() => expect(ctx.db.open).toBe(false));
      await expect(fetch(url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    },
  );

  it("keeps the registration across restart without pairing or carrying over a session", async () => {
    const dir = root();
    const app = await start(dir);
    const access = await app.send({ command: "register", channel: "relay" });
    const { client, sessionId } = await connect(app, access.secret);
    expect(client.getServerVersion()).toEqual({ name: "gatekeeper-app", version: app.version });
    expect(client.getInstructions()).not.toContain("Beekeeper");
    await checkTools(client);
    expect(getSession(app.ctx, sessionId)).toMatchObject({
      harness: info.name,
      project: null,
      sessionLabel: label.arguments.label,
      leftAt: null,
    });
    expect(pairedAt(app.ctx)).toBeNull();
    await client.close();
    expect(app.sessions.registrationFor(sessionId)).toBeUndefined();
    expect(getSession(app.ctx, sessionId)?.leftAt).toEqual(expect.any(Number));
    await app.close();

    const next = await start(dir);
    expect(getSession(next.ctx, sessionId)).toBeNull();
    const fresh = await connect(next, access.secret);
    expect(fresh.sessionId).not.toBe(sessionId);
    expect(next.sessions.registrationFor(fresh.sessionId)).toBe(access.registrationId);
    expect(getSession(next.ctx, fresh.sessionId)?.sessionLabel).toBeNull();
    expect(pairedAt(next.ctx)).toBeNull();
  });

  it("registers presence once and checks the session binding on each call", async () => {
    const app = await start(root());
    const access = app.accesses.register("relay");
    const { client, sessionId } = await connect(app, access.secret);
    const before = getSession(app.ctx, sessionId)!;
    vi.spyOn(app.ctx, "now").mockReturnValue(before.lastSeen + 1);
    await client.notification({ method: "notifications/initialized" });
    await client.ping();
    expect(getSession(app.ctx, sessionId)).toEqual(before);
    const binding = vi.spyOn(app.sessions, "registrationFor").mockReturnValue("another");
    expect((await client.callTool(label)).isError).toBe(true);
    expect(getSession(app.ctx, sessionId)).toEqual(before);
    binding.mockRestore();
    expect((await client.callTool(label)).isError).toBeFalsy();
    const renewed = app.accesses.renew(access.registrationId)!;
    expect(app.sessions.registrationFor(sessionId)).toBeUndefined();
    expect(app.accesses.authenticate("relay", access.secret)).toBeUndefined();
    const fresh = await connect(app, renewed);
    expect(getSession(app.ctx, fresh.sessionId)?.sessionLabel).toBeNull();
    app.accesses.revoke(access.registrationId);
    expect(app.sessions.registrationFor(fresh.sessionId)).toBeUndefined();
    await expect(fresh.client.callTool(label)).rejects.toThrow();
    expect(getSession(app.ctx, fresh.sessionId)?.leftAt).toEqual(expect.any(Number));
  });

  it("isolates both queues, results, alert stamps and credentials across relaunch", async () => {
    const dir = root();
    const path = join(root(), "requests.db");
    const token = randomBytes(32).toString("base64url");
    const reservation = createServer().listen(0, BROKER_HOST);
    await once(reservation, "listening");
    const { port } = reservation.address() as AddressInfo;
    await new Promise<void>((done) => reservation.close(() => done()));
    vi.stubEnv("GATEKEEPER_BROKER_PORT", String(port));
    vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
    vi.stubEnv("GATEKEEPER_DB", path);
    vi.stubEnv("GATEKEEPER_TOKEN", token);
    vi.stubEnv("GATEKEEPER_NOTIFY", "off");
    const plugin = createContext({ path });
    migrate(plugin.db);
    seed(plugin, "plugin");
    const expected = canaries(plugin.db);
    const shared = settings(plugin.db);
    plugin.db.close();

    const first = await start(dir);
    expect(settings(first.ctx.db)).toEqual(shared);
    const access = first.accesses.register("relay");
    const id = seed(first.ctx, "app");
    const own = canaries(first.ctx.db);
    expect(own.alerts).toEqual(["app"]);
    expect(expected.alerts).toEqual(["plugin"]);
    for (const launch of [1, 2]) {
      const runtime = await startRuntime();
      const reader = new Database(path, { readonly: true });
      try {
        const app = launch === 1 ? first : await start(dir);
        const sessions = (proof: string) =>
          fetch(`http://${BROKER_HOST}:${port}/sessions`, {
            headers: {
              authorization: `Bearer ${proof}`,
              "X-Gatekeeper-Host": "test-host",
              connection: "close",
            },
          });
        expect((await sessions(access.secret)).status).toBe(401);
        const response = await sessions(token);
        expect(
          JSON.parse(decodeURIComponent(response.headers.get("X-Gatekeeper-Server")!)),
        ).toEqual(SERVER_IDENTITY);
        expect(await response.json()).toEqual({ sessions: [] });
        expect(app.accesses.authenticate("relay", token)).toBeUndefined();
        expect(app.accesses.authenticate("relay", access.secret)).toBe(access.registrationId);
        expect(pairedAt(app.ctx)).toBeNull();
        expect(get(app.ctx, id)?.result).toMatchObject({ rows: ["app"] });
        expect(canaries(app.ctx.db)).toEqual(own);
        expect(canaries(reader)).toEqual(expected);
        expect(
          reader.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'registrations'").get(),
        ).toBeUndefined();
        await app.close();
      } finally {
        reader.close();
        runtime.close();
      }
    }
    await expect(fetch(`http://${BROKER_HOST}:${port}/sessions`)).rejects.toThrow();
  });

  it("checks proof on a real relay stream and drains the connection before closing twice", async () => {
    const app = await start(root());
    const open = vi.spyOn(app.sessions, "open");
    expect(fs.statSync(app.socketPath).mode & 0o777).toBe(0o600);
    async function relay(secret: string, expected: string) {
      const socket = createConnection(app.socketPath);
      cleanup.push(() => socket.destroy());
      const lines = createInterface({ input: socket });
      const hello = `Gatekeeper/1 1.0.0 ${randomBytes(32).toString("base64")}`;
      socket.write(`${hello}\n`);
      expect((await once(lines, "line"))[0]).toBe(serviceProof(hello, privateKey));
      socket.write(`${secret}\n`);
      expect((await once(lines, "line"))[0]).toBe(expected);
      lines.close();
      socket.resume();
      return socket;
    }
    await relay(randomBytes(32).toString("base64url"), "Denied");
    expect(open).not.toHaveBeenCalled();
    const access = await app.send({ command: "register", channel: "relay" });
    const old = await relay(access.secret, "Gatekeeper/1");
    const disconnected = once(old, "close");
    const { registrationId } = access;
    const { secret } = await app.send({ command: "renew", registrationId });
    await disconnected;
    await relay(access.secret, "Denied");
    const renewed = await relay(secret, "Gatekeeper/1");
    const revoked = once(renewed, "close");
    await app.send({ command: "revoke", registrationId });
    await revoked;
    await relay(secret, "Denied");
    const next = await app.send({ command: "register", channel: "relay" });
    const socket = await relay(next.secret, "Gatekeeper/1");
    const client = new Client(info);
    await client.connect(new StdioServerTransport(socket, socket));
    cleanup.push(() => client.close());
    await checkTools(client);
    const closed = once(socket, "close");
    const wake = vi.fn(() => app.ctx.waiters.delete(wake));
    app.ctx.waiters.add(wake);
    await Promise.all([app.close(), app.close(), closed]);
    expect(wake).toHaveBeenCalledOnce();
    expect(app.ctx.db.open).toBe(false);
    await expect(once(createConnection(app.socketPath), "connect")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects unsafe paths, an invalid key and a closed channel", async () => {
    const dir = root();
    await expect(startAppService(options("."))).rejects.toThrow();
    fs.chmodSync(dir, 0o755);
    await expect(startAppService(options(dir))).rejects.toThrow();
    fs.chmodSync(dir, 0o700);
    fs.symlinkSync(dir, join(dir, "alias"));
    await expect(startAppService(options(dir, join(dir, "alias")))).rejects.toThrow();
    await expect(startAppService({ ...options(dir), key: publicKey })).rejects.toThrow();
    const closed = options(dir);
    closed.control.destroy();
    await expect(startAppService(closed)).rejects.toThrow();
    fs.symlinkSync(join(dir, "unrelated"), join(dir, "app.sqlite"));
    await expect(startAppService(options(dir))).rejects.toThrow("Private database");
    expect(fs.existsSync(join(dir, "unrelated"))).toBe(false);
  });

  it("releases the store and socket if the channel dies during startup", async () => {
    const dir = root();
    const config = options(dir);
    const ready = startAppService(config);
    config.control.destroy();
    await expect(ready).rejects.toThrow("Channel closed");
    expect(fs.existsSync(join(dir, "relay.sock"))).toBe(false);
    await start(dir);
  });

  it("closes a failed SQLite handle and waits for control teardown before rejecting", async () => {
    const dir = root();
    const control = new Duplex({
      read() {},
      destroy(_error, done) {
        setImmediate(() => done(new Error("Channel lost")));
      },
    });
    const failed = vi.spyOn(Database.prototype, "pragma").mockImplementationOnce(() => {
      throw new Error("SQLite unavailable");
    });
    await expect(startAppService({ ...options(dir), control })).rejects.toThrow(
      "SQLite unavailable",
    );
    expect(control.closed).toBe(true);
    expect(failed.mock.contexts[0]).toMatchObject({ open: false });
    await start(dir);
  });

  it("rejects a second owner and stops on control EOF", async () => {
    const dir = root();
    const app = await start(dir);
    const other = root();
    await expect(startAppService({ ...options(other), control: app.control })).rejects.toThrow();
    await expect(startAppService(options(dir, other))).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    });
    await expect(startAppService(options(other, dir))).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    await start(other);
    const access = app.accesses.register("relay");
    await connect(app, access.secret);
    app.peer.end();
    await vi.waitFor(() => expect(app.ctx.db.open).toBe(false));
    expect(fs.existsSync(app.socketPath)).toBe(false);
  });

  it("sweeps at startup, every five seconds and on resume with one shared heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const hooks = process.listeners("SIGCONT");
    const dir = root();
    const app = await start(dir);
    const access = app.accesses.register("relay");
    const a = await connect(app, access.secret);
    const b = await connect(app, access.secret);
    expect(vi.getTimerCount()).toBe(1);
    const pending = () => {
      const { request } = submit(app.ctx, { sessionId: "test", sql: "SELECT 1" });
      app.ctx.db.prepare("UPDATE requests SET expires_at = 0 WHERE id = ?").run(request.id);
      return request.id;
    };
    const first = pending();
    vi.advanceTimersByTime(4999);
    expect(get(app.ctx, first)?.state).toBe("pending");
    vi.advanceTimersByTime(1);
    expect(get(app.ctx, first)?.state).toBe("expired");
    const second = pending();
    vi.setSystemTime(Date.now() + app.ctx.retention + 1);
    for (const hook of process.listeners("SIGCONT")) if (!hooks.includes(hook)) hook("SIGCONT");
    expect(get(app.ctx, second)?.state).toBe("expired");
    for (const { sessionId } of [a, b])
      expect(getSession(app.ctx, sessionId)?.lastSeen).toBe(Date.now());
    const third = pending();
    await app.close();
    expect(process.listeners("SIGCONT")).toEqual(hooks);
    expect(vi.getTimerCount()).toBe(0);
    const next = await start(dir);
    expect(get(next.ctx, third)?.state).toBe("expired");
  });
});
