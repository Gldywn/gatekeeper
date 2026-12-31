import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer as httpServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, duplexPair } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as grammar from "../../sql/src/pg/parse.js";
import { WAIT_STEP_MS } from "./config.js";
import { concerns, policy } from "./decision.js";
import { jevId } from "./jev.js";
import { forget, requestMetadata } from "./metadata.js";
import { ModelReviews } from "./models.js";
import * as postgres from "./postgres-input.js";
import * as preparation from "./preparation.js";
import { lines } from "./private.js";
import { currentMode, decide, type Profile, submitTargeted } from "./queue.js";
import { startAppService } from "./service.js";
import * as sockets from "./socket.js";
import { serviceProof } from "./socket.js";
import { exportReader } from "./store/audit.js";
import { createContext, queueTransaction, type StoreContext } from "./store/db.js";
import * as requests from "./store/requests.js";
import { claimNext, get, markExecuting, resolve, submit } from "./store/requests.js";
import { getSession } from "./store/sessions.js";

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

const installationId = randomUUID();
const askKey = randomBytes(32);
const notice = '{"changed":true}';
function options(stateDir: string, socketDir = stateDir) {
  const [control, peer] = duplexPair();
  cleanup.push(() => peer.destroy());
  const launch = { installationId, launchNonce: randomUUID(), childGeneration: randomUUID() };
  return { launch, stateDir, socketDir, control, peer, key: privateKey, askKey, version: "1.0.0" };
}

async function start(dir: string, profiles: Profile[] | null = [], installation = installationId) {
  const config = options(dir);
  config.launch.installationId = installation;
  // Observe the existing store and transport checks without exposing them to the host.
  const sweep = vi.spyOn(requests, "sweep");
  const listen = vi.spyOn(sockets, "listenSocket");
  const app = await startAppService(config);
  cleanup.push(app.close);
  const [ctx] = sweep.mock.calls[0];
  const [sessions, , accesses] = listen.mock.calls[0];
  sweep.mockRestore();
  listen.mockRestore();
  const replies = lines(config.peer);
  let lease: string | undefined;
  const told = { count: 0 };
  async function send(input: unknown, owner = config.launch, ownerLease = lease) {
    config.peer.write(`${JSON.stringify({ input, owner, ownerLease })}\n`);
    let line = (await replies.next()).value!;
    for (; line === notice; line = (await replies.next()).value!) told.count++;
    const reply = JSON.parse(line);
    if (reply?.ownerLease) lease = reply.ownerLease;
    return reply;
  }
  if (profiles)
    expect(await send({ command: "attach", profiles })).toMatchObject({
      owner: config.launch,
    });
  async function grants() {
    return (await send({ command: "grants" })).grants as {
      generation: string;
      registrationId: string;
      profileId: string;
      allowed: number;
    }[];
  }
  async function answer(decision: string, generation?: string) {
    return send({
      command: "decide",
      generation: generation ?? (await grants())[0].generation,
      decision,
    });
  }
  const claim = ({ profileId, destinationRevision }: Profile) =>
    send({ command: "claim", profileId, destinationRevision });
  return { ...app, ...config, ctx, sessions, accesses, send, grants, answer, claim, told };
}

const billing = { name: "Billing", readOnly: false, profileId: "a", destinationRevision: "1" };
const scopeOf = ({ profileId, destinationRevision }: Profile) => ({
  profileId,
  destinationRevision,
});
const warehouse = { name: "Warehouse", readOnly: false, profileId: "b", destinationRevision: "1" };
const proposal = {
  target: billing.name,
  sql: "SELECT 1",
  intent: "Check invoices",
  idempotency_key: "same",
};
const propose = "submit_query";
const read = "get_query_result";
const poll = "poll_results";
const cancel = "cancel_query";

// Settled by a signal, well before a wait would look again by itself.
async function soon<T>(answer: Promise<T>) {
  const at = performance.now();
  const reply = await answer;
  expect(performance.now() - at).toBeLessThan(WAIT_STEP_MS / 2);
  return reply;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name, arguments: args });
  expect(reply.isError).toBeFalsy();
  const [{ text }] = reply.content as { text: string }[];
  return JSON.parse(text);
}

const appSkill = fs.readFileSync(new URL("./AGENT.md", import.meta.url), "utf8");
// Both routes name their tools alike. Only the app's submit_query requires a target.
const route = (tools: { name: string; inputSchema: { required?: string[] } }[]) => {
  const submit = tools.find((tool) => tool.name === "submit_query");
  if (!submit) return null;
  if (submit.inputSchema.required?.includes("target")) return appSkill;
  return fs.readFileSync(new URL("../../../skills/gatekeeper/SKILL.md", import.meta.url), "utf8");
};
it("keeps the staged app instructions separate from the plugin route", () => {
  const submit = (required: string[]) => [{ name: "submit_query", inputSchema: { required } }];
  expect(route(submit(["sql"]))).toContain("Beekeeper");
  expect(route(submit(["target", "sql"]))).toBe(appSkill);
  expect(route([])).toBeNull();
  expect(appSkill).toContain("Billing (Prod, read-only)");
  expect(appSkill).toContain("Ask which connection to use before trying a suggested label.");
  expect(appSkill).toContain("Never switch tools, servers or targets");
  expect(appSkill).toContain("never resubmit");
  expect(appSkill).not.toMatch(/Beekeeper|plugin|pairing|run_query|_targeted_/);
});
async function checkTools(client: Client) {
  const { tools } = await client.listTools();
  expect(route(tools)).toBe(appSkill);
  expect(tools.map((tool) => tool.name)).toEqual([
    label.name,
    propose,
    poll,
    read,
    cancel,
    "propose_feedback",
    "propose_permissions",
    "get_connection_info",
    "get_schema",
  ]);
  for (const tool of tools.slice(-2)) {
    expect(tool.inputSchema.required).toEqual(
      tool.name === "get_schema" ? ["target", "database_ref"] : ["target"],
    );
    expect((await client.callTool({ name: tool.name, arguments: {} })).isError).toBe(true);
  }
  expect(JSON.stringify(tools)).not.toMatch(/Beekeeper|plugin/i);
  expect(tools[1].inputSchema.required).toEqual(["target", "database_ref", "sql"]);
  // The plugin route's skill sends no target. Validation refuses it before the queue.
  const legacy = await client.callTool({ name: propose, arguments: { sql: "SELECT 1" } });
  expect(legacy.isError).toBe(true);
  expect(legacy.content).toEqual([{ type: "text", text: expect.stringContaining("at target") }]);
  for (const name of ["claim", "decide", "review", "run_query"]) {
    const result = await client.callTool({ name, arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("not found") }]);
  }
  expect((await client.callTool(label)).isError).toBeFalsy();
}

async function connectRaw(app: App, secret: string) {
  const id = app.accesses.authenticate(secret);
  if (!id) throw new Error("Unregistered client.");
  const [remote, local] = InMemoryTransport.createLinkedPair();
  const session = app.sessions.open(local, id)!;
  await session.connected;
  const client = new Client(info);
  await client.connect(remote);
  return { client, sessionId: session.sessionId };
}

function seed(ctx: StoreContext, name: string) {
  const { request } = submit(ctx, { sessionId: name, sql: `SELECT '${name}'` });
  const destination = { profileId: name, destinationRevision: "1" };
  ctx.db
    .prepare(
      "UPDATE requests SET profile_id = ?, destination_revision = ?, released = 1 WHERE id = ?",
    )
    .run(name, "1", request.id);
  const lease = claimNext(ctx, name, 30_000, destination)!.leaseId!;
  markExecuting(ctx, request.id, lease);
  resolve(ctx, request.id, lease, { status: "approved", rows: [name], fields: [] });
  ctx.db.exec("INSERT OR REPLACE INTO alerts (id, last_alert_at) VALUES (1, 1234)");
  return request.id;
}

function canaries(db: Database.Database) {
  return {
    requests: db.prepare("SELECT id, sql, result_json FROM requests").all(),
    alerts: db.prepare("SELECT last_alert_at FROM alerts").pluck().all(),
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
  vi.unstubAllGlobals();
});

describe.skipIf(process.platform === "win32")("standalone service", () => {
  it("keeps a real first access prompt after the wait but not past its deadline", async () => {
    const app = await start(root(), [billing, warehouse]);
    const { client } = await connectRaw(app, app.accesses.register().secret);
    const { ctx } = app;
    const began = ctx.now();
    const clock = vi.spyOn(ctx, "now").mockReturnValue(began);
    const info = (target: string) =>
      client.callTool({ name: "get_connection_info", arguments: { target } });
    const first = [info(billing.name), info(warehouse.name)];
    await vi.waitFor(async () => expect(await app.grants()).toHaveLength(2));
    const [one, two] = await app.grants();
    clock.mockReturnValue(began + 25_001);
    for (const wake of ctx.waiters) wake();
    const retry = {
      isError: true,
      content: [
        {
          type: "text",
          text: "Still waiting for access or the connection. Call get_connection_info again.",
        },
      ],
    };
    for (const reply of await Promise.all(first)) expect(reply).toMatchObject(retry);
    expect(await app.send({ command: "maintain", leases: [] })).not.toBeNull();
    expect(await app.send({ command: "renewPreparation", ...scopeOf(billing) })).toEqual({});
    expect(await app.answer("allow", one.generation)).toEqual({});
    expect(await app.send({ command: "collect" })).toEqual({});
    const slow = info(one.profileId === billing.profileId ? billing.name : warehouse.name);
    await vi.waitFor(async () =>
      expect((await app.send({ command: "collect" })).batch).toBeDefined(),
    );
    clock.mockReturnValue(began + 50_002);
    for (const wake of ctx.waiters) wake();
    expect(await slow).toMatchObject({
      isError: true,
      content: [...retry.content, { text: expect.stringContaining("database or access changed") }],
    });
    clock.mockReturnValue(began + ctx.ttl);
    await app.send({ command: "attach", profiles: [billing, warehouse] });
    expect(await app.answer("allow", two.generation)).toBeNull();
  });
  it("publishes the external tool contract before any preparation", async () => {
    const app = await start(root(), [billing]);
    const { client } = await connectRaw(app, app.accesses.register().secret);
    await checkTools(client);
    expect(await app.grants()).toEqual([]);
  });
  it("binds two agents to the verified database through a round trip", async () => {
    const source = {
      ...billing,
      schemaAccess: true,
      activation: randomUUID(),
      revisions: ["1", "2"],
    };
    const other = {
      ...source,
      schemaAccess: false,
      destinationRevision: "2",
      activation: randomUUID(),
    };
    const app = await start(root(), [source, warehouse]);
    const clients = await Promise.all(
      [0, 1].map(async () => {
        const { client } = await connectRaw(app, app.accesses.register().secret);
        await client.callTool(label);
        return client;
      }),
    );
    const [a, b] = clients;
    const target = billing.name;
    const sql = "SELECT total FROM invoices";
    const query = (database_ref: string) => ({ ...proposal, sql, database_ref });
    const prepare = async (
      client: Client,
      databaseName: string,
      prompt = true,
      target = billing.name,
    ) => {
      const answer = call(client, "get_connection_info", { target });
      if (prompt)
        await vi.waitFor(async () => {
          const grant = (await app.grants()).find((g) => !g.allowed);
          expect(grant).toBeDefined();
          expect(await app.answer("allow", grant!.generation)).toEqual({});
        });
      await vi.waitFor(async () => {
        const { structure, ...batch } = await app.send({ command: "collect" });
        expect(structure).toBe(false);
        expect(
          await app.send({
            ...batch,
            command: "collected",
            result: { databaseName, schema: "public", capturedAt: app.ctx.now() },
          }),
        ).toEqual({});
      });
      const info = await answer;
      expect(info.databaseName).toBe(databaseName);
      expect(info.databaseRef).toEqual(expect.any(String));
      return info.databaseRef as string;
    };
    const refuse = async (client: Client, args: object, name = propose) => {
      const reply = await client.callTool({ name, arguments: { ...args } });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).not.toContain("analytics");
    };
    const filters = { target, tables: ["invoices"] };
    const settings = {
      target,
      reason: "Review these reads",
      changes: [{ schema: "public", table: "invoices", property: "always_ask", value: true }],
    };
    const blocked = async (client: Client, ref?: string) => {
      const args = ref ? { database_ref: ref } : {};
      const counts = () =>
        app.ctx.db
          .prepare(`SELECT (SELECT count(*) FROM requests) AS requests,(SELECT count(*) FROM grants) AS grants,
        (SELECT count(*) FROM permission_proposals) AS proposals,(SELECT count(*) FROM metadata) AS metadata`)
          .get();
      const before = counts();
      await refuse(client, { ...proposal, sql, ...args });
      await refuse(client, { ...filters, ...args }, "get_schema");
      await refuse(client, { ...settings, ...args, reason: "Not approved" }, "propose_permissions");
      expect(counts()).toEqual(before);
    };
    await blocked(a);
    expect(await app.grants()).toHaveLength(0);
    const first = await prepare(a, "billing");
    const second = await prepare(b, "billing");
    await blocked(b, first);
    await blocked(a);
    const schema = call(a, "get_schema", { ...filters, database_ref: first });
    await vi.waitFor(async () => {
      const { structure, ...batch } = await app.send({ command: "collect" });
      expect(structure).toBe(true);
      expect(
        await app.send({
          ...batch,
          command: "collected",
          result: {
            databaseName: "billing",
            schema: "public",
            capturedAt: app.ctx.now(),
            tables: [{ name: "invoices", schema: "public", columns: [] }],
          },
        }),
      ).toEqual({});
    });
    expect(await schema).toMatchObject({ matched: 1, tables: [{ name: "invoices" }] });
    expect(await call(a, "propose_permissions", { ...settings, database_ref: first })).toEqual({
      ok: true,
    });
    const pending = () => app.send({ command: "permissions", input: { kind: "pending" } });
    expect(await pending()).toMatchObject([{ ...scopeOf(billing), reason: settings.reason }]);
    const third = await prepare(a, "warehouse", true, warehouse.name);
    const unrelated = {
      ...proposal,
      target: warehouse.name,
      database_ref: third,
      idempotency_key: "unrelated",
    };
    const otherTicket = await call(a, propose, unrelated);
    const { requestId } = await call(a, propose, query(first));
    await call(b, propose, query(second));
    const change = (from: typeof source, to: typeof source) =>
      app.send({ command: "switchDatabase", expected: from.activation, profile: to });
    expect(await change(other, source)).toBeNull();
    expect((await call(a, read, { request_id: requestId })).state).toBe("pending");
    const act = (action: object) => app.send({ command: "review", action });
    const approval = async () => {
      const { requestId, leaseId, generation, registrationId } = await app.claim(billing);
      return {
        kind: "approve",
        source: "human",
        sql,
        ...scopeOf(billing),
        requestId,
        leaseId,
        generation,
        registrationId,
      };
    };
    const reserve = async () => (await act(await approval())).bound;
    const running = await reserve();
    const dispatch = (bound: object) => act({ ...bound, kind: "dispatch" });
    expect(await dispatch(running)).toMatchObject({ attemptId: running.attemptId });
    expect(await change(source, other)).toEqual({ busy: true });
    expect(get(app.ctx, running.requestId)?.state).toBe("executing");
    expect(
      await act({
        ...running,
        kind: "resolve",
        outcome: {
          status: "approved",
          rows: [["private total"]],
          fields: [{ name: "total", typeOid: 25 }],
          rowCount: 1,
          truncated: false,
        },
      }),
    ).toEqual({});
    const reserved = await reserve();
    const waiting = await call(a, propose, { ...query(first), idempotency_key: "waiting" });
    expect(await change(source, other)).toEqual({});
    expect(await dispatch(reserved)).toBeNull();
    expect(await call(a, propose, unrelated)).toMatchObject({
      requestId: otherTicket.requestId,
      state: "pending",
    });
    const notified = async (client: Client, name = poll, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      const [data, notice] = response.content as { text: string }[];
      expect(notice.text).toContain("get_connection_info");
      expect(JSON.stringify(response.content)).not.toContain("analytics");
      return JSON.parse(data.text);
    };
    for (const client of clients) {
      expect((await notified(client)).results).toContainEqual(
        expect.objectContaining({ state: "rejected" }),
      );
      await notified(client);
    }
    const result = () => notified(a, read, { request_id: waiting.requestId });
    const former = await notified(a, read, { request_id: running.requestId });
    expect(former).toMatchObject({ state: "settled" });
    expect(JSON.stringify(former)).not.toContain("private total");
    expect((await notified(b, read, { request_id: reserved.requestId })).terminal.reason).toContain(
      "database changed",
    );
    expect((await result()).terminal.reason).toContain("database changed");
    await blocked(a, first);
    expect(await pending()).toEqual([]);
    expect(await app.grants()).toMatchObject([{ profileId: warehouse.profileId }]);
    const current = await prepare(a, "analytics");
    await notified(a);
    await refuse(a, query(current));
    await call(a, propose, { ...query(current), idempotency_key: "analytics-query" });
    expect((await a.callTool({ name: poll, arguments: {} })).content).toHaveLength(1);
    expect(await change(other, { ...source, activation: randomUUID() })).toEqual({});
    await refuse(a, query(first));
    await refuse(b, query(second));
    expect((await result()).terminal.reason).toContain("database changed");
    const back = await prepare(a, "billing", false);
    expect(back).not.toBe(first);
    await blocked(a, first);
    expect(await pending()).toMatchObject([{ ...scopeOf(billing), reason: settings.reason }]);
    expect((await a.callTool({ name: propose, arguments: query(back) })).content).toMatchObject([
      { text: expect.stringContaining("idempotency_key") },
      expect.anything(),
    ]);
    expect((await notified(a, read, { request_id: running.requestId })).state).toBe("settled");
    const again = (ref: string) => ({ ...query(ref), idempotency_key: "fresh" });
    const before = await call(a, propose, again(back));
    expect(await call(a, propose, again(back))).toMatchObject({ requestId: before.requestId });
    const unsent = await reserve();
    await call(a, propose, { ...query(back), idempotency_key: "stale-confirmation" });
    const confirming = await approval();
    expect(await app.send({ command: "opening", ...scopeOf(billing), end: "cancelled" })).toEqual(
      {},
    );
    expect(await app.send({ command: "renewPreparation", ...scopeOf(billing) })).toEqual({});
    expect(await dispatch(unsent)).toBeNull();
    expect(await act(confirming)).toBeNull();
    for (const request of [unsent, confirming])
      expect(get(app.ctx, request.requestId)?.state).toBe("cancelled");
    await blocked(a, back);
    const renewed = await prepare(a, "billing", false);
    expect(renewed).not.toBe(back);
    await refuse(a, again(renewed));
    expect(
      await call(a, propose, { ...query(renewed), idempotency_key: "new-route" }),
    ).toMatchObject({ state: "pending" });
    const active = (await app.grants()).find(
      (g) =>
        g.allowed &&
        app.ctx.db
          .prepare("SELECT 1 FROM session_targets WHERE generation=? AND reference=?")
          .get(g.generation, renewed),
    )!;
    expect(await app.answer("withdraw", active.generation)).toEqual({});
    await blocked(a, renewed);
    expect((await app.grants()).every((g) => g.allowed)).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("queue and delivery after preparation", () => {
  // Exercise the underlying queue, including older unreleased tickets. The wire
  // contract and authorization are exercised without this stub in the suite above.
  beforeEach(() => {
    vi.spyOn(preparation, "verifyReference").mockImplementation(() => {});
  });
  async function connect(app: App, secret: string) {
    const session = await connectRaw(app, secret);
    const callTool = session.client.callTool.bind(session.client);
    session.client.callTool = (tool, ...options) => {
      if (
        tool.arguments?.target &&
        [propose, "get_schema", "propose_permissions"].includes(tool.name)
      )
        tool = { ...tool, arguments: { database_ref: randomUUID(), ...tool.arguments } };
      return callTool(tool, ...options);
    };
    return session;
  }
  it("only accepts complete feedback drafts and never echoes rejected data", async () => {
    const app = await start(root());
    const { client } = await connect(app, app.accesses.register().secret);
    const name = "propose_feedback";
    const tool = (await client.listTools()).tools.find((t) => t.name === name);
    expect(tool?.inputSchema).toMatchObject({
      required: ["kind", "title", "description"],
      additionalProperties: false,
      properties: {
        kind: { enum: ["Bug report", "Feature idea", "Feedback"] },
        title: { maxLength: 200 },
        description: { maxLength: 8000 },
      },
    });
    const valid = { kind: "Feedback", title: "Shortcuts", description: "Make the keys visible." };
    for (const args of [
      {},
      { ...valid, kind: "private" },
      { ...valid, extra: "private" },
      { ...valid, title: 42 },
      { ...valid, title: " " },
      { ...valid, title: " Shortcuts" },
      { ...valid, title: "Shortcuts " },
      { ...valid, title: "Two  spaces" },
      { ...valid, title: `Crash on start${" ".repeat(170)}More text` },
      { ...valid, description: "\tIndented" },
      { ...valid, description: "Trailing line\n" },
      { ...valid, description: `Looks fine.${"\n".repeat(400)}More text` },
      { ...valid, description: "First\r\n \r\n\t\r\nLast" },
      { ...valid, description: "First\r\r\rLast" },
      { ...valid, title: "first\nsecond" },
      ...["\r", "\t", "\u0085", "\v", "\u2028", "\u202e"].map((ch) => ({
        ...valid,
        title: `first${ch}second`,
      })),
      ...[
        "\u{e0061}",
        "\u200b",
        "\u200c",
        "\u200d",
        "\u2060",
        "\u202e",
        "\ufe0f",
        "\u{e0100}",
        "\u001b[2J",
      ].map((ch) => ({ ...valid, description: valid.description + ch })),
      { ...valid, description: "\0" },
      { ...valid, description: "\ud800" },
      { ...valid, title: "a".repeat(201) },
      { ...valid, description: "b".repeat(8001) },
    ]) {
      expect(await call(client, name, args)).toEqual({ status: "invalid" });
    }
    expect((await app.send({ command: "roster" })).drafts).toBe(0);
    expect(await call(client, name, { ...valid, description: "First\r\n\r\n  Indented" })).toEqual({
      status: "pending_review",
    });
    expect(
      await call(client, name, { ...valid, title: "a".repeat(200), description: "b".repeat(8000) }),
    ).toEqual({ status: "pending_review" });
  });

  it("keeps feedback across restarts and counts original proposals across sessions even after discard", async () => {
    const dir = root();
    const first = await start(dir);
    const { secret } = await first.send({
      command: "register",
      agent: { harness: "codex-cli", project: "analytics" },
    });
    const name = "propose_feedback";
    const draft = { kind: "Bug report", title: "Audit Trail", description: "The list jumps." };
    const pending = { status: "pending_review" };
    const { client } = await connect(first, secret);
    const now = first.ctx.now();
    first.ctx.now = () => now;
    expect(await call(client, name, draft)).toEqual(pending);
    await first.close();
    const app = await start(dir);
    app.ctx.now = () => now;
    const next = (await connect(app, secret)).client;
    const other = (await connect(app, secret)).client;
    const review = (input: object) => app.send({ command: "feedback", input });
    const { page } = await review({ action: "list" });
    const author = { agent: "analytics", harness: "codex-cli" };
    expect(page[0]).toMatchObject(author);
    const { id } = page[0];
    const get = { action: "get", id };
    expect(await review(get)).toEqual({
      id,
      ...draft,
      ...author,
      includeVersions: true,
    });
    const edit = { ...draft, id, description: "Edited\u00a0text", includeVersions: false };
    for (const field of ["title", "description"]) {
      for (const blank of ["", " \t "])
        expect(await review({ action: "save", ...edit, [field]: blank })).toBeNull();
    }
    expect(await review(get)).toMatchObject(draft);
    expect(await review({ action: "save", ...edit })).toEqual({});
    expect(await call(next, name, draft)).toEqual(pending);
    expect(await review(get)).toEqual({ ...edit, ...author });
    expect(await review({ action: "discard", id })).toEqual({});
    expect(await review(get)).toBeNull();
    expect(await call(other, name, draft)).toEqual(pending);
    expect(await review({ action: "list" })).toEqual({ page: [], more: false });
    for (const kind of ["Feature idea", "Feedback"])
      expect(await call(next, name, { ...draft, kind })).toEqual(pending);
    expect(await call(other, name, { ...draft, title: "Another" })).toEqual({
      status: "rate_limited",
    });
    const independent = (await connect(app, app.accesses.register().secret)).client;
    expect(await call(independent, name, draft)).toEqual(pending);
    const receipts = app.ctx.db.prepare("SELECT count(*) FROM feedback_receipts").pluck();
    app.ctx.now = () => now + 86_400_000 - 1;
    await app.send({ command: "attach", profiles: [] });
    requests.sweep(app.ctx);
    expect(receipts.get()).toBe(4);
    expect(await call(other, name, draft)).toEqual(pending);
    expect((await app.send({ command: "roster" })).drafts).toBe(3);
    app.ctx.now = () => now + 86_400_000;
    requests.sweep(app.ctx);
    expect(receipts.get()).toBe(0);
    expect(await call(other, name, draft)).toEqual(pending);
    expect((await app.send({ command: "roster" })).drafts).toBe(4);
    expect(await app.grants()).toEqual([]);
  });

  it("only scans the catalog for a schema caller and queues late arrivals", async () => {
    const app = await start(root(), [{ ...billing, schemaAccess: true }]);
    const { client } = await connect(app, app.accesses.register().secret);
    const info = call(client, "get_connection_info", { target: billing.name });
    await vi.waitFor(async () => expect(await app.grants()).toHaveLength(1));
    await app.answer("allow");
    expect(await app.send({ command: "collect", checking: [billing.profileId] })).toEqual({});
    const { structure, ...first } = await app.send({ command: "collect" });
    const schema = call(client, "get_schema", { target: billing.name });
    await vi.waitFor(() =>
      expect(app.ctx.db.prepare("SELECT count(*) FROM metadata").pluck().get()).toBe(2),
    );
    const concurrent = await app.send({ command: "collect" });
    const result = { databaseName: "ledger", schema: "public", capturedAt: app.ctx.now() };
    await app.send({ ...first, command: "collected", result });
    const { structure: scan, ...second } = await app.send({ command: "collect" });
    await app.send({ ...second, command: "collected", result: { ...result, tables: [] } });
    const answers = await Promise.allSettled([info, schema]);
    expect(structure).toBe(false);
    expect(concurrent).toEqual({});
    expect(scan).toBe(true);
    expect(second.batch).not.toBe(first.batch);
    expect(answers).toMatchObject([
      { status: "fulfilled", value: { databaseName: "ledger" } },
      { status: "fulfilled", value: { tableCount: 0 } },
    ]);
  });

  it("parses the PostgreSQL schema collection as a single SELECT", async () => {
    const query = new URL("../../app/src-tauri/src/postgres/structure.sql", import.meta.url);
    expect(await grammar.loadPgParser()).toBe(true);
    expect(grammar.readPg(fs.readFileSync(query, "utf8"))).toMatchObject({
      tree: { stmts: [{ stmt: { SelectStmt: expect.any(Object) } }] },
    });
  });

  it("shares one live collection by revision and filters only at authorized delivery", async () => {
    const app = await start(root(), [{ ...billing, schemaAccess: true }, warehouse]);
    const { secret } = app.accesses.register();
    const a = await connect(app, secret),
      b = await connect(app, secret);
    const info = call(a.client, "get_connection_info", { target: "Billing" });
    const schema = call(b.client, "get_schema", {
      target: "Billing",
      tables: ["invoices"],
    });
    await vi.waitFor(() =>
      expect(app.ctx.db.prepare("SELECT count(*) FROM metadata").pluck().get()).toBe(2),
    );
    expect(await app.send({ command: "collect" })).toEqual({});
    expect(await app.grants()).toHaveLength(1);
    expect(await app.answer("allow")).toEqual({});
    const { batch, structure, ...scope } = await app.send({ command: "collect" });
    expect(scope).toEqual({ profileId: "a", destinationRevision: "1" });
    expect(structure).toBe(true);
    expect(await app.send({ command: "collect" })).toEqual({});
    const result = {
      databaseName: "ledger",
      schema: "public",
      capturedAt: app.ctx.now(),
      complete: true,
      tables: [
        {
          name: "invoices",
          schema: "public",
          columns: [
            {
              name: "id",
              type: "integer",
              primaryKey: true,
              automatic: true,
              default: "forbidden",
            },
            { name: "amount", type: "integer", required: true, automatic: false },
            { name: "memo", type: "text", required: false, automatic: "forbidden" },
          ],
        },
        { name: "unrelated", schema: "public", columns: [] },
      ],
    };
    const reply = { command: "collected", batch, ...scope, result };
    expect(await app.send({ ...reply, profileId: "b" })).toBeNull();
    expect(await app.send({ ...reply, result: { ...result, user: "forbidden" } })).toBeNull();
    expect(await app.send(reply)).toEqual({});
    expect(await app.send(reply)).toBeNull();
    expect(await info).toMatchObject({
      connectionName: "Billing",
      schema: "public",
      databaseName: "ledger",
      readOnly: false,
      mode: "read",
    });
    const answer = await schema;
    expect(answer).toMatchObject({
      matched: 1,
      tableCount: 2,
      tables: [{ name: "invoices" }],
    });
    expect(answer.tables[0].columns).toEqual([
      { name: "id", type: "integer", primaryKey: true, automatic: true },
      { name: "amount", type: "integer", primaryKey: false, required: true },
      { name: "memo", type: "text", primaryKey: false },
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/unrelated|forbidden/);
    const roster = await app.send({ command: "roster" });
    expect(roster.sessions.map((s: { targets: string[] }) => s.targets)).toEqual(
      Array(2).fill([(await app.grants())[0].generation]),
    );
    expect(app.ctx.db.prepare("SELECT * FROM requests").all()).toEqual([]);
  });

  it.each(["decline", "off", "withdraw", "opt out", "edit", "stale", "rename"])(
    "refuses a schema answer after %s",
    async (cause) => {
      const profile = { ...billing, schemaAccess: cause !== "off" };
      const app = await start(root(), [profile]);
      const { client } = await connect(app, app.accesses.register().secret);
      const answer = client.callTool({
        name: "get_schema",
        arguments: { target: billing.name },
      });
      await vi.waitFor(async () => expect(await app.grants()).toHaveLength(1));
      expect(await app.answer(cause === "decline" ? "decline" : "allow")).toEqual({});
      const { batch, structure, ...scope } = await app.send({ command: "collect" });
      if (cause === "off" || cause === "decline") expect(batch).toBeUndefined();
      else {
        expect(structure).toBe(true);
        if (cause === "withdraw") expect(await app.answer("withdraw")).toEqual({});
        if (cause === "opt out") profile.schemaAccess = false;
        if (cause === "edit") profile.destinationRevision = "later";
        if (cause === "rename") profile.name = "Later";
        expect(await app.send({ command: "setProfiles", profiles: [profile] })).toEqual({});
        const result = {
          databaseName: "ledger",
          schema: "canary",
          capturedAt: app.ctx.now() - (cause === "stale" ? 60000 : 0),
          tables: [],
        };
        const ack = await app.send({ command: "collected", batch, ...scope, result });
        expect(ack).toEqual(cause === "stale" ? {} : null);
      }
      const message = await soon(answer);
      expect(message.isError).toBe(true);
      expect(JSON.stringify(message)).not.toContain("canary");
      if (cause === "off")
        expect(JSON.stringify(message)).toMatch(
          /Schema access is off.*Stop and ask the user.*Settings/,
        );
      else expect(JSON.stringify(message)).toContain("Database unavailable.");
    },
  );

  it("reserves the same ticket shape before refusing missing, ambiguous or declined destinations", async () => {
    const app = await start(root(), [billing, warehouse, { ...warehouse, profileId: "c" }]);
    const { secret } = app.accesses.register();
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
      { ...proposal, target: "a".repeat(257) },
      { ...proposal, sql: " " },
      { ...proposal, sql: "SELECT 1; SELECT 2" },
      { ...proposal, sql: "SELECT '\ud800'" },
      { ...proposal, idempotency_key: "" },
      { ...proposal, profileId: "a" },
    ])
      await invalid(args);
    // Its statement boundaries depend on a server setting, so no mode could ever approve it.
    const ambiguous = { ...proposal, sql: "SELECT 'a\\', 'b'" };
    expect((await client.callTool({ name: propose, arguments: ambiguous })).content).toEqual([
      { type: "text", text: "Provide one SQL statement." },
    ]);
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
      if (target === billing.name) expect(await app.answer("decline")).toEqual({});
      const rejected = await call(client, read, { request_id: ticket.requestId });
      expect(rejected).toEqual({
        ...ticket,
        state: "rejected",
        terminal: { status: "rejected", gatekeeperWarnings: ["Database unavailable."] },
      });
      expect(await call(client, propose, input)).toEqual(rejected);
      expect(get(app.ctx, ticket.requestId)?.policy).toMatchObject({
        targetRejection: target === billing.name ? "decline" : "unmatched",
      });
    }
    expect(app.ctx.db.prepare("SELECT id FROM requests WHERE released = 1").all()).toEqual([]);
  });

  it("keeps the original registration and revision through name reuse, parallel claims and restart", async () => {
    const dir = root();
    const profiles = [billing, warehouse];
    const app = await start(dir, profiles);
    const { ctx } = app;
    const { secret, registrationId } = app.accesses.register();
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
    const claim = (profile: Profile) => claimNext(ctx, "native", 30_000, profile);
    expect(claim(billing)).toBeNull();
    const edited = { ...billing, destinationRevision: "2" };
    profiles[0] = { ...billing, profileId: "replacement" };
    profiles.push({ ...billing, name: "Invoices" });
    expect(await app.send({ command: "setProfiles", profiles })).toEqual({});
    expect(await call(a.client, propose, proposal)).toEqual(first);
    const change = ctx.db.prepare(
      "UPDATE request_targets SET destination_revision = ? WHERE request_id = ?",
    );
    change.run("2", id);
    expect((await a.client.callTool({ name: propose, arguments: proposal })).isError).toBe(true);
    change.run("1", id);
    const prompts = await app.grants();
    for (const { generation } of prompts) expect(await app.answer("allow", generation)).toEqual({});
    expect(claim(edited)).toBeNull();
    expect(claim(profiles[0])).toBeNull();
    const claims = await Promise.all(
      [warehouse, billing, billing].map((profile) =>
        Promise.resolve().then(() => claim(profile)?.id),
      ),
    );
    expect(claims).toEqual([other.requestId, id, undefined]);
    expect((await call(a.client, cancel, { request_id: id })).state).toBe("cancelled");
    expect(await app.answer("allow")).toBeNull();
    await app.close();
    const next = await start(dir, profiles);
    const fresh = await connect(next, secret);
    expect(await call(fresh.client, poll)).toEqual({ results: [], pending: 0 });
    expect(
      next.ctx.db.prepare("SELECT * FROM request_targets WHERE request_id = ?").get(id),
    ).toEqual({
      request_id: id,
      registration_id: registrationId,
      installation_id: installationId,
      generation: prompts.find((p) => p.profileId === "a")!.generation,
      target: "Billing",
      profile_id: "a",
      destination_revision: "1",
    });
  });

  async function labeled(dir = root(), profiles: Profile[] = [billing]) {
    const app = await start(dir, profiles);
    const { secret, registrationId } = app.accesses.register();
    const { client } = await connect(app, secret);
    await client.callTool(label);
    return { ...app, client, registrationId };
  }

  it("binds exact labels once and only suggests connections already granted", async () => {
    const prod = { ...billing, tag: "Prod" };
    const dev = { ...warehouse, name: "Billing", tag: "Dev" };
    const app = await labeled(root(), [prod, dev]);
    const client = app.client;
    const miss = () => client.callTool({ name: propose, arguments: proposal });
    const unknown = await call(client, propose, { ...proposal, idempotency_key: "unknown" });
    expect(
      (await call(client, read, { request_id: unknown.requestId })).terminal.gatekeeperWarnings,
    ).toEqual(["Database unavailable."]);
    expect(await app.grants()).toEqual([]);
    const exact = { ...proposal, target: "Billing (Prod)", idempotency_key: "first" };
    const first = await call(client, propose, exact);
    await app.answer("allow");
    const refusal = await miss();
    expect(refusal.isError).toBe(true);
    expect(JSON.stringify(refusal.content)).toContain("Billing (Prod)");
    expect(JSON.stringify(refusal.content)).not.toContain("Dev");
    const second = await call(client, propose, { ...proposal, target: "Billing (Dev)" });
    await app.answer("allow", (await app.grants()).find((g) => g.profileId === "b")!.generation);
    for (const name of ["get_connection_info", "get_schema"]) {
      const result = await client.callTool({ name, arguments: { target: "Billing" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Billing (Prod)");
      expect(JSON.stringify(result.content)).toContain("Billing (Dev)");
    }
    await app.send({
      command: "setProfiles",
      profiles: [
        { ...prod, tag: null, readOnly: true },
        { ...dev, tag: "Prod" },
      ],
    });
    expect(await call(client, propose, exact)).toMatchObject({ requestId: first.requestId });
    expect(await app.claim(prod)).toMatchObject({ requestId: first.requestId });
    expect(await app.claim(dev)).toMatchObject({ requestId: second.requestId });
    expect(get(app.ctx, first.requestId)?.profileId).toBe(prod.profileId);
    expect(get(app.ctx, second.requestId)?.profileId).toBe(dev.profileId);
  });

  it("keeps a legacy grant when protection adds a suffix and refuses ambiguous labels", async () => {
    const app = await labeled();
    await call(app.client, propose, { ...proposal, idempotency_key: "before" });
    await app.answer("allow");
    const grant = await app.grants();
    const locked = { ...billing, readOnly: undefined };
    await app.send({ command: "setProfiles", profiles: [locked] });
    const miss = await app.client.callTool({ name: propose, arguments: proposal });
    expect(JSON.stringify(miss.content)).toContain("Billing (read-only)");
    const target = "Billing (read-only)";
    const ticket = await call(app.client, propose, { ...proposal, target });
    expect(get(app.ctx, ticket.requestId)?.profileId).toBe(billing.profileId);
    expect(await app.grants()).toEqual(grant);
    await app.send({ command: "setProfiles", profiles: [locked, { ...warehouse, name: target }] });
    const denied = await call(app.client, propose, {
      ...proposal,
      target,
      idempotency_key: "conflict",
    });
    expect(get(app.ctx, denied.requestId)?.profileId).toBeNull();
    expect(await app.grants()).toEqual(grant);
  });

  it("refuses a generated label that used to name another protected connection in all four tools", async () => {
    const locked = { ...billing, readOnly: true };
    const target = "Billing (read-only)";
    const app = await labeled(root(), [locked]);
    await call(app.client, propose, { ...proposal, target, idempotency_key: "granted" });
    await app.answer("allow");
    const grant = await app.grants();
    const literal = { ...warehouse, name: target, readOnly: true };
    await app.send({ command: "setProfiles", profiles: [locked, literal] });
    const ticket = await call(app.client, propose, { ...proposal, target });
    expect(get(app.ctx, ticket.requestId)?.profileId).toBeNull();
    expect(
      (await call(app.client, read, { request_id: ticket.requestId })).terminal.gatekeeperWarnings,
    ).toEqual(["Database unavailable."]);
    for (const name of ["get_connection_info", "get_schema", "propose_permissions"]) {
      const changes = [
        { schema: "public", table: "contacts", property: "always_ask", value: true },
      ];
      const args =
        name === "propose_permissions" ? { target, changes, reason: "Confirm reads" } : { target };
      const rejected = await app.client.callTool({ name, arguments: args });
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toEqual([{ type: "text", text: "Database unavailable." }]);
    }
    expect(await app.grants()).toEqual(grant);
    await app.send({ command: "setProfiles", profiles: [locked, { ...literal, name: "Archive" }] });
    const retry = await call(app.client, propose, {
      ...proposal,
      target,
      idempotency_key: "fixed",
    });
    expect(get(app.ctx, retry.requestId)?.profileId).toBe(locked.profileId);
    await app.send({
      command: "setProfiles",
      profiles: [locked, { ...warehouse, name: billing.name }],
    });
    const bare = await call(app.client, propose, { ...proposal, idempotency_key: "bare" });
    expect(get(app.ctx, bare.requestId)?.profileId).toBe(warehouse.profileId);
  });

  async function askSession(app: App) {
    const agent = { harness: "codex-cli", project: "Codex CLI in Ask" };
    const access = await app.send({ command: "registerAsk", agent });
    expect(access).toEqual({ registrationId: expect.any(String) });
    const { registrationId } = access;
    const target = scopeOf(billing);
    const conversationId = randomUUID();
    const grant = { command: "grantAsk", ...target, registrationId, conversationId, share: false };
    const { generation } = await app.send(grant);
    const [remote, local] = InMemoryTransport.createLinkedPair();
    const session = app.sessions.open(local, registrationId, { conversationId, generation })!;
    await session.connected;
    const client = new Client(info);
    await client.connect(remote);
    await client.callTool(label);
    const act = (action: object) => app.send({ command: "review", action });
    const share = (on: boolean) =>
      app.ctx.db
        .prepare("UPDATE conversations SET share_results=? WHERE id=?")
        .run(Number(on), conversationId);
    async function claim(key: string, model?: object) {
      const { requestId } = await call(client, propose, {
        sql: proposal.sql,
        idempotency_key: key,
      });
      const row = await app.send({ command: "claim", ...target, model });
      expect(row).toMatchObject({ requestId, registrationId, generation, ...target });
      return {
        requestId,
        leaseId: row.leaseId,
        sql: row.sql,
        registrationId,
        generation,
        ...target,
        source: "human",
      };
    }
    async function dispatch(key: string) {
      const { bound } = await act({ ...(await claim(key)), kind: "approve" });
      const result = await act({ ...bound, kind: "dispatch" });
      expect(result).toMatchObject({ attemptId: bound.attemptId, withheld: expect.any(Boolean) });
      return { bound, withheld: result.withheld };
    }
    return {
      agent,
      client,
      session,
      grant,
      generation,
      registrationId,
      share,
      claim,
      dispatch,
      act,
      target,
    };
  }

  it("binds only the six Ask tools to the host grant and refuses a stale generation", async () => {
    const app = await start(root(), [billing, warehouse]);
    const { client, grant, generation, registrationId, session, target } = await askSession(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      label.name,
      propose,
      poll,
      read,
      cancel,
      "get_schema",
    ]);
    for (const tool of tools) expect(tool.inputSchema.properties).not.toHaveProperty("target");
    for (const name of [propose, "get_schema"]) {
      expect(
        (
          await client.callTool({
            name,
            arguments: {
              target: warehouse.name,
              ...(name === propose ? { sql: proposal.sql } : {}),
            },
          })
        ).isError,
      ).toBe(true);
    }
    const other = await app.send({
      command: "register",
      agent: { harness: "codex-cli", project: "Codex CLI" },
    });
    const outside = await connect(app, other.secret);
    await outside.client.callTool(label);
    expect(app.accesses.authenticate(registrationId)).toBeUndefined();
    expect(await app.send({ command: "renew", registrationId })).toBeNull();
    expect(await app.send({ ...grant, registrationId: other.registrationId })).toBeNull();
    expect(await app.send({ ...grant, ...scopeOf(warehouse) })).toBeNull();
    const transport = InMemoryTransport.createLinkedPair()[1];
    expect(app.sessions.open(transport, registrationId)).toBeUndefined();
    expect(
      app.sessions.open(transport, other.registrationId, {
        generation,
        conversationId: grant.conversationId,
      }),
    ).toBeUndefined();
    for (const name of ["registerAsk", "grantAsk"]) {
      expect((await outside.client.callTool({ name, arguments: grant })).isError).toBe(true);
    }
    const { requestId } = await call(client, propose, { sql: proposal.sql });
    const args = { request_id: requestId };
    expect((await outside.client.callTool({ name: read, arguments: args })).isError).toBe(true);
    await call(outside.client, propose, proposal);
    expect(await app.grants()).toHaveLength(2);
    expect(
      (await app.grants()).find((g) => g.registrationId === other.registrationId)?.allowed,
    ).toBe(0);
    await app.answer("decline", (await app.grants()).find((g) => !g.allowed)!.generation);
    await app.send({
      command: "setProfiles",
      profiles: [
        { ...billing, name: "Renamed", tag: "Prod", schemaAccess: true },
        { ...warehouse, name: billing.name },
      ],
    });
    const renamed = await call(client, propose, { sql: proposal.sql });
    expect(
      app.ctx.db
        .prepare("SELECT profile_id, target FROM request_targets WHERE request_id=?")
        .get(renamed.requestId),
    ).toEqual({ profile_id: billing.profileId, target: "Renamed (Prod)" });
    const schema = client.callTool({ name: "get_schema", arguments: {} });
    await vi.waitFor(async () =>
      expect(await app.send({ command: "collect" })).toMatchObject(target),
    );
    const waiting = client.callTool({ name: read, arguments: { ...args, wait_ms: 25000 } });
    await app.answer("withdraw", generation);
    expect((await waiting).isError).toBe(true);
    expect((await schema).isError).toBe(true);
    for (const request of [
      label,
      { name: propose, arguments: { sql: proposal.sql } },
      { name: poll, arguments: {} },
      { name: read, arguments: args },
    ])
      expect((await client.callTool(request)).isError).toBe(true);
    expect(await app.grants()).toEqual([]);
    expect((await app.send(grant)).generation).not.toEqual(generation);
    expect((await client.callTool(label)).isError).toBe(true);
    const changed = { ...billing, destinationRevision: "2" };
    await app.send({ command: "setProfiles", profiles: [changed] });
    expect(await app.send({ ...grant, ...scopeOf(changed) })).toBeNull();
    expect(await app.grants()).toEqual([]);
    expect(
      await app.send({ ...grant, ...scopeOf(changed), conversationId: randomUUID() }),
    ).toMatchObject({ generation: expect.any(String) });
    await app.send({ command: "revoke", registrationId });
    expect(app.sessions.registrationFor(session.sessionId)).toBeUndefined();
    expect(await app.grants()).toEqual([]);
  });

  it("keeps withheld rows and PostgreSQL messages out of every Ask reply, notice, table and export", async () => {
    const dir = root();
    const app = await start(dir, [billing]);
    const { db } = app.ctx;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const frames = vi.spyOn(app.control, "write");
    const { client, agent, act, dispatch, share, target, grant } = await askSession(app);
    const replies = vi.spyOn(client, "callTool");
    const row = "only-in-the-private-row";
    const message = "only-in-the-private-error";
    const archive = randomBytes(96).toString("base64");
    const full = {
      status: "approved",
      fields: [{ name: "v", typeOid: 25 }],
      rows: [[row]],
      rowCount: 1,
      truncated: false,
    };
    const counts = { status: "approved", sentCount: 1, rowCount: 2, truncated: true };
    const error = {
      status: "failed",
      error: "The query failed at execution.",
      sqlstate: "23505",
      databaseMessage: message,
    };
    let chosen = "";
    for (const [key, invalid, outcome] of [
      ["other", full, counts],
      ["row", full, counts],
      ["error", error, { status: "failed" }],
    ] as const) {
      share(false);
      const { bound, withheld } = await dispatch(key);
      expect(withheld).toBe(true);
      share(true);
      const done = { ...bound, kind: "resolve", archive, outcome };
      expect(await act({ ...done, outcome: invalid })).toBeNull();
      expect(await act(done)).toEqual({});
      expect(await act(done)).toBeNull();
      const { requestId } = bound;
      if (key === "row") chosen = requestId;
      const settled = {
        requestId,
        state: "settled",
        terminal: { status: "settled", shared: false },
      };
      expect(await call(client, read, { request_id: requestId })).toEqual(settled);
      expect(await call(client, propose, { sql: proposal.sql, idempotency_key: key })).toEqual(
        settled,
      );
      expect((await call(client, poll)).results[0]).toEqual({
        requestId,
        state: "settled",
        intent: null,
      });
      expect(
        (await client.callTool({ name: cancel, arguments: { request_id: requestId } })).isError,
      ).toBe(true);
      expect(await app.send({ command: "archive", ...target, requestId })).toBe(archive);
    }
    await client.callTool(label);
    await client.callTool({ name: "get_schema", arguments: {} });
    const { page } = await app.send({ command: "history", ...target });
    expect(page).toHaveLength(3);
    expect(page.find((r: { state: string }) => r.state === "approved")).toMatchObject({
      ...agent,
      rowCount: 2,
      sentCount: 1,
      shared: false,
      truncated: true,
      kept: true,
    });
    const outside = await connect(app, app.accesses.register().secret);
    await outside.client.callTool(label);
    for (const sharing of [false, true]) {
      if (sharing) {
        const input = {
          action: "shareResult",
          requestId: chosen,
          conversationId: grant.conversationId,
          ...target,
          result: full,
        };
        expect(await app.send({ command: "ask", input })).toEqual({ sharedAt: expect.any(Number) });
      }
      const reply = await outside.client.callTool({
        name: read,
        arguments: { request_id: chosen },
      });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply)).not.toContain(row);
      for (const format of ["md", "csv", "json"]) {
        const token = randomUUID();
        const audit = (input: object) => app.send({ command: "audit", ...target, input });
        let chunk = await audit({
          kind: "file",
          format,
          token,
          ranges: [[0, Date.now() + 1000]],
          queries: 3,
          locale: "en",
          timeZone: "UTC",
        });
        let file = "";
        while (!chunk.done) {
          file += chunk.data;
          chunk = await audit({ kind: "next", token });
        }
        if (format === "md") expect(file).toContain(agent.project);
        expect(file).not.toContain(archive);
        expect(file).not.toContain(row);
        expect(file).not.toContain(message);
      }
      const outputs = [
        JSON.stringify(await Promise.all(replies.mock.results.map((r) => r.value))),
        JSON.stringify(frames.mock.calls),
        JSON.stringify(log.mock.calls),
      ];
      for (const schema of ["main", "temp"]) {
        const tables = db
          .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table'`)
          .pluck()
          .all() as string[];
        for (const table of tables)
          outputs.push(JSON.stringify(db.prepare(`SELECT * FROM ${schema}."${table}"`).all()));
      }
      for (const suffix of ["", "-wal"]) {
        const path = join(dir, `app.sqlite${suffix}`);
        if (fs.existsSync(path)) outputs.push(fs.readFileSync(path).toString("latin1"));
      }
      for (const output of outputs) {
        expect(output).not.toContain(row);
        expect(output).not.toContain(message);
        expect(output).not.toContain("sqlstate");
      }
    }
  });

  it("shares only a sealed Ask result or primary message, following the switch at dispatch", async () => {
    const app = await start(root(), [billing]);
    const { client, act, claim, share, target } = await askSession(app);
    const archive = randomBytes(60).toString("base64");
    const failure = {
      status: "failed",
      error: "The query failed at execution.",
      sqlstate: "23505",
      databaseMessage: "x".repeat(16384),
    };
    const success = {
      status: "approved",
      rows: [["visible"]],
      fields: [{ name: "v", typeOid: 25 }],
      rowCount: 1,
      truncated: false,
    };
    for (const [key, outcome] of [
      ["shared", success],
      ["failed", failure],
      ["seal", success],
      ["retry", failure],
    ] as const) {
      share(false);
      const { bound } = await act({ ...(await claim(key)), kind: "approve" });
      share(true);
      expect(await act({ ...bound, kind: "dispatch" })).toMatchObject({ withheld: false });
      share(false);
      const done = { ...bound, kind: "resolve", outcome };
      const readBack = () => call(client, read, { request_id: bound.requestId });
      if (key === "seal" || key === "retry") {
        expect(await act({ ...done, archive: key === "retry" ? "invalid" : undefined })).toBeNull();
        const hidden =
          key === "seal"
            ? { status: "approved", rowCount: 1, sentCount: 1, truncated: false }
            : { status: "failed" };
        expect(await act({ ...done, outcome: hidden })).toEqual({});
        expect((await readBack()).state).toBe("settled");
        expect(get(app.ctx, bound.requestId)?.withheld).toBe(false);
        if (key === "seal") {
          const { page } = await app.send({ command: "history", ...target });
          expect(page).toContainEqual(
            expect.objectContaining({
              id: bound.requestId,
              rowCount: 1,
              sentCount: 1,
              shared: false,
              kept: false,
            }),
          );
        }
      } else {
        expect(await act({ ...done, archive })).toEqual({});
        expect((await readBack()).terminal).toMatchObject(
          key === "shared"
            ? success
            : { error: failure.databaseMessage, sqlstate: failure.sqlstate },
        );
        expect(await call(client, propose, { sql: proposal.sql, idempotency_key: key })).toEqual(
          await readBack(),
        );
        expect(JSON.stringify(await app.send({ command: "history", ...target }))).not.toContain(
          failure.databaseMessage,
        );
        app.ctx.db
          .prepare("UPDATE requests SET decided_at=decided_at-? WHERE id=?")
          .run(app.ctx.resultTtl + 1, bound.requestId);
        expect(JSON.stringify(await readBack())).not.toContain(
          key === "shared" ? "visible" : failure.databaseMessage,
        );
        requests.sweep(app.ctx);
        expect(JSON.stringify(get(app.ctx, bound.requestId))).not.toContain(
          key === "shared" ? "visible" : failure.databaseMessage,
        );
      }
    }
  });

  it("keeps Ask decisions distinct from withheld outcomes through Stop, expiry and restart", async () => {
    const dir = root();
    const app = await start(dir, [billing]);
    const { act, claim, dispatch, client, agent, target, registrationId, share } =
      await askSession(app);
    const result = async (request_id: string) =>
      (await call(client, read, { request_id })).terminal;
    const refused = await claim("declined");
    expect(await act({ ...refused, kind: "reject", reason: "Use the replica" })).toEqual({});
    expect(await result(refused.requestId)).toEqual({
      status: "rejected",
      reason: "Use the replica",
    });
    const waiting = await claim("cancel");
    expect((await call(client, cancel, { request_id: waiting.requestId })).state).toBe("cancelled");
    const expired = await call(client, propose, { sql: proposal.sql });
    app.ctx.db.prepare("UPDATE requests SET expires_at=0 WHERE id=?").run(expired.requestId);
    expect(await result(expired.requestId)).toEqual({ status: "expired" });
    const setup = await act({ ...(await claim("before")), kind: "approve" });
    const stop = { status: "failed", error: "Stop requested" };
    expect(await act({ ...setup.bound, kind: "resolve", outcome: stop })).toEqual({});
    expect(await result(setup.bound.requestId)).toEqual(stop);
    const rollback = { status: "failed", error: "The query failed at execution." };
    for (const sharing of [true, false]) {
      share(sharing);
      const { bound } = await dispatch(`rollback-${sharing}`);
      const outcome = sharing ? rollback : { status: "failed" };
      expect(await act({ ...bound, kind: "resolve", outcome })).toEqual({});
      expect(await result(bound.requestId)).toEqual(
        sharing ? rollback : { status: "settled", shared: false },
      );
    }
    const { bound } = await dispatch("unknown");
    const unknown = { status: "failed", error: "execution_unknown" };
    expect(await act({ ...bound, kind: "resolve", outcome: unknown })).toEqual({});
    expect(await result(bound.requestId)).toEqual(unknown);
    const running = await dispatch("restart");
    await app.close();
    const next = await start(dir, null);
    await next.send({
      command: "attach",
      profiles: [billing],
      agents: { [registrationId]: agent },
    });
    next.ctx.db.exec("UPDATE requests SET lease_expires_at=0 WHERE state='executing'");
    expect(await next.claim(billing)).toBeNull();
    expect(get(next.ctx, running.bound.requestId)).toMatchObject({
      withheld: true,
      result: { error: "execution_unknown" },
    });
    await next.send({ command: "revoke", registrationId });
    const history = await next.send({ command: "history", ...target });
    expect(history.page).toContainEqual(
      expect.objectContaining({
        ...agent,
        id: running.bound.requestId,
        error: "execution_unknown",
      }),
    );
  });

  it("uses the same Ask dispatch decision for Auto mode and withholds without a conversation", async () => {
    const app = await start(root(), [billing]);
    const { act, claim, share, target, client } = await askSession(app);
    const revision = randomUUID();
    const model = { model: jevId, key: randomUUID(), policy, revision, thresholds: null };
    vi.stubGlobal("fetch", async () =>
      Response.json({
        model: jevId,
        answers: Object.fromEntries(concerns.map((id) => [id, { type: "noul", noul: 0 }])),
      }),
    );
    await app.send({ command: "autoMode", ...target, revision, activation: randomUUID() });
    for (const missing of [false, true]) {
      const binding = await claim(String(missing), model);
      expect(await act({ ...binding, kind: "evaluate" })).toMatchObject({ automatic: true });
      const leases = [{ requestId: binding.requestId, leaseId: binding.leaseId, attemptId: null }];
      await vi.waitFor(async () =>
        expect((await app.send({ command: "maintain", leases })).reviews).toHaveLength(1),
      );
      const { bound } = await act({ ...binding, source: "automatic", kind: "auto" });
      if (missing) {
        share(true);
        app.ctx.db.exec("DELETE FROM conversations");
      }
      expect(await act({ ...bound, kind: "dispatch" })).toMatchObject({ withheld: true });
      expect(await act({ ...bound, kind: "resolve", outcome: { status: "failed" } })).toEqual({});
      if (!missing)
        expect((await call(client, read, { request_id: binding.requestId })).state).toBe("settled");
    }
  });

  it("keeps an oversized permission plan out of the claim and requires manual review", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const activation = randomUUID();
    const revision = randomUUID();
    const model = { model: jevId, key: randomUUID(), policy, revision, thresholds: null };
    const drop = vi.spyOn(ModelReviews.prototype, "drop");
    expect(await app.send({ command: "autoMode", ...target, activation, revision })).toEqual({});
    const sql = "SELECT email FROM contacts";
    const { requestId } = await call(app.client, propose, { ...proposal, sql });
    await app.answer("allow");
    vi.spyOn(postgres, "postgresPermissions").mockReturnValueOnce({
      read: true,
      sources: [],
      items: [],
      fields: [{ scope: [], name: "\u0001".repeat(180_000) }],
      unresolved: false,
    });
    const row = await app.send({ command: "claim", ...target, model });
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(1024 * 1024);
    expect(row).toMatchObject({
      requestId,
      sql,
      permissionPlan: null,
      marks: [],
      relations: [{ name: "contacts" }],
    });
    expect(row.automatic).toBeUndefined();
    expect(row.planned).toBeUndefined();
    expect(drop).toHaveBeenCalledWith(row.leaseId);
    expect(await app.send({ command: "maintain", leases: [] })).not.toBeNull();
  });

  it.each([undefined, "Narrow it"])("separates Heavy warnings from the note %s", async (reason) => {
    const app = await labeled(root(), [billing]);
    const sql = "DELETE FROM contacts";
    const warning = "The DELETE has no WHERE clause.";
    for (const heavy of [false, true]) {
      const input = { ...proposal, sql, idempotency_key: randomUUID() };
      const { requestId } = await call(app.client, propose, input);
      if (!heavy) await app.answer("allow");
      const { leaseId, generation, registrationId } = await app.claim(billing);
      const action = {
        kind: "reject",
        source: "human",
        requestId,
        leaseId,
        generation,
        registrationId,
        profileId: billing.profileId,
        destinationRevision: billing.destinationRevision,
        sql,
        heavy,
        reason,
        marks: ["client_data"],
      };
      expect(await app.send({ command: "review", action })).toEqual({});
      const ticket = await call(app.client, read, { request_id: requestId });
      expect(ticket.terminal).toEqual({
        status: "rejected",
        ...(reason && { reason }),
        ...(heavy && { gatekeeperWarnings: [warning] }),
      });
      expect(await call(app.client, propose, input)).toEqual(ticket);
      const { page } = await app.send({ command: "history", ...scopeOf(billing) });
      const entry = page.find((e: { id: string }) => e.id === requestId);
      expect(entry.reason).toBe(
        heavy ? (reason ? `${reason}. ${warning}` : warning) : (reason ?? null),
      );
      expect(entry.reasonTyped).toBe(reason ? true : undefined);
      expect(entry.sensitivity).toEqual({ marks: ["client_data"] });
    }
  });

  it("remembers distinct uncorrected rejections per destination and resets dismissed proposals", async () => {
    const app = await labeled(root(), [billing, warehouse]);
    const target = { profileId: "a", destinationRevision: "1" };
    const column = { schema: "public", table: "contacts", column: "email" };
    const invoke = (input: object) =>
      app.send({ command: "permissions", input: { ...target, ...input } });
    const memory = () => invoke({ kind: "memory" });
    const hasMemory = async () => (await invoke({ kind: "get" })).hasMemory;
    const pending = () => app.send({ command: "permissions", input: { kind: "pending" } });
    let allowed = false;
    const request = async (sql = "SELECT email FROM contacts") => {
      const { requestId } = await call(app.client, propose, {
        ...proposal,
        sql,
        idempotency_key: randomUUID(),
      });
      if (!allowed) await app.answer("allow");
      allowed = true;
      const { leaseId, generation, registrationId, revision } = await app.claim(billing);
      return {
        ...target,
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        source: "human",
        kind: "reject",
        observation: { revision, columns: [column, column] },
      };
    };
    const act = (action: object) => app.send({ command: "review", action });
    const reject = async () => expect(await act(await request())).toEqual({});
    const change = { ...column, property: "personal_data", value: true };
    // A change or an unknown never teaches Remember mode and accepts no correction.
    for (const sql of ["UPDATE contacts SET email = 'x'", "SELEKT email FROM contacts"]) {
      const unread = await request(sql);
      const { requestId, leaseId } = unread;
      const correction = { kind: "correct", requestId, leaseId, changes: [change], revision: null };
      expect(await invoke(correction)).toBeNull();
      expect(await act(unread)).toEqual({});
    }
    expect(await memory()).toEqual([]);
    const first = await request();
    const correct = {
      kind: "correct",
      requestId: first.requestId,
      leaseId: first.leaseId,
      changes: [change],
      revision: null,
    };
    expect(await invoke({ ...correct, leaseId: "expired" })).toBeNull();
    const saved = await invoke(correct);
    expect(saved.marks).toEqual([change]);
    const undone = await invoke({
      ...correct,
      revision: saved.revision,
      changes: [{ ...change, value: false }],
    });
    expect(undone.marks).toEqual([]);
    expect(get(app.ctx, first.requestId)?.state).toBe("leased");
    expect(
      await act({ ...first, observation: { ...first.observation, revision: undone.revision } }),
    ).toEqual({});
    expect(await act({ ...(await request()), reason: "Limit the result" })).toEqual({});
    expect(await memory()).toEqual([]);
    expect(await hasMemory()).toBe(false);
    const second = await request();
    expect(await act(second)).toEqual({});
    expect(await act(second)).toBeNull();
    expect(await invoke({ kind: "memory", profileId: "b" })).toEqual([]);
    expect((await invoke({ kind: "get", profileId: "b" })).hasMemory).toBe(false);
    expect(await hasMemory()).toBe(true);
    const [one] = await memory();
    expect(one).toMatchObject({
      count: 1,
      change: { ...column, property: "always_ask", value: true },
    });
    expect(await invoke({ kind: "forget", id: one.id })).toEqual({});
    expect(await memory()).toEqual([]);
    expect(await hasMemory()).toBe(false);
    expect(await invoke({ kind: "undo", id: one.id })).toEqual({});
    expect(await memory()).toEqual([one]);
    await reject();
    expect(await invoke({ kind: "forget", id: one.id })).toBeNull();
    expect(await pending()).toEqual([]);
    await reject();
    const [item] = await pending();
    expect(item).toMatchObject({ ...target, remember: true, changes: [one.change] });
    await reject();
    expect(await pending()).toEqual([item]);
    expect(await memory()).toEqual([]);
    expect(await hasMemory()).toBe(false);
    expect(await invoke({ kind: "reject", id: item.id, mute: true })).toEqual({});
    await reject();
    expect(await memory()).toMatchObject([{ count: -1 }]);
    expect(await hasMemory()).toBe(true);
    for (const kind of ["resume", "undo", "resume"])
      expect(await invoke({ kind, id: item.id })).toEqual({});
    expect(await memory()).toEqual([]);
    await reject();
    expect(await memory()).toMatchObject([{ count: 1 }]);
    await reject();
    await reject();
    expect(await invoke({ kind: "reject", id: (await pending())[0].id })).toEqual({});
    expect(await memory()).toEqual([]);
    for (let i = 0; i < 3; i++) await reject();
    const [stale] = await pending();
    const edited = await invoke({ kind: "save", revision: undone.revision, changes: [change] });
    expect(edited.hasMemory).toBe(false);
    expect(await pending()).toEqual([]);
    expect(await invoke({ kind: "accept", id: stale.id, revision: edited.revision })).toBeNull();
    expect((await invoke({ kind: "get" })).marks).toEqual([change]);
    const rejectColumns = async (...names: string[]) => {
      const read = await request(`SELECT ${names.join(", ")} FROM contacts`);
      read.observation.columns = names.map((name) => ({ ...column, column: name }));
      expect(await act(read)).toEqual({});
    };
    await rejectColumns("phone", "address");
    await rejectColumns("phone");
    await rejectColumns("phone");
    expect(await invoke({ kind: "reject", id: (await pending())[0].id, mute: true })).toEqual({});
    const before = await memory();
    expect(before.map((r: { count: number }) => r.count).sort()).toEqual([-1, 1]);
    expect(await app.send({ command: "setProfiles", profiles: [billing, warehouse] })).toEqual({});
    expect(await memory()).toEqual(before);
    expect(await app.send({ command: "setProfiles", profiles: [warehouse] })).toEqual({});
    expect(await app.send({ command: "setProfiles", profiles: [billing, warehouse] })).toEqual({});
    expect(await memory()).toEqual([]);
  });

  it("accepts the largest valid calls and refuses a longer one", async () => {
    const app = await labeled(root(), [{ ...billing, schemaAccess: true }]);
    const target = billing.name;
    await call(app.client, propose, proposal);
    await app.answer("allow");
    const change = { schema: "public", table: "contacts", property: "personal_data", value: true };
    const changes = Array.from({ length: 50 }, (_, i) => ({ ...change, column: `column_${i}` }));
    const batch = { target, reason: "Mark the contacts", changes };
    expect(await call(app.client, "propose_permissions", batch)).toEqual({ ok: true });

    const tables = Array.from({ length: 100 }, (_, i) => `table_${i}`);
    const schema = call(app.client, "get_schema", { target, tables });
    await vi.waitFor(() =>
      expect(app.ctx.db.prepare("SELECT count(*) FROM metadata").pluck().get()).toBe(1),
    );
    const { structure: _, ...collection } = await app.send({ command: "collect" });
    const result = {
      databaseName: "ledger",
      schema: "public",
      capturedAt: app.ctx.now(),
      complete: true,
      tables: tables.map((name) => ({ name, schema: "public", columns: [] })),
    };
    expect(await app.send({ ...collection, command: "collected", result })).toEqual({});
    expect(await schema).toMatchObject({ matched: 100 });

    const long = await app.client.callTool({
      name: "get_schema",
      arguments: { target, tables: Array(1000).fill("contacts") },
    });
    expect(long.isError).toBe(true);
    expect(long.content).toEqual([
      { type: "text", text: expect.stringContaining("more than the maximum of 1000 elements") },
    ]);
  });

  it("only lets the owner apply the reviewed batch on its granted destination", async () => {
    const dir = root();
    const app = await labeled(dir);
    const target = { profileId: "a", destinationRevision: "1" };
    const invoke = (input: object) => app.send({ command: "permissions", input });
    const list = () => invoke({ kind: "pending" });
    const get = () => invoke({ kind: "get", ...target });
    const name = "propose_permissions";
    const table = { schema: "public", table: "contacts", property: "always_ask", value: true };
    const changes = [table, { ...table, property: "personal_data", column: "email" }];
    const args = { target: billing.name, reason: "<message>", changes };
    const send = (extra: object = {}) =>
      app.client.callTool({ name, arguments: { ...args, ...extra } });
    expect((await send()).isError).toBe(true);
    expect(await app.grants()).toEqual([]);
    await call(app.client, propose, proposal);
    expect((await send()).isError).toBe(true);
    await app.answer("allow");
    for (const invalid of [
      { reason: "x".repeat(501) },
      { changes: Array(51).fill(table) },
      { changes: [table, table] },
      { changes: [table, { ...table, column: "x" }] },
      { agent: "me" },
    ])
      expect((await send(invalid)).isError).toBe(true);
    expect(await call(app.client, name, args)).toEqual({ ok: true });
    const [item] = await list();
    expect(item).toMatchObject({
      ...target,
      registrationId: app.registrationId,
      changes,
      reason: args.reason,
    });
    expect(await get()).toEqual({ revision: null, marks: [], hasMemory: false });
    const accept = { kind: "accept", ...target, id: item.id, revision: null };
    expect(await invoke({ ...accept, destinationRevision: "2" })).toBeNull();
    expect(await invoke({ ...accept, revision: randomUUID() })).toBeNull();
    expect((await invoke(accept)).marks).toEqual(changes);
    expect(await list()).toEqual([]);
    expect(await invoke(accept)).toBeNull();
    const clear = { ...table, column: "email", value: false };
    const save = { kind: "save", ...target, revision: (await get()).revision, changes: [clear] };
    const updated = await invoke(save);
    expect(updated.marks).toEqual([...changes, clear]);
    expect(await invoke(save)).toBeNull();
    await call(app.client, name, { ...args, changes: [{ ...clear, value: true }] });
    const reject = { kind: "reject", ...target, id: (await list())[0].id };
    expect(await invoke(reject)).toEqual({});
    expect(await get()).toEqual(updated);
    await call(app.client, name, { ...args, changes: [{ ...table, value: false }] });
    await app.answer("withdraw");
    expect(await list()).toEqual([]);
    await app.close();
    const again = await start(dir, [{ ...billing, name: "Renamed" }, warehouse]);
    expect(await again.send({ command: "permissions", input: { kind: "get", ...target } })).toEqual(
      updated,
    );
    await again.send({
      command: "setProfiles",
      profiles: [{ ...billing, destinationRevision: "2" }],
    });
    expect(
      await again.send({
        command: "permissions",
        input: { kind: "get", ...target, destinationRevision: "2" },
      }),
    ).toEqual({ revision: null, marks: [], hasMemory: false });
  });

  it("keeps table settings per destination through withdrawal, regrant and revocation, and drops them on a new revision", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const invoke = (input: object) => app.send({ command: "permissions", input });
    const get = (at = target) => invoke({ kind: "get", ...at });
    const empty = { revision: null, marks: [], hasMemory: false };
    await call(app.client, propose, proposal);
    expect(await app.answer("allow")).toEqual({});
    const change = { schema: "public", table: "contacts", property: "always_ask", value: true };
    const saved = await invoke({ kind: "save", ...target, revision: null, changes: [change] });
    expect(saved).toEqual({ revision: expect.any(String), marks: [change], hasMemory: false });
    const applied = { revision: saved.revision, marks: [change] };
    expect(await app.claim(billing)).toMatchObject(applied);
    expect(await app.answer("withdraw")).toEqual({});
    expect(await get()).toEqual(saved);
    await call(app.client, propose, { ...proposal, idempotency_key: "regrant" });
    expect(await app.answer("allow")).toEqual({});
    expect(await get()).toEqual(saved);
    expect(await app.claim(billing)).toMatchObject(applied);
    expect(
      app.ctx.db.prepare("SELECT profile_id, destination_revision FROM permissions").all(),
    ).toEqual([{ profile_id: "a", destination_revision: "1" }]);
    expect(await app.send({ command: "revoke", registrationId: app.registrationId })).toEqual({});
    expect(await get()).toEqual(saved);
    expect(
      await app.send({
        command: "setProfiles",
        profiles: [{ ...billing, destinationRevision: "2" }],
      }),
    ).toEqual({});
    expect(await get()).toBeNull();
    expect(await get({ ...target, destinationRevision: "2" })).toEqual(empty);
    expect(app.ctx.db.prepare("SELECT * FROM permissions").all()).toEqual([]);
    expect(await app.send({ command: "setProfiles", profiles: [billing] })).toEqual({});
    expect(await get()).toEqual(empty);
  });

  it("keeps a retried proposal pending only once for a grant", async () => {
    const app = await labeled();
    await call(app.client, propose, proposal);
    await app.answer("allow");
    const first = { schema: "public", table: "contacts", property: "always_ask", value: true };
    const second = { ...first, table: "orders" };
    const request = {
      target: billing.name,
      reason: "Ask before sharing contact details.",
      changes: [first, second],
    };
    const list = () => app.send({ command: "permissions", input: { kind: "pending" } });
    for (let i = 0; i < 2; i++) await call(app.client, "propose_permissions", request);
    const rows = await list();
    expect(rows).toHaveLength(1);
    const save = (revision: string | null, value: boolean) =>
      app.send({
        command: "permissions",
        input: {
          kind: "save",
          profileId: "a",
          destinationRevision: "1",
          revision,
          changes: [{ ...first, value }],
        },
      });
    const updated = await save(null, true);
    await save(updated.revision, false);
    await call(app.client, "propose_permissions", request);
    expect(await list()).toMatchObject([{ id: rows[0].id, changes: [second] }]);
    await app.send({
      command: "permissions",
      input: { kind: "reject", id: rows[0].id, profileId: "a", destinationRevision: "1" },
    });
    expect(await list()).toEqual([]);
  });

  it.each([true, false])("forgets overrides once the default matches them (%s)", async (value) => {
    const app = await labeled();
    const table = { schema: "public", table: "contacts", property: "always_ask" };
    const save = (revision: string | null, change: object) =>
      app.send({
        command: "permissions",
        input: {
          kind: "save",
          profileId: "a",
          destinationRevision: "1",
          revision,
          changes: [change],
        },
      });
    const initial = value ? null : (await save(null, { ...table, value: true })).revision;
    const column = await save(initial, { ...table, column: "email", value });
    const same = await save(column.revision, { ...table, value });
    const changed = await save(same.revision, { ...table, value: !value });
    expect(changed.marks).toEqual(value ? [] : [{ ...table, value: true }]);
  });

  it("reports the grant limit consistently while allowing a pending retry", async () => {
    const app = await labeled();
    await call(app.client, propose, proposal);
    await app.answer("allow");
    const name = "propose_permissions";
    const args = (table: string, value: boolean) => ({
      target: billing.name,
      reason: "Require individual approval.",
      changes: [{ schema: "public", table, property: "always_ask", value }],
    });
    for (const table of ["a", "b", "c", "d"])
      expect(await call(app.client, name, args(table, true))).toEqual({ ok: true });
    expect(await call(app.client, name, args("b", true))).toEqual({ ok: true });
    for (const value of [true, false])
      expect((await app.client.callTool({ name, arguments: args("e", value) })).isError).toBe(true);
  });

  it("expires a waiting proposal at its deadline, never showing it refused first", async () => {
    const app = await labeled();
    const { ctx, client } = app;
    const { requestId } = await call(client, propose, proposal);
    const deadline = ctx.now();
    const clock = vi.spyOn(ctx, "now").mockReturnValue(deadline);
    ctx.db.prepare("UPDATE requests SET expires_at = ? WHERE id = ?").run(deadline, requestId);
    // Listing the prompts drops each one that no live proposal waits on.
    expect(await app.grants()).toEqual([]);
    expect(await call(client, read, { request_id: requestId })).toMatchObject({ state: "expired" });
    clock.mockReturnValue(deadline + 1);
    expect(await call(client, read, { request_id: requestId })).toMatchObject({ state: "expired" });
  });

  it("shows a retry expired when a schema request prunes its prompt before the reply", async () => {
    const app = await labeled();
    const { ctx, client } = app;
    const { requestId } = await call(client, propose, proposal);
    const deadline = ctx.now() + 1;
    const clock = vi.spyOn(ctx, "now").mockReturnValue(deadline - 1);
    ctx.db.prepare("UPDATE requests SET expires_at = ? WHERE id = ?").run(deadline, requestId);
    const original = requests.submit;
    vi.spyOn(requests, "submit").mockImplementationOnce((store, input) => {
      const result = original(store, input);
      // The deadline passes and a schema request binds the target before the reply goes out.
      queueMicrotask(() => {
        clock.mockReturnValue(deadline);
        requestMetadata(ctx, input.sessionId, app.registrationId, billing.name);
      });
      return result;
    });
    expect(await call(client, propose, proposal)).toMatchObject({ requestId, state: "expired" });
    expect(await call(client, read, { request_id: requestId })).toMatchObject({ state: "expired" });
  });

  it("expires overdue work before a revoked access refuses what was still live", async () => {
    const app = await labeled();
    const { ctx, client } = app;
    const overdue = await call(client, propose, proposal);
    const live = await call(client, propose, { ...proposal, idempotency_key: "live" });
    const now = ctx.now();
    vi.spyOn(ctx, "now").mockReturnValue(now);
    ctx.db.prepare("UPDATE requests SET expires_at = ? WHERE id = ?").run(now, overdue.requestId);
    app.accesses.revoke(app.registrationId);
    expect(get(ctx, overdue.requestId)?.state).toBe("expired");
    expect(get(ctx, live.requestId)?.state).toBe("rejected");
  });

  it("ends a review lease by the proposal's expiry after a withdrawal, not a failure", async () => {
    const app = await labeled();
    const { ctx, client, send } = app;
    const now = ctx.now();
    const clock = vi.spyOn(ctx, "now").mockReturnValue(now);
    const act = (action: object) => send({ command: "review", action });
    let allowed = false;
    // An approved read whose proposal expires one second from now, with the approval's window.
    const approved = async (key: string) => {
      clock.mockReturnValue(now);
      const { requestId } = await call(client, propose, { ...proposal, idempotency_key: key });
      ctx.db.prepare("UPDATE requests SET expires_at = ? WHERE id = ?").run(now + 1000, requestId);
      if (!allowed) await app.answer("allow");
      allowed = true;
      const card = await app.claim(billing);
      expect(card).toMatchObject({ requestId, leaseExpiresAt: now + 1000 });
      const { leaseId, generation, registrationId, sql, profileId, destinationRevision } = card;
      const { bound } = await act({
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId,
        destinationRevision,
        source: "human",
        kind: "approve",
      });
      expect(get(ctx, requestId)?.leaseExpiresAt).toBe(now + 30_000);
      return { requestId, bound };
    };
    const early = await approved("early");
    expect(await act({ ...early.bound, kind: "withdraw" })).toEqual({});
    expect(get(ctx, early.requestId)).toMatchObject({
      state: "leased",
      leaseExpiresAt: now + 1000,
    });
    clock.mockReturnValue(now + 1001);
    expect(await call(client, read, { request_id: early.requestId })).toMatchObject({
      state: "expired",
    });
    const late = await approved("late");
    clock.mockReturnValue(now + 2000);
    expect(await act({ ...late.bound, kind: "withdraw" })).toEqual({});
    expect(get(ctx, late.requestId)?.state).toBe("expired");
    const failed = await approved("failed");
    clock.mockReturnValue(now + 2000);
    const outcome = { status: "failed", error: "Stop requested" };
    expect(await act({ ...failed.bound, kind: "resolve", outcome })).toEqual({});
    expect(get(ctx, failed.requestId)?.state).toBe("failed");
    // Once access is gone, the agent reads a refusal, and a withdrawn attempt stays refused,
    // even when the approval's lease lapses while the withdrawal runs.
    const unheld = await approved("unheld");
    clock.mockReturnValue(now + 15_000);
    expect(await send({ command: "maintain", leases: [] })).not.toBeNull();
    clock.mockReturnValue(now + 29_999);
    await app.answer("withdraw");
    const refused = { state: "rejected" };
    expect(await call(client, read, { request_id: unheld.requestId })).toMatchObject(refused);
    const original = requests.withdrawExecution;
    vi.spyOn(requests, "withdrawExecution").mockImplementationOnce((...args) => {
      original(...args);
      clock.mockReturnValue(now + 30_001);
    });
    expect(await act({ ...unheld.bound, kind: "withdraw" })).toEqual({});
    expect(get(ctx, unheld.requestId)?.state).toBe("rejected");
    expect(await call(client, read, { request_id: unheld.requestId })).toMatchObject(refused);
  });

  it("binds automatic decisions to future proposals, grants, the original read and the active model", async () => {
    const app = await labeled();
    const revision = randomUUID(),
      activation = randomUUID(),
      key = randomUUID();
    const model = {
      model: jevId,
      key,
      thresholds: Object.fromEntries(concerns.map((id) => [id, 0.2])),
      policy,
      revision,
    };
    const target = { profileId: "a", destinationRevision: "1" };
    const mode = { command: "autoMode", ...target, activation, revision };
    const sql = "SELECT status FROM lab.orders WHERE id=42 /* private */";
    let score = 0.1,
      status = 200;
    const bodies: string[] = [];
    const fake = httpServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(body);
      res.writeHead(status);
      res.end(
        JSON.stringify({
          model: jevId,
          answers: Object.fromEntries(concerns.map((id) => [id, { type: "noul", noul: score }])),
        }),
      );
    });
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    const { port } = fake.address() as AddressInfo;
    cleanup.push(() => {
      fake.closeAllConnections();
      return new Promise<void>((resolve) => fake.close(() => resolve()));
    });
    const request = fetch;
    vi.stubGlobal("fetch", (_: unknown, options: RequestInit) =>
      request(`http://127.0.0.1:${port}/`, options),
    );
    const submit = (client: Client, text = sql) =>
      call(client, propose, { ...proposal, sql: text, idempotency_key: randomUUID() });
    const claim = () => app.send({ command: "claim", ...target, model });
    const act = (action: object) => app.send({ command: "review", action });
    await submit(app.client);
    await app.answer("allow");
    expect(await app.send(mode)).toEqual({});
    expect((await claim()).automatic).toBeUndefined();
    const next = await connect(app, app.accesses.register().secret);
    await next.client.callTool(label);
    await submit(next.client);
    expect(await claim()).toBeNull();
    await app.answer("allow", (await app.grants()).find((g) => !g.allowed)!.generation);
    const check = async (text = sql) => {
      const { requestId, leaseId, generation, registrationId, automatic, planned } = await claim();
      expect(automatic).toEqual({ revision, activation });
      expect(planned).toEqual({ model: "jev-1.16.0", name: "TypeSafe Jev" });
      const evaluation = {
        requestId,
        leaseId,
        generation,
        registrationId,
        ...target,
        sql: text,
        kind: "evaluate",
        source: "human",
      };
      expect(await act({ ...evaluation, sql: `${text} ` })).toBeNull();
      expect(await act(evaluation)).toEqual({ started: true, automatic: true });
      expect(await act(evaluation)).toBeNull();
      const leases = [{ requestId, leaseId, attemptId: null }];
      await vi.waitFor(async () =>
        expect((await app.send({ command: "maintain", leases })).reviews).toHaveLength(1),
      );
      return {
        requestId,
        leaseId,
        generation,
        registrationId,
        ...target,
        sql: text,
        kind: "auto",
        source: "automatic",
      };
    };
    const first = await check();
    for (const action of [
      first,
      { ...first, source: "human", kind: "evaluate" },
      { ...first, source: "human", kind: "reject" },
    ]) {
      expect(await act({ ...action, withoutAutoStop: true })).toBeNull();
    }
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]).state).toEqual({
      sql: "SELECT status FROM lab . orders WHERE id = $1",
    });
    expect(bodies[0]).not.toContain("Check invoices");
    for (const change of [
      { sql: `${sql} ` },
      { registrationId: randomUUID() },
      { generation: randomUUID() },
      { destinationRevision: "2" },
      { leaseId: "stale" },
    ]) {
      expect(await act({ ...first, ...change })).toBeNull();
    }
    const { bound } = await act(first);
    const dispatch = { ...bound, kind: "dispatch" };
    expect(await act({ ...dispatch, source: "human" })).toBeNull();
    expect(await act(dispatch)).toMatchObject({ attemptId: bound.attemptId });
    expect(await act(dispatch)).toBeNull();
    expect(
      await act({
        ...bound,
        kind: "resolve",
        outcome: { status: "approved", rows: [], fields: [], rowCount: 0, truncated: false },
      }),
    ).toEqual({});
    expect(get(app.ctx, first.requestId)?.policy).toMatchObject({
      sensitivity: {
        marks: [],
        check: { model: jevId, name: "TypeSafe Jev", policy, concerns: [] },
      },
      approval: {
        source: "automatic",
        decision: {
          model: jevId,
          policy,
          thresholds: model.thresholds,
          sqlDigest: createHash("sha256").update(sql).digest("hex"),
        },
      },
    });
    expect(JSON.stringify(get(app.ctx, first.requestId)?.policy)).not.toContain(key);
    for (const text of [
      "SELECT * FROM lab.orders",
      "SELECT status FROM lab.orders",
      "SELECT a.status FROM lab.orders a JOIN lab.orders b ON a.id=b.id",
      "SELECT count(*) FROM lab.orders",
    ]) {
      await submit(app.client, text);
      const approved = await act(await check(text));
      expect(approved.bound).toMatchObject({ access: "read", sql: text });
      expect(approved.routineCheck).toBeInstanceOf(Array);
    }
    // Neither a change, a locking read nor an unparsed statement reaches the model or Auto mode.
    for (const [text, verdict] of [
      ["DELETE FROM lab.orders", "destructive"],
      ["SELECT status FROM lab.orders FOR UPDATE", "write"],
      ["SELEKT status FROM lab.orders", "unknown"],
    ]) {
      await submit(app.client, text);
      const claimed = await claim();
      expect(claimed).toMatchObject({ sql: text, verdict });
      expect(claimed.automatic).toBeUndefined();
      expect(claimed.planned).toBeUndefined();
      const { requestId, leaseId, generation, registrationId } = claimed;
      const action = { requestId, leaseId, generation, registrationId, ...target, sql: text };
      expect(await act({ ...action, kind: "evaluate", source: "human" })).toBeNull();
      expect(await act({ ...action, kind: "auto", source: "automatic" })).toBeNull();
      expect(await act({ ...action, kind: "reject", source: "human" })).toEqual({});
    }
    const unknown = 'SELECT id FROM lab.orders WHERE status = "Dupont"';
    await submit(app.client, unknown);
    expect((await act(await check(unknown))).bound.sql).toEqual(unknown);
    expect(bodies).toHaveLength(6);
    expect(bodies.at(-1)).toContain("Dupont");
    const literal = "SELECT email FROM lab.orders WHERE status='a;b'";
    await submit(app.client, literal);
    expect((await act(await check(literal))).bound.sql).toEqual(literal);
    expect(bodies.at(-1)).not.toContain("a;b");
    await submit(app.client);
    const taken = await check();
    const person = { ...taken, source: "human" };
    expect(await act({ ...person, kind: "takeOver" })).toEqual({});
    expect(await act(taken)).toBeNull();
    const run = await act({ ...person, kind: "approve" });
    expect(run.bound.source).toBe("human");
    expect(await act({ ...person, kind: "takeOver" })).toBeNull();
    await act({ ...run.bound, kind: "dispatch" });
    await act({
      ...run.bound,
      kind: "resolve",
      outcome: { status: "approved", rows: [], fields: [], rowCount: 0, truncated: false },
    });
    expect(exportReader(app.ctx, target)(taken.requestId).approval).toEqual({
      source: "human",
    });
    score = 0.2;
    await submit(app.client);
    expect(await act(await check())).toBeNull();
    score = 0.1;
    status = 503;
    await submit(app.client);
    expect(await act(await check())).toBeNull();
    status = 200;
    const permission = (input: object) =>
      app.send({ command: "permissions", input: { ...target, ...input } });
    const table = { schema: "lab", table: "orders" };
    const column = { ...table, column: "status" };
    const mark = { ...table, property: "client_data", value: true };
    const always = { ...column, column: "id" };
    let saved = await permission({
      kind: "save",
      revision: null,
      changes: [mark, { ...always, property: "always_ask", value: true }],
    });
    for (const scenario of ["no hold", "stale hold", "other lease", "first", "second", "third"]) {
      await submit(app.client);
      const automatic = await check();
      const { bound } = await act(automatic);
      expect(
        await act({ ...bound, kind: "withdraw", permissionHold: scenario !== "no hold" }),
      ).toEqual({});
      if (scenario === "other lease")
        app.ctx.db
          .prepare(
            "UPDATE requests SET policy_json=json_set(policy_json,'$.permissionHold',?) WHERE id=?",
          )
          .run(randomUUID(), automatic.requestId);
      const heldRevision = scenario === "stale hold" ? randomUUID() : saved.revision;
      if (scenario === "third") {
        expect(await permission({ kind: "memory" })).toMatchObject([{ count: 2 }]);
        saved = await permission({
          kind: "save",
          revision: saved.revision,
          changes: [{ ...mark, table: "other" }],
        });
      }
      const approval = {
        ...automatic,
        source: "human",
        kind: "approve",
        marks: ["client_data"],
        check: { model: jevId, concerns: [] },
        withoutAutoStop: true,
        observation: { revision: saved.revision, heldRevision, columns: [column, column, always] },
      };
      const human = await act(approval);
      expect(human.bound.source).toBe("human");
      expect(get(app.ctx, approval.requestId)?.policy).toMatchObject({
        approval: { source: "human", withoutAutoStop: true },
        sensitivity: {
          marks: ["client_data"],
          check: { model: jevId, name: "TypeSafe Jev", policy, concerns: [] },
        },
      });
      expect(await act(approval)).toBeNull();
      if (scenario !== "first" && scenario !== "second")
        expect(await permission({ kind: "memory" })).toEqual([]);
    }
    const [item] = await app.send({ command: "permissions", input: { kind: "pending" } });
    expect(item).toMatchObject({
      remember: true,
      changes: [{ ...mark, column: "status", value: false }],
    });
    expect(saved.hasMemory).toBe(true);
    expect(await permission({ kind: "get" })).toEqual({ ...saved, hasMemory: false });
    // Older builds can edit permissions without clearing this pending row.
    const overwrite = app.ctx.db.prepare("UPDATE permissions SET marks=? WHERE revision=?");
    for (const marks of [[], [mark, { ...column, property: "always_ask", value: true }]]) {
      expect(overwrite.run(JSON.stringify(marks), saved.revision).changes).toBe(1);
      expect(
        await permission({ kind: "accept", id: item.id, revision: saved.revision }),
      ).toBeNull();
    }
    overwrite.run(JSON.stringify(saved.marks), saved.revision);
    const accepted = await permission({ kind: "accept", id: item.id, revision: saved.revision });
    const [{ from, ...applied }] = item.changes;
    expect(from).toBe("yes");
    expect(accepted.marks).toEqual([...saved.marks, applied]);
    expect(await app.send({ command: "permissions", input: { kind: "pending" } })).toEqual([]);
    await submit(app.client);
    const corrected = await check();
    const edited = await permission({
      kind: "correct",
      requestId: corrected.requestId,
      leaseId: corrected.leaseId,
      revision: accepted.revision,
      changes: [{ ...column, property: "personal_data", value: true }],
    });
    expect(edited.marks).toContainEqual({ ...column, property: "personal_data", value: true });
    expect(await act(corrected)).toBeNull();
    expect(get(app.ctx, corrected.requestId)?.state).toBe("leased");
    const manual = await act({ ...corrected, source: "human", kind: "approve" });
    expect(manual.bound.source).toBe("human");
    expect(await act({ ...manual.bound, source: "automatic", kind: "dispatch" })).toBeNull();
    expect(await act({ ...manual.bound, kind: "dispatch" })).toMatchObject({
      attemptId: manual.bound.attemptId,
    });
    for (const change of ["disable", "model", "policy", "permissions", "grant"]) {
      await app.send(mode);
      await submit(app.client);
      const action = await check();
      const { bound } = await act(action);
      if (change === "grant") await app.answer("withdraw", action.generation);
      else if (change === "permissions")
        expect(
          await app.send({
            command: "permissions",
            input: {
              kind: "save",
              ...target,
              revision: edited.revision,
              changes: [{ schema: "lab", table: "orders", property: "always_ask", value: true }],
            },
          }),
        ).toHaveProperty("revision");
      else if (change === "policy")
        app.ctx.db
          .prepare(
            "UPDATE requests SET policy_json=json_set(policy_json,'$.approval.decision.policy','stale') WHERE id=?",
          )
          .run(action.requestId);
      else if (change === "model") await app.send({ command: "model", input: { kind: "clear" } });
      else await app.send({ ...mode, activation: null });
      expect(await act({ ...bound, kind: "dispatch" })).toBeNull();
      expect(await act({ ...bound, kind: "withdraw" })).toEqual({});
      if (change !== "grant") expect(get(app.ctx, action.requestId)?.state).toBe("leased");
    }
  });

  it("keeps a person's No whatever its table says, and never takes one from an agent", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const invoke = (input: object) =>
      app.send({ command: "permissions", input: { ...target, ...input } });
    const saved = () => invoke({ kind: "get" });
    const save = async (...changes: object[]) =>
      invoke({ kind: "save", revision: (await saved()).revision, changes });
    const table = { schema: "public", table: "members", property: "client_data" };
    const column = { ...table, column: "company_left" };
    const no = { ...column, value: false, excluded: true };
    await call(app.client, propose, proposal);
    await app.answer("allow");
    for (const invalid of [
      { ...table, value: false, excluded: true },
      { ...no, value: true },
      { ...no, property: "always_ask" },
      { ...no, excluded: false },
    ])
      expect(await save(invalid)).toBeNull();
    expect((await saved()).revision).toBeNull();
    // Off means nothing on a column without a mark. A No stays.
    expect((await save({ ...column, value: false })).marks).toEqual([]);
    expect((await save(no)).marks).toEqual([no]);
    const marked = { ...table, value: true };
    expect((await save(marked)).marks).toEqual([no, marked]);
    expect((await save({ ...table, value: false })).marks).toEqual([no]);
    const agent = (changes: object[]) =>
      app.client.callTool({
        name: "propose_permissions",
        arguments: { target: billing.name, reason: "Reads need it", changes },
      });
    const pending = () => app.send({ command: "permissions", input: { kind: "pending" } });
    expect((await agent([no])).isError).toBe(true);
    // Off asks for less than the person already said, so there is nothing to review.
    expect((await agent([{ ...column, value: false }])).isError).toBeFalsy();
    expect(await pending()).toEqual([]);
    await agent([{ ...column, value: true }]);
    const [item] = await pending();
    expect(item.changes).toEqual([{ ...column, value: true, from: "no" }]);
    const accept = { kind: "accept", id: item.id, revision: item.revision };
    expect((await invoke(accept)).marks).toEqual([{ ...column, value: true }]);
    // An agent can still ask to hand a marked column back to the model.
    await save(marked);
    await agent([{ ...column, value: false }]);
    expect((await pending())[0].changes).toEqual([{ ...column, value: false, from: "yes" }]);
    // A No the person sets meanwhile already covers it.
    expect((await save(no)).marks).toEqual([marked, no]);
    expect(await pending()).toEqual([]);
  });

  it("leaves an exception saved before No existed to the model through later edits", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const table = { schema: "public", table: "members", property: "client_data", value: true };
    const legacy = { ...table, column: "company_left", value: false };
    const revision = randomUUID();
    app.ctx.db
      .prepare(
        "INSERT INTO permissions(profile_id,destination_revision,revision,marks) VALUES('a','1',?,?)",
      )
      .run(revision, JSON.stringify([table, legacy]));
    const other = { ...table, column: "company_name", value: false, excluded: true };
    const save = (from: string, ...changes: object[]) =>
      app.send({
        command: "permissions",
        input: { kind: "save", ...target, revision: from, changes },
      });
    const saved = await save(revision, other);
    expect(saved.marks).toEqual([table, legacy, other]);
    // Yes on a marked table is the table's own mark again.
    const back = await save(saved.revision, { ...legacy, value: true }, { ...other, column: "x" });
    expect(back.marks).toEqual([table, other, { ...other, column: "x" }]);
    expect((await save(back.revision, { ...table, value: false })).marks).toEqual([
      other,
      { ...other, column: "x" },
    ]);
  });

  it("ties a check that skipped a question to the settings that allowed it", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const revision = randomUUID();
    const thresholds = Object.fromEntries(concerns.map((id) => [id, 0.2]));
    const model = { model: jevId, key: randomUUID(), revision, policy, thresholds };
    const asked: string[][] = [];
    vi.stubGlobal("fetch", async (_: unknown, options: RequestInit) => {
      const ids = Object.keys(JSON.parse(String(options.body)).questions);
      asked.push(ids);
      const answers = Object.fromEntries(ids.map((id) => [id, { type: "noul", noul: 0.1 }]));
      return Response.json({ model: jevId, answers });
    });
    const sql = "SELECT company_left FROM members";
    const column = { schema: "public", table: "members", column: "company_left" };
    const no = { ...column, property: "client_data", value: false, excluded: true };
    const permission = (input: object) =>
      app.send({ command: "permissions", input: { ...target, ...input } });
    let current: string | null = null;
    const save = async (change: object) => {
      const next = await permission({ kind: "save", revision: current, changes: [change] });
      current = next.revision;
    };
    const act = (action: object) => app.send({ command: "review", action });
    const start = async () => {
      await call(app.client, propose, { ...proposal, sql, idempotency_key: randomUUID() });
      const row = await app.send({ command: "claim", ...target, model });
      const { requestId, leaseId, generation, registrationId } = row;
      const read = { requestId, leaseId, generation, registrationId, ...target, sql };
      return { row, read, human: { ...read, source: "human" } };
    };
    await call(app.client, propose, { ...proposal, idempotency_key: "first" });
    await app.answer("allow");
    await app.claim(billing);
    const activation = randomUUID();
    await app.send({ command: "autoMode", ...target, activation, revision });
    const places = [{ at: 7, property: "client_data" }];
    const check = async () => {
      const { row, read, human } = await start();
      expect(row.automatic).toEqual({ activation, revision });
      expect(row.revision).toBe(current);
      const evaluate = { ...human, kind: "evaluate", exempt: { revision: current, places } };
      for (const exempt of [
        { revision: randomUUID(), places },
        { revision: current, places: [{ at: 7, property: "always_ask" }] },
        { revision: current, places: [{ at: -1, property: "client_data" }] },
      ])
        expect(await act({ ...evaluate, exempt })).toBeNull();
      expect(await act(evaluate)).toEqual({ started: true, automatic: true });
      const leases = [{ requestId: read.requestId, leaseId: read.leaseId, attemptId: null }];
      await vi.waitFor(async () =>
        expect((await app.send({ command: "maintain", leases })).reviews).toMatchObject([
          { concerns: [] },
        ]),
      );
      return { ...read, kind: "auto", source: "automatic" };
    };
    await save(no);
    const first = await check();
    expect(asked).toEqual([concerns.filter((id) => id !== "company")]);
    const run = await act(first);
    // The driver has to find the same names again before anything runs.
    expect(run.exempt).toEqual(places);
    expect(run.marks).toEqual([no]);
    expect(get(app.ctx, first.requestId)?.policy).toMatchObject({
      approval: { decision: { settled: ["company"], exempt: { revision: current, places } } },
    });
    await save({ ...no, column: "company_name" });
    expect(await act({ ...run.bound, kind: "dispatch" })).toBeNull();
    // Putting the same choice back does not bring the answer back.
    const second = await check();
    await save({ ...column, property: "client_data", value: false });
    await save(no);
    expect(await act(second)).toBeNull();
    expect(get(app.ctx, second.requestId)?.state).toBe("leased");
    expect(await act({ ...second, source: "human", kind: "approve" })).toHaveProperty("bound");
  });

  it("suggests Ask the model after three approvals of reads held before any model", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const revision = randomUUID();
    const model = { model: jevId, key: randomUUID(), revision, policy, thresholds: null };
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const sql = "SELECT company_left FROM members";
    const column = { schema: "public", table: "members", column: "company_left" };
    const permission = (input: object) =>
      app.send({ command: "permissions", input: { ...target, ...input } });
    const act = (action: object) => app.send({ command: "review", action });
    await call(app.client, propose, { ...proposal, idempotency_key: "first" });
    await app.answer("allow");
    await app.claim(billing);
    const mark = { ...column, property: "client_data", value: true };
    const off = { ...mark, value: false };
    let saved = await permission({ kind: "save", revision: null, changes: [mark] });
    const auto = { command: "autoMode", ...target, revision };
    const pending = () => app.send({ command: "permissions", input: { kind: "pending" } });
    const count = async () => (await permission({ kind: "memory" }))[0]?.count ?? 0;
    for (const [scenario, counted] of [
      ["manual", 0],
      ["stale", 0],
      ["corrected", 0],
      ["corrected after the hold", 0],
      ["held", 1],
      ["held", 2],
      ["held", 0],
    ] as const) {
      expect(await pending()).toEqual([]);
      await app.send({ ...auto, activation: scenario === "manual" ? null : randomUUID() });
      await call(app.client, propose, { ...proposal, sql, idempotency_key: randomUUID() });
      const row = await app.send({ command: "claim", ...target, model });
      const { requestId, leaseId, generation, registrationId } = row;
      const human = {
        ...{ requestId, leaseId, generation, registrationId, ...target, sql },
        source: "human",
      };
      // The person changes the answer from the card, then takes it back.
      const correct = async () => {
        for (const change of [off, mark]) {
          const correction = { kind: "correct", requestId, leaseId, changes: [change] };
          saved = await permission({ ...correction, revision: saved.revision });
        }
        expect(saved.marks).toEqual([mark]);
      };
      if (scenario === "corrected") await correct();
      const hold = { ...human, kind: "hold", revision: saved.revision };
      expect(await act({ ...hold, revision: randomUUID() })).toBeNull();
      const held = scenario !== "manual" && scenario !== "corrected";
      expect(await act(hold), scenario).toEqual({ held });
      // The check is over, so nothing keeps the person waiting for it.
      expect(await act({ ...human, kind: "evaluate" })).toBeNull();
      expect(await act({ ...human, kind: "auto", source: "automatic" })).toBeNull();
      const heldRevision = scenario === "stale" ? randomUUID() : saved.revision;
      if (scenario === "corrected after the hold") await correct();
      const observation = { revision: saved.revision, heldRevision, columns: [column] };
      expect(await act({ ...human, kind: "approve", observation })).toHaveProperty("bound");
      expect(await count(), scenario).toBe(counted);
    }
    // Only the person applies the suggestion. It gives the column back to the model.
    const [item] = await pending();
    expect(item).toMatchObject({ remember: true, changes: [off] });
    expect(item.changes[0]).not.toHaveProperty("excluded");
    expect((await permission({ kind: "get" })).marks).toEqual([mark]);
    const accepted = await permission({ kind: "accept", id: item.id, revision: saved.revision });
    expect(accepted.marks).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("does not repeat a paid check after reattachment and cancels it on disconnect", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const revision = randomUUID();
    const model = { model: jevId, key: randomUUID(), revision, policy, thresholds: null };
    const claim = async () => {
      const row = await app.send({ command: "claim", ...target, model });
      const { requestId, leaseId, generation, registrationId, sql } = row;
      const reply = await app.send({
        command: "review",
        action: {
          kind: "evaluate",
          source: "human",
          requestId,
          leaseId,
          generation,
          registrationId,
          sql,
          ...target,
        },
      });
      expect(reply).toEqual(row.planned ? { started: true, automatic: !!row.automatic } : null);
      return row;
    };
    const sql = "SELECT status FROM lab.orders LIMIT 1";
    const submit = () =>
      call(app.client, propose, { ...proposal, sql, idempotency_key: randomUUID() });
    const requests: AbortSignal[] = [];
    const fake = httpServer(() => {});
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    const { port } = fake.address() as AddressInfo;
    cleanup.push(() => {
      fake.closeAllConnections();
      return new Promise<void>((resolve) => fake.close(() => resolve()));
    });
    const request = fetch;
    vi.stubGlobal("fetch", (_: unknown, options: RequestInit) => {
      requests.push(options.signal!);
      return request(`http://127.0.0.1:${port}/`, options);
    });
    await app.send({ command: "autoMode", ...target, revision, activation: randomUUID() });
    await submit();
    await app.answer("allow");
    const first = await claim();
    expect(first.automatic).toBeDefined();
    expect(requests).toHaveLength(1);
    vi.spyOn(app.ctx, "now").mockReturnValue(app.ctx.now() + 31_000);
    expect(await app.send({ command: "attach", profiles: [billing] })).not.toBeNull();
    expect(requests[0].aborted).toBe(true);
    const recovered = await claim();
    expect(recovered.requestId).toBe(first.requestId);
    expect(recovered.automatic).toBeUndefined();
    expect(requests).toHaveLength(1);
    await app.send({ command: "autoMode", ...target, revision, activation: null });
    await submit();
    await claim();
    expect(requests[1].aborted).toBe(false);
    for (const activation of [randomUUID(), null]) {
      expect(await app.send({ command: "autoMode", ...target, revision, activation })).toEqual({});
      expect(requests[1].aborted).toBe(false);
    }
    expect(await app.send({ command: "opening", ...target, end: "cancelled" })).toEqual({});
    expect(requests[1].aborted).toBe(true);
  });

  it("does not consume a manual check for an obsolete policy", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const model = {
      model: jevId,
      key: randomUUID(),
      revision: randomUUID(),
      policy,
      thresholds: null,
    };
    const claim = { command: "claim", ...target, model };
    await call(app.client, propose, proposal);
    await app.answer("allow");
    const stale = await app.send({ ...claim, model: { ...model, policy: "old" } });
    expect(stale.planned).toBeUndefined();
    vi.spyOn(app.ctx, "now").mockReturnValue(app.ctx.now() + 31_000);
    expect(await app.send({ command: "attach", profiles: [billing] })).not.toBeNull();
    expect(await app.send(claim)).toMatchObject({
      requestId: stale.requestId,
      planned: { model: model.model },
    });
  });

  it("does not restart an interrupted setup for an old ticket after reattach", async () => {
    const dir = root();
    const app = await labeled(dir);
    const opening = { command: "opening", profileId: "a", destinationRevision: "1" };
    const first = await call(app.client, propose, proposal);
    await app.answer("allow");
    expect((await app.send(opening)).pending[0].id).toBe(first.requestId);
    vi.spyOn(app.ctx, "now").mockReturnValue(app.ctx.now() + 31_000);
    expect(await app.send({ command: "attach", profiles: [billing] })).not.toBeNull();
    expect((await app.send(opening)).pending[0].id).toBe(first.requestId);
    const claim = { command: "claim", profileId: "a", destinationRevision: "1", opened: true };
    expect((await app.send(claim))?.requestId).toBe(first.requestId);
    const late = await call(app.client, propose, { ...proposal, idempotency_key: "after-ready" });
    expect((await app.send(claim))?.requestId).toBe(late.requestId);
    const second = await call(app.client, propose, { ...proposal, idempotency_key: "fresh" });
    app.peer.end();
    await vi.waitFor(() => expect(app.ctx.db.open).toBe(false));
    const next = await start(dir, [billing]);
    expect(get(next.ctx, first.requestId)?.state).toBe("failed");
    expect(get(next.ctx, late.requestId)?.state).toBe("failed");
    expect((await next.send(opening)).pending.map((r: { id: string }) => r.id)).toEqual([
      second.requestId,
    ]);
  });

  it.each(["cancel", "timeout", "sweep", "reattach", "rename", "close"])(
    "distinguishes metadata %s across the last refresh before the deadline",
    async (reason) => {
      const app = await start(root(), [billing]);
      const { registrationId, secret } = app.accesses.register();
      const { client, sessionId } = await connect(app, secret);
      const { ctx } = app;
      const clock = vi.spyOn(ctx, "now").mockReturnValue(ctx.now());
      const id = requestMetadata(ctx, sessionId, registrationId, billing.name);
      await app.answer("allow");
      const grant = async () => (await app.send({ command: "grants" })).grants[0];
      const { metadataUntil } = await grant();
      expect(metadataUntil).toBe(ctx.now() + 25_000);
      clock.mockReturnValue(metadataUntil + (reason === "cancel" ? -100 : 100));
      if (reason === "reattach") {
        clock.mockReturnValue(metadataUntil + 6000);
        expect(await app.send({ command: "attach", profiles: [billing] })).not.toBeNull();
      } else if (reason === "rename") {
        expect(
          await app.send({ command: "setProfiles", profiles: [{ ...billing, name: "Ledger" }] }),
        ).toEqual({});
      } else if (reason === "close") {
        await client.close();
        await vi.waitFor(() =>
          expect(ctx.db.prepare("SELECT id FROM metadata").get()).toBeUndefined(),
        );
      } else if (reason !== "sweep") forget(ctx, id);
      clock.mockReturnValue(ctx.now() + 300);
      expect(await grant()).toMatchObject({
        metadataUntil: null,
        metadataExpired: reason === "cancel" ? null : metadataUntil,
      });
    },
  );

  it("keeps an opening unleased and settles only its live unsent waiters", async () => {
    const app = await labeled();
    const { client, send } = app;
    const opening = { command: "opening", profileId: "a", destinationRevision: "1" };
    const first = await call(client, propose, proposal);
    expect(await send(opening)).toEqual({ pending: [], metadata: false });
    await app.answer("allow");
    const second = await call(client, propose, { ...proposal, idempotency_key: "second" });
    const info = client.callTool({
      name: "get_connection_info",
      arguments: { target: billing.name },
    });
    await vi.waitFor(async () => expect((await send(opening)).metadata).toBe(true));
    const { pending } = await send(opening);
    expect(pending).toHaveLength(2);
    expect(JSON.stringify(pending)).not.toContain(proposal.sql);
    expect(get(app.ctx, first.requestId)?.leaseId).toBeNull();
    await call(client, cancel, { request_id: first.requestId });
    await send({ ...opening, destinationRevision: "2", end: "failed" });
    expect((await send(opening)).pending).toHaveLength(1);
    await send({ ...opening, end: "failed" });
    expect((await info).isError).toBe(true);
    expect(get(app.ctx, first.requestId)?.state).toBe("cancelled");
    expect((await call(client, read, { request_id: second.requestId })).terminal).toEqual({
      status: "failed",
      error: "The connection failed. The request was not sent.",
    });
    expect((await call(client, propose, proposal)).state).toBe("cancelled");
    expect(await send(opening)).toEqual({ pending: [], metadata: false });
    const fresh = await call(client, propose, { ...proposal, idempotency_key: "fresh" });
    await send({ ...opening, end: "cancelled" });
    expect(get(app.ctx, fresh.requestId)?.state).toBe("cancelled");
    expect(await app.claim(billing)).toBeNull();
  });

  it("closes admission before committing refusals and only then disconnects live sessions", async () => {
    const dir = root();
    const app = await labeled(dir);
    const { ctx, client, sessions, registrationId, send } = app;
    const { requestId } = await call(client, propose, proposal);
    await app.answer("allow");
    await app.claim(billing);
    const { requestId: waiting } = await call(client, propose, {
      ...proposal,
      idempotency_key: "next",
    });
    let attempts = 0;
    const arrive = () => sessions.open(InMemoryTransport.createLinkedPair()[0], registrationId);
    ctx.db.function("arrive", () => {
      expect(arrive()).toBeUndefined();
      attempts++;
      return 0;
    });
    ctx.db.exec(`CREATE TEMP TRIGGER arrival BEFORE UPDATE OF state ON requests
      WHEN NEW.state='rejected' BEGIN SELECT arrive(); END;
      CREATE TEMP TRIGGER rollback AFTER UPDATE OF state ON requests
      WHEN NEW.state='rejected' BEGIN SELECT RAISE(ABORT,'transaction failed'); END;`);
    expect(await send({ command: "drain" })).toBeNull();
    expect(get(ctx, requestId)?.state).toBe("leased");
    expect(get(ctx, waiting)?.state).toBe("pending");
    expect((await call(client, propose, proposal)).requestId).toBe(requestId);
    ctx.db.exec("DROP TRIGGER rollback");
    const disconnect = sessions.disconnect.bind(sessions);
    vi.spyOn(sessions, "disconnect").mockImplementationOnce(async () => {
      expect(ctx.db.inTransaction).toBe(false);
      expect(get(ctx, requestId)?.state).toBe("rejected");
      expect(arrive()).toBeUndefined();
      await disconnect();
    });
    expect(await send({ command: "drain" })).toEqual({ drained: true });
    expect(attempts).toBe(3);
    expect(await send({ command: "maintain", leases: [] })).toBeNull();
    expect(arrive()).toBeUndefined();
    await app.close();
    const again = await start(dir, [billing]);
    expect(get(again.ctx, waiting)?.state).toBe("rejected");
    expect(get(again.ctx, requestId)).toMatchObject({
      state: "rejected",
      result: { reason: "Database unavailable.", gatekeeperWarnings: ["Database unavailable."] },
    });
    expect((await again.grants())[0].allowed).toBe(1);
  });

  it("tells the host of what others change, once until it asks, and never of its own writes", async () => {
    const app = await labeled();
    const { client, send, told } = app;
    const quiet = () => send({ command: "list" });
    await quiet();
    told.count = 0;
    await call(client, propose, proposal);
    await call(client, propose, { ...proposal, idempotency_key: "next" });
    await quiet();
    expect(told.count).toBe(1);
    // Everything here writes rows, and the host asked for all of it.
    await app.answer("allow");
    const { requestId, leaseId } = await app.claim(billing);
    const leases = [{ requestId, leaseId, attemptId: null }];
    expect((await send({ command: "maintain", leases })).deadlines[0]).toBeGreaterThan(0);
    await send({ command: "attention" });
    await quiet();
    expect(told.count).toBe(1);
    await call(client, cancel, { request_id: requestId });
    await quiet();
    expect(told.count).toBe(2);
    await client.close();
    await vi.waitFor(async () => {
      await quiet();
      expect(told.count).toBe(3);
    });
  });

  it("wakes an agent on the answer to its metadata, not on a clock", async () => {
    const app = await labeled();
    const { client, send, told } = app;
    await send({ command: "list" });
    told.count = 0;
    const info = call(client, "get_connection_info", { target: billing.name });
    await vi.waitFor(async () => expect(await app.grants()).toHaveLength(1));
    // The host hears of the call while the agent still waits.
    expect(told.count).toBe(1);
    await app.answer("allow");
    const { batch } = await send({ command: "collect" });
    const result = { databaseName: "ledger", schema: "public", capturedAt: app.ctx.now() };
    await send({ command: "collected", batch, ...scopeOf(billing), result });
    expect(await soon(info)).toMatchObject({ databaseName: "ledger" });
  });

  it("reports the last action of an agent Auto mode covers, never a heartbeat or a stranger", async () => {
    const app = await labeled();
    let now = Date.now();
    app.ctx.now = () => now;
    const target = { profileId: "a", destinationRevision: "1" };
    const mode = { command: "autoMode", ...target, revision: randomUUID() };
    const active = async () => (await app.send({ command: "attention" })).active;
    await app.send({ ...mode, activation: randomUUID() });
    await call(app.client, propose, proposal);
    expect(await active()).toBeNull();
    await app.answer("allow");
    expect(await active()).toBe(now);
    const acted = now;
    now += 11_000;
    app.ctx.db.prepare("UPDATE sessions SET last_seen=?").run(now);
    expect(await active()).toBe(acted);
    await app.client.callTool(label);
    expect(await active()).toBe(now);
    now += 1000;
    const other = await connect(app, app.accesses.register().secret);
    await other.client.callTool(label);
    expect(await active()).toBe(now - 1000);
    await app.send({ ...mode, activation: null });
    expect(await active()).toBeNull();
  });

  it("counts a write immediately when an armed connection cannot claim proposals", async () => {
    const app = await labeled();
    const target = { profileId: "a", destinationRevision: "1" };
    const activation = randomUUID();
    await app.send({ command: "autoMode", ...target, revision: randomUUID(), activation });
    await call(app.client, propose, { ...proposal, sql: "DELETE FROM lab.orders WHERE id=3" });
    await app.answer("allow");
    expect(await app.send({ command: "attention", ready: [randomUUID()] })).toMatchObject({
      count: 1,
      alert: expect.any(String),
    });
    // A connection ready for Auto mode holds back only the read, never a change or an unknown.
    for (const sql of ["UPDATE lab.orders SET status='x'", "SELEKT 1", "SELECT 2"])
      await call(app.client, propose, { ...proposal, sql, idempotency_key: sql });
    expect((await app.send({ command: "attention", ready: [activation] })).count).toBe(3);
  });

  it.each(["unavailable", "withdrawn"])(
    "alerts on %s automatic checks and halfway through the wait",
    async (reason) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error()));
      const app = await labeled();
      const target = { profileId: "a", destinationRevision: "1" };
      const revision = randomUUID();
      const model = { model: jevId, key: randomUUID(), revision, policy, thresholds: null };
      const mode = { command: "autoMode", ...target, revision, activation: randomUUID() };
      const status = { command: "attention", ready: [mode.activation] };
      const silent = { count: 0, alert: null };
      await app.send(mode);
      await call(app.client, propose, proposal);
      await app.answer("allow");
      expect(await app.send(status)).toMatchObject(silent);
      const { requestId, leaseId, generation, registrationId } = await app.send({
        command: "claim",
        ...target,
        model,
      });
      expect(await app.send(status)).toMatchObject(silent);
      if (reason === "withdrawn") {
        expect(
          await app.send({ command: "model", input: { kind: "drop", leases: [leaseId] } }),
        ).toEqual({});
      } else
        expect(
          await app.send({
            command: "review",
            action: {
              kind: "evaluate",
              source: "human",
              sql: proposal.sql,
              requestId,
              leaseId,
              generation,
              registrationId,
              ...target,
            },
          }),
        ).toEqual({ started: true, automatic: true });
      expect(await app.send(status)).toMatchObject({ count: 1, alert: expect.any(String) });
      await call(app.client, propose, { ...proposal, idempotency_key: randomUUID() });
      expect(await app.send(status)).toMatchObject({ count: 1, alert: null });
      app.ctx.db.exec("UPDATE alerts SET last_alert_at=0");
      app.ctx.db
        .prepare("UPDATE requests SET created_at=created_at-? WHERE state='pending'")
        .run(app.ctx.ttl + 1000);
      expect(await app.send(status)).toMatchObject({ count: 2, alert: expect.any(String) });
      expect(fetch).toHaveBeenCalledTimes(reason === "withdrawn" ? 0 : 1);
    },
  );

  it("counts human decisions, coalesces bursts and remembers the halfway alert through restarts", async () => {
    const dir = root();
    const app = await labeled(dir);
    const now = Date.now();
    app.ctx.now = () => now;
    const status = { command: "attention" };
    const silent = { count: 0, alert: null };
    await call(app.client, propose, proposal);
    expect(await app.send(status)).toMatchObject(silent);
    await app.answer("allow");
    const first = await app.claim(billing);
    expect(await app.send(status)).toMatchObject({ count: 1, alert: first.requestId });
    for (let i = 0; i < 3; i++)
      await call(app.client, propose, { ...proposal, idempotency_key: `more${i}` });
    expect(await app.send(status)).toMatchObject({ count: 4, alert: null });
    expect(
      await app.send({
        command: "review",
        action: {
          kind: "approve",
          source: "human",
          sql: proposal.sql,
          leaseId: first.leaseId,
          registrationId: first.registrationId,
          generation: first.generation,
          profileId: "a",
          destinationRevision: "1",
          requestId: first.requestId,
        },
      }),
    ).toHaveProperty("bound");
    expect(await app.send(status)).toMatchObject({ count: 3, alert: null });
    const day = Math.floor(now / 86_400_000);
    expect(await app.send({ command: "usage", day })).toEqual({
      requests: 4,
      automatic: 0,
      denied: 0,
      requested: 1,
      decided: 1,
    });
    expect(await app.send({ command: "usage", day: day - 1 })).toEqual({
      requests: 0,
      automatic: 0,
      denied: 0,
      requested: 1,
      decided: 1,
    });
    await app.close();
    const next = await start(dir, [billing]);
    expect(await next.send(status)).toMatchObject({ count: 3, alert: null });
    const pastHalf = now + Math.ceil(app.ctx.ttl / 2) + 100;
    next.ctx.db
      .prepare("UPDATE requests SET created_at=created_at-?,expires_at=expires_at-?")
      .run(pastHalf - now, pastHalf - now);
    expect(await next.send(status)).toMatchObject({ count: 3, alert: null });
    next.ctx.db.exec("UPDATE alerts SET last_alert_at=0");
    expect(await next.send(status)).toMatchObject({ count: 3, alert: expect.any(String) });
    await next.close();
    const relaunch = await start(dir, [billing]);
    relaunch.ctx.db.exec("UPDATE alerts SET last_remind_at=0");
    expect(await relaunch.send(status)).toMatchObject({ count: 3, alert: null });
    await relaunch.answer("withdraw");
    expect(await relaunch.send(status)).toMatchObject(silent);
  });

  it("holds a drain while requests wait, until the person agrees to decline them", async () => {
    const app = await labeled();
    const { ctx, client, send } = app;
    const { requestId } = await call(client, propose, proposal);
    await app.answer("allow");
    expect(await send({ command: "drain", keepPending: true })).toEqual({ pending: 1 });
    expect(get(ctx, requestId)?.state).toBe("pending");
    const next = await call(client, propose, { ...proposal, idempotency_key: "next" });
    expect(next.requestId).not.toBe(requestId);
    expect(await send({ command: "drain", keepPending: true })).toEqual({ pending: 2 });
    expect(await send({ command: "drain", keepPending: false })).toBeNull();
    expect(await send({ command: "drain" })).toEqual({ drained: true });
    expect(get(ctx, requestId)?.state).toBe("rejected");
    expect(get(ctx, next.requestId)?.state).toBe("rejected");
  });

  it("keeps admission closed if disconnection fails after commit", async () => {
    const app = await labeled();
    vi.spyOn(app.sessions, "disconnect").mockRejectedValueOnce(Error());
    expect(await app.send({ command: "drain" })).toBeNull();
    expect(await app.send({ command: "maintain", leases: [] })).toBeNull();
    expect(await app.send({ command: "attach", profiles: [billing] })).toBeNull();
  });

  it("binds the exact reviewed SQL and grant through handoff and settlement", async () => {
    const app = await labeled();
    const { client, send, ctx } = app;
    const sql = " SELECT 1  ";
    const { requestId } = await call(client, propose, { ...proposal, sql });
    await app.answer("allow");
    const { leaseId, generation, registrationId } = await app.claim(billing);
    expect(await send({ command: "drain", preparing: "Billing" })).toEqual({ running: "Billing" });
    const approve = {
      requestId,
      leaseId,
      generation,
      registrationId,
      sql,
      profileId: "a",
      destinationRevision: "1",
      source: "human",
      kind: "approve",
    };
    const act = (action: object) => send({ command: "review", action });
    for (const change of [
      { sql: sql.trim() },
      { registrationId: randomUUID() },
      { generation: randomUUID() },
      { source: undefined },
      { source: "automatic" },
      { profileId: "b" },
      { destinationRevision: "2" },
      { leaseId: "stale" },
    ])
      expect(await act({ ...approve, ...change })).toBeNull();
    const { bound } = await act(approve);
    expect(bound).toMatchObject({ sql, access: "read", source: "human", requestId, leaseId });
    expect(await act(approve)).toBeNull();
    const dispatch = { ...bound, kind: "dispatch" };
    const result = {
      ...bound,
      kind: "resolve",
      outcome: {
        status: "approved",
        rows: [["1"]],
        fields: [{ name: "?column?", typeOid: 23 }],
        rowCount: 1,
        truncated: false,
      },
    };
    expect(await act(result)).toBeNull();
    expect(await act({ ...bound, kind: "withdraw" })).toEqual({});
    const check = { model: jevId, concerns: ["identity"] };
    expect(await act({ ...approve, check: { ...check, access: "read" } })).toBeNull();
    const next = await act({ ...approve, check, heavy: true });
    expect(next.bound).not.toHaveProperty("check");
    expect(await act(dispatch)).toBeNull();
    expect(await act({ ...next.bound, kind: "dispatch" })).toMatchObject({
      attemptId: next.bound.attemptId,
    });
    expect(await act({ ...next.bound, kind: "dispatch" })).toBeNull();
    expect(await act({ ...next.bound, kind: "withdraw" })).toBeNull();
    await app.answer("withdraw", generation);
    expect(await send({ command: "drain" })).toEqual({
      running: "Billing",
      profileId: "a",
      destinationRevision: "1",
    });
    expect(await act(result)).toBeNull();
    expect(await act({ ...result, ...next.bound })).toEqual({});
    expect(await act({ ...result, ...next.bound })).toBeNull();
    expect(get(ctx, requestId)?.state).toBe("approved");
    const history = await send({ command: "history", profileId: "a", destinationRevision: "1" });
    expect(history.page[0]).toMatchObject({
      heavy: true,
      sensitivity: { marks: [], check: { ...check, name: "TypeSafe Jev", policy } },
    });
    expect((await call(client, read, { request_id: requestId })).state).toBe("rejected");
  });

  it("renews running work beyond the proposal expiry and returns it after repeated waits", async () => {
    const app = await labeled();
    const { ctx, client, send } = app;
    const { requestId } = await call(client, propose, proposal);
    await app.answer("allow");
    const { leaseId, generation, registrationId, sql } = await app.claim(billing);
    const act = (action: object) => send({ command: "review", action });
    const { bound } = await act({
      ...scopeOf(billing),
      kind: "approve",
      source: "human",
      requestId,
      leaseId,
      generation,
      registrationId,
      sql,
    });
    expect(await act({ ...bound, kind: "dispatch" })).toBeTruthy();
    let now = ctx.now();
    ctx.now = () => now;
    const leases = [{ requestId, leaseId, attemptId: bound.attemptId }];
    for (let i = 0; i < 50; i++) {
      now += 20_000;
      expect(await send({ command: "maintain", leases: [] })).toBeTruthy();
      expect((await send({ command: "maintain", leases })).deadlines[0]).toBeGreaterThan(now);
    }
    expect(await call(client, read, { request_id: requestId, wait_ms: 1 })).toMatchObject({
      state: "executing",
    });
    const outcome = {
      status: "approved",
      fields: [{ name: "n", typeOid: 23 }],
      rows: [["42"]],
      rowCount: 1,
      truncated: false,
    };
    expect(await act({ ...bound, kind: "resolve", outcome })).toEqual({});
    expect((await call(client, read, { request_id: requestId })).terminal).toMatchObject(outcome);
  });

  it.each(["expiry", "withdrawal", "database"])(
    "settles a known failure after %s",
    async (cause) => {
      const app = await labeled();
      const { ctx, client, send } = app;
      const { requestId } = await call(client, propose, proposal);
      await app.answer("allow");
      if (cause === "expiry")
        ctx.db
          .prepare("UPDATE requests SET expires_at=? WHERE id=?")
          .run(ctx.now() + 3000, requestId);
      const { leaseId, generation, registrationId, sql, profileId, destinationRevision } =
        await app.claim(billing);
      const act = (action: object) => send({ command: "review", action });
      const { bound } = await act({
        kind: "approve",
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId,
        destinationRevision,
        source: "human",
      });
      if (cause === "expiry") vi.spyOn(ctx, "now").mockReturnValue(ctx.now() + 4000);
      if (cause === "withdrawal") await app.answer("withdraw", generation);
      const sent = await act({ ...bound, kind: "dispatch" });
      expect(!!sent).toBe(cause === "database");
      const outcome = {
        status: "failed",
        error: "The query failed at execution.",
        sqlstate: "42703",
      };
      const archive = cause === "database" ? randomBytes(96).toString("base64") : undefined;
      expect(await act({ ...bound, kind: "resolve", outcome, archive })).toEqual({});
      if (archive) {
        const scope = { profileId, destinationRevision };
        expect(await send({ command: "archive", ...scope, requestId })).toBe(archive);
        expect((await send({ command: "history", ...scope })).page[0].kept).toBe(true);
        expect(JSON.stringify(await call(client, read, { request_id: requestId }))).not.toContain(
          archive,
        );
        expect(JSON.stringify(await call(client, poll))).not.toContain(archive);
        expect(JSON.stringify(get(ctx, requestId))).not.toContain(archive);
      }
      expect(get(ctx, requestId)?.state).toBe("failed");
      expect(await app.claim(billing)).toBeNull();
      const ticket = await call(client, read, { request_id: requestId });
      if (cause === "database") expect(ticket.terminal.sqlstate).toBe("42703");
      else {
        expect(ticket.terminal).not.toHaveProperty("sqlstate");
        expect(
          ctx.db
            .prepare(
              "SELECT count(*) FROM audit WHERE request_id=? AND event='execution_withdrawn'",
            )
            .pluck()
            .get(requestId),
        ).toBe(1);
      }
    },
  );

  it("classifies at reservation, refuses a stale review and never reoffers an uncertain dispatch", async () => {
    const app = await labeled();
    const { send, ctx } = app;
    const act = (action: object) => send({ command: "review", action });
    const sessionId = ctx.db.prepare("SELECT session_id FROM sessions").pluck().get() as string;
    // The stored policy is not authority: only the classifier decides what a reservation binds.
    const offer = (sql: string) =>
      submitTargeted(ctx, app.registrationId, () => true, {
        sessionId,
        target: billing.name,
        sql,
        policy: { class: "read", ok: true },
      });
    expect(() => offer("SELECT 1; SELECT 2")).toThrow("BLOCKED");
    expect(ctx.db.prepare("SELECT count(*) FROM requests").pluck().get()).toBe(0);
    for (const [sql, verdict] of [
      ["SELECT '", "unknown"],
      ["DELETE FROM invoices", "destructive"],
      ["CREATE TABLE extra (id int)", "destructive"],
      ["CREATE INDEX extra_id ON extra (id)", "destructive"],
      ["INSERT INTO invoices VALUES (1)", "write"],
      ["WITH gone AS (DELETE FROM invoices RETURNING id) SELECT id FROM gone", "destructive"],
      ["SELECT 'DELETE FROM invoices; DROP TABLE invoices'", "read"],
    ]) {
      offer(sql);
      if (!(await app.grants())[0].allowed) await app.answer("allow");
      // As for a ticket submitted before verdicts were recorded: the claim classifies it again.
      ctx.db.exec("UPDATE requests SET verdict = NULL");
      const claimed = await app.claim(billing);
      expect(claimed.verdict).toBe(verdict);
      const { requestId, leaseId, generation, registrationId } = claimed;
      const approve = {
        kind: "approve",
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId: "a",
        destinationRevision: "1",
        source: "human",
      };
      if (verdict === "read") {
        // The card showed another verdict than the reservation finds: a stale decision.
        const shown = ctx.db.prepare("UPDATE requests SET verdict=? WHERE id=?");
        shown.run("write", requestId);
        expect(await act(approve)).toBeNull();
        shown.run("read", requestId);
      }
      const answer = await act(approve);
      if (verdict !== "read") {
        // A clear refusal that leaves the card under its lease, still open to a decision.
        expect(answer).toBeNull();
        expect(get(ctx, requestId)).toMatchObject({ state: "leased", leaseId, attemptId: null });
        const lease = { requestId, leaseId, attemptId: null };
        expect((await send({ command: "maintain", leases: [lease] })).deadlines[0]).toBeGreaterThan(
          ctx.now(),
        );
        expect(
          ctx.db.prepare("SELECT access FROM requests WHERE id=?").pluck().get(requestId),
        ).toBeNull();
      }
      if (verdict === "unknown") {
        // A confirmation names the generation of the mode it was given in, Read's included.
        const { modeGeneration } = claimed;
        expect(modeGeneration).toEqual(expect.any(String));
        expect(await act({ ...approve, confirmed: true })).toBeNull();
        const confirmed = await act({ ...approve, confirmed: true, modeGeneration });
        expect(confirmed.bound).toEqual({
          ...approve,
          kind: undefined,
          attemptId: expect.any(String),
          verdict: "unknown",
          access: "read",
          modeGeneration,
        });
        expect(await act({ ...confirmed.bound, kind: "dispatch" })).toBeTruthy();
        expect(
          await act({
            ...confirmed.bound,
            kind: "resolve",
            outcome: {
              status: "failed",
              error: "The query failed at execution.",
              sqlstate: "42601",
            },
          }),
        ).toEqual({});
        expect(get(ctx, requestId)?.state).toBe("failed");
        continue;
      }
      if (verdict !== "read") {
        expect(await act({ ...approve, kind: "reject" })).toEqual({});
        expect(get(ctx, requestId)).toMatchObject({ state: "rejected", leaseId: null });
        continue;
      }
      const { bound } = answer;
      const renew = (attemptId: string) =>
        send({ command: "maintain", leases: [{ requestId, leaseId, attemptId }] });
      expect((await renew("stale")).deadlines).toEqual([null]);
      expect((await renew(bound.attemptId)).deadlines[0]).toBeGreaterThan(ctx.now());
      await app.answer("withdraw", generation);
      expect(await act({ ...bound, kind: "dispatch" })).toBeNull();
      ctx.db.prepare("UPDATE requests SET lease_expires_at=0 WHERE id=?").run(requestId);
      expect(await act({ ...bound, kind: "withdraw" })).toBeNull();
      expect(await app.claim(billing)).toBeNull();
      expect(get(ctx, requestId)?.result).toEqual({ error: "execution_unknown" });
    }
  });

  it("binds each class to the armed mode, its generation and the saved protection", async () => {
    const open = { ...billing, readOnly: false };
    const app = await labeled(root(), [open, { ...warehouse, readOnly: undefined }]);
    const { send, ctx, client } = app;
    const act = (action: object) => send({ command: "review", action });
    const arm = (mode: string, profile: Profile = open) =>
      send({
        command: "mode",
        profileId: profile.profileId,
        destinationRevision: profile.destinationRevision,
        mode,
      });
    // A profile whose protection the host leaves out stays protected. Read stays available.
    expect(await arm("write", warehouse)).toBeNull();
    expect(await arm("read", warehouse)).toEqual({ mode: "read", generation: expect.any(String) });
    expect(await arm("write", { ...open, destinationRevision: "2" })).toBeNull();
    const stale = await arm("read");
    const fresh = await arm("read");
    const raise = { command: "mode", ...scopeOf(open), mode: "write" };
    expect(await send({ ...raise, expected: stale.generation })).toBeNull();
    expect(await send({ ...raise, expected: fresh.generation })).toMatchObject({ mode: "write" });
    let allowed = false;
    const card = async (sql: string, idempotency_key = randomUUID()) => {
      await call(client, propose, { ...proposal, sql, idempotency_key });
      if (!allowed) await app.answer("allow");
      allowed = true;
      const { requestId, leaseId, generation, registrationId } = await app.claim(open);
      return {
        kind: "approve",
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId: "a",
        destinationRevision: "1",
        source: "human",
      };
    };
    const facts = (id: string) =>
      ctx.db.prepare("SELECT verdict, access, armed_mode FROM requests WHERE id=?").get(id);
    const cases = [
      ["SELECT 1", "read", { read: "read", write: "read", destructive: "read" }],
      [
        "UPDATE invoices SET paid = true",
        "write",
        { read: null, write: "write", destructive: "write" },
      ],
      [
        "DELETE FROM invoices",
        "destructive",
        { read: null, write: null, destructive: "destructive" },
      ],
      ["SELEKT 1", "unknown", { read: "read", write: "write", destructive: "destructive" }],
    ] as const;
    for (const mode of ["read", "write", "destructive"] as const) {
      const armed = await arm(mode);
      expect(armed).toEqual({ mode, generation: expect.any(String) });
      const modeGeneration = armed.generation;
      for (const [sql, verdict, expected] of cases) {
        const approve = await card(sql);
        const access = expected[mode];
        const decision = { ...approve, modeGeneration, withoutAutoStop: true };
        for (const value of [false, null, "true"])
          expect(await act({ ...decision, withoutAutoStop: value })).toBeNull();
        expect(await act({ ...decision, sql: `${sql} ` })).toBeNull();
        expect(await act({ ...decision, destinationRevision: "2" })).toBeNull();
        if (verdict === "unknown") {
          // The first click only opens the confirmation.
          expect(await act(decision)).toBeNull();
          Object.assign(decision, { confirmed: true });
        }
        if (access === null) {
          expect(await act(decision)).toBeNull();
          expect(await act({ ...approve, kind: "reject" })).toEqual({});
          continue;
        }
        if (verdict !== "read")
          expect(await act({ ...decision, modeGeneration: randomUUID() })).toBeNull();
        const { bound } = await act(decision);
        expect(bound).toEqual({
          ...approve,
          kind: undefined,
          attemptId: expect.any(String),
          verdict,
          access,
          ...(verdict !== "read" && { modeGeneration }),
        });
        // The verdict is part of the binding: changed or left out, it names no reservation.
        const { verdict: _shown, ...unclassed } = bound;
        const other = verdict === "read" ? "write" : "read";
        const stale = { status: "failed", error: "stale" };
        for (const step of [
          { kind: "dispatch" },
          { kind: "withdraw" },
          { kind: "resolve", outcome: stale },
        ]) {
          expect(await act({ ...bound, verdict: other, ...step })).toBeNull();
          expect(await act({ ...unclassed, ...step })).toBeNull();
        }
        expect(get(ctx, approve.requestId)?.policy).toHaveProperty(
          "approval.withoutAutoStop",
          true,
        );
        expect(facts(approve.requestId)).toEqual({ verdict, access, armed_mode: mode });
        if (access !== "read")
          expect(await act({ ...bound, access: "read", kind: "withdraw" })).toBeNull();
        expect(await act({ ...bound, kind: "withdraw" })).toEqual({});
        // A withdrawn attempt ran nothing, so history keeps no binding for it.
        expect(get(ctx, approve.requestId)?.policy).not.toHaveProperty("approval.confirmed");
        expect(get(ctx, approve.requestId)?.policy).not.toHaveProperty("approval.withoutAutoStop");
        expect(facts(approve.requestId)).toEqual({ verdict, access: null, armed_mode: null });
        expect(await act({ ...approve, kind: "reject" })).toEqual({});
      }
    }
    // Lowering, rearming or protecting the connection keeps an approved change unsent.
    const update = "UPDATE invoices SET paid = true";
    const unsent = {
      status: "failed",
      error: "The connection check failed or approval authority changed before execution.",
    };
    // A user mismatch has a sealed explanation, even though no statement went out.
    const mismatch = await card(update);
    const armedWrite = await arm("write");
    const reservation = await act({ ...mismatch, modeGeneration: armedWrite.generation });
    const archive = randomBytes(96).toString("base64");
    const failed = { ...reservation.bound, kind: "resolve", outcome: unsent, archive };
    expect(await act({ ...failed, archive: "invalid" })).toBeNull();
    expect(await act(failed)).toEqual({});
    const requestId = mismatch.requestId;
    expect(await send({ command: "archive", ...scopeOf(open), requestId })).toBe(archive);
    expect((await call(client, read, { request_id: requestId })).terminal).toEqual(unsent);
    expect(facts(requestId)).toEqual({ verdict: "write", access: null, armed_mode: null });
    for (const change of ["lower", "rearm", "protect"]) {
      const { generation: modeGeneration } = await arm("write");
      const approve = await card(update);
      const { bound } = await act({ ...approve, modeGeneration });
      if (change !== "protect") await arm("read");
      if (change === "rearm") expect((await arm("write")).generation).not.toBe(modeGeneration);
      if (change === "protect")
        expect(
          await send({
            command: "setProfiles",
            profiles: [{ ...open, readOnly: true }, warehouse],
          }),
        ).toEqual({});
      expect(await act({ ...bound, kind: "dispatch" })).toBeNull();
      expect(await act({ ...bound, kind: "resolve", outcome: unsent })).toEqual({});
      expect(get(ctx, approve.requestId)?.state).toBe("failed");
      expect(facts(approve.requestId)).toEqual({
        verdict: "write",
        access: null,
        armed_mode: null,
      });
    }
    expect(await arm("write")).toBeNull();
    expect((await app.grants())[0].allowed).toBe(1);
    // Turning protection off again starts in Read, with the grant kept.
    expect(await send({ command: "setProfiles", profiles: [open, warehouse] })).toEqual({});
    expect(currentMode(ctx, open)?.mode).toBe("read");
    const { generation: modeGeneration } = await arm("write");
    const approve = await card(update);
    const { bound } = await act({ ...approve, modeGeneration });
    expect(await act({ ...bound, kind: "dispatch" })).toMatchObject({ attemptId: bound.attemptId });
    expect(await act({ ...bound, kind: "dispatch" })).toBeNull();
    // Once sent, the change settles for history whatever the mode does next.
    await arm("read");
    const receipt = {
      status: "approved",
      rows: [],
      fields: [],
      truncated: false,
      rowCount: 0,
      affectedRows: 2,
    };
    expect(await act({ ...bound, kind: "resolve", outcome: receipt })).toEqual({});
    const { status, ...counts } = receipt;
    expect((await call(client, read, { request_id: approve.requestId })).terminal).toEqual({
      status,
      ...counts,
    });
    ctx.db
      .prepare("UPDATE requests SET decided_at = decided_at - ? WHERE id = ?")
      .run(ctx.resultTtl, approve.requestId);
    expect((await call(client, read, { request_id: approve.requestId })).terminal).toEqual({
      status,
      purged: true,
      rows: [],
      fields: [],
      rowCount: 0,
      affectedRows: 2,
    });
    const history = { command: "history", profileId: "a", destinationRevision: "1" };
    const { page } = await send(history);
    expect(page.find((e: { id: string }) => e.id === approve.requestId)).toMatchObject({
      id: approve.requestId,
      verdict: "write",
      access: "write",
      armedMode: "write",
      rowCount: 0,
      affectedRows: 2,
    });
    const input = { ...proposal, sql: update, idempotency_key: randomUUID() };
    const zero = await card(update, input.idempotency_key);
    const mode = await arm("write");
    const { bound: empty } = await act({ ...zero, modeGeneration: mode.generation });
    expect(await act({ ...empty, kind: "dispatch" })).toBeTruthy();
    const outcome = { ...receipt, affectedRows: 0 };
    expect(await act({ ...empty, kind: "resolve", outcome })).toEqual({});
    const lookup = () => call(client, read, { request_id: zero.requestId });
    expect((await lookup()).terminal).toEqual(outcome);
    expect((await call(client, propose, input)).terminal).toEqual(outcome);
    ctx.db
      .prepare("UPDATE requests SET decided_at = decided_at - ? WHERE id = ?")
      .run(ctx.resultTtl + 1, zero.requestId);
    expect((await lookup()).terminal).toMatchObject({ purged: true, affectedRows: 0 });
    requests.sweep(ctx);
    expect(get(ctx, zero.requestId)?.result).toEqual({
      purged: true,
      rowCount: 0,
      affectedRows: 0,
    });
    expect((await call(client, propose, input)).terminal).toMatchObject({
      purged: true,
      affectedRows: 0,
    });
    // A read is rolled back, so it cannot report changed rows.
    const select = await card("SELECT 1");
    const { bound: reading } = await act(select);
    expect(await act({ ...reading, kind: "dispatch" })).toBeTruthy();
    expect(await act({ ...reading, kind: "resolve", outcome: receipt })).toBeNull();
    const { affectedRows, ...rows } = receipt;
    expect(await act({ ...reading, kind: "resolve", outcome: rows })).toEqual({});
    // A host that lost its lease attaches again to a connection back in Read.
    const { generation: armed } = await arm("destructive");
    vi.spyOn(ctx, "now").mockReturnValue(ctx.now() + 31_000);
    const profiles = [open, warehouse];
    expect(await send({ command: "attach", profiles })).not.toBeNull();
    expect(currentMode(ctx, open)).toEqual({ mode: "read", generation: expect.any(String) });
    expect(currentMode(ctx, open)?.generation).not.toBe(armed);
  });

  it("requires confirmation for every statement when the grammar cannot load", async () => {
    vi.spyOn(grammar, "loadPgParser").mockResolvedValue(false);
    vi.spyOn(grammar, "readPg").mockReturnValue(null);
    const plan = vi.spyOn(ModelReviews.prototype, "plan");
    const open = { ...billing, readOnly: false };
    const app = await labeled(root(), [open]);
    const target = scopeOf(open);
    const revision = randomUUID();
    const model = { model: jevId, key: randomUUID(), policy, revision, thresholds: null };
    const act = (action: object) => app.send({ command: "review", action });
    expect(
      await app.send({ command: "autoMode", ...target, activation: randomUUID(), revision }),
    ).toEqual({});
    for (const [mode, sql] of [
      ["read", "SELECT 1"],
      ["write", "UPDATE invoices SET paid=true"],
    ]) {
      await app.send({ command: "mode", ...target, mode });
      await call(app.client, propose, { ...proposal, sql, idempotency_key: randomUUID() });
      if (mode === "read") await app.answer("allow");
      const row = await app.send({ command: "claim", ...target, model });
      expect(row).toMatchObject({ verdict: "unknown", mode });
      expect(row.automatic).toBeUndefined();
      expect(plan).not.toHaveBeenCalled();
      const { requestId, leaseId, generation, registrationId, modeGeneration } = row;
      const action = { requestId, leaseId, generation, registrationId, ...target, sql };
      expect(await act({ ...action, kind: "auto", source: "automatic" })).toBeNull();
      expect(await act({ ...action, kind: "evaluate", source: "human" })).toBeNull();
      const approval = { ...action, kind: "approve", source: "human", modeGeneration };
      expect(await act(approval)).toBeNull();
      const { bound } = await act({ ...approval, confirmed: true });
      expect(bound).toMatchObject({ verdict: "unknown", access: mode, modeGeneration });
      expect(await act({ ...bound, kind: "withdraw" })).toEqual({});
      expect(await act({ ...action, kind: "reject", source: "human" })).toEqual({});
    }
  });

  it("binds every unknown statement to the generation it was confirmed under", async () => {
    const open = { ...billing, readOnly: false };
    const dir = root();
    const protectedWarehouse = { ...warehouse, readOnly: true };
    const app = await labeled(dir, [open, protectedWarehouse]);
    const { send, ctx, client } = app;
    const act = (action: object) => send({ command: "review", action });
    const arm = (mode: string) => send({ command: "mode", ...scopeOf(open), mode });
    const allowed = new Set<string>();
    const card = async (sql: string, profile: Profile = open) => {
      const target = profile.readOnly ? `${profile.name} (read-only)` : profile.name;
      await call(client, propose, { ...proposal, target, sql, idempotency_key: randomUUID() });
      if (!allowed.has(target)) {
        const prompt = (await app.grants()).find((g) => !g.allowed)!;
        await app.answer("allow", prompt.generation);
        allowed.add(target);
      }
      const claimed = await app.claim(profile);
      const { requestId, leaseId, generation, registrationId, modeGeneration } = claimed;
      const approve = {
        kind: "approve",
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        ...scopeOf(profile),
        source: "human",
      };
      return { approve, modeGeneration, mode: claimed.mode };
    };
    const unsent = {
      status: "failed",
      error: "The connection check failed or approval authority changed before execution.",
    };
    // Confirmed in Read, then the mode rises before dispatch: the old confirmation stays unsent.
    let { approve, modeGeneration } = await card("SELEKT 1");
    const reserved = await act({ ...approve, confirmed: true, modeGeneration });
    expect(reserved.bound).toMatchObject({ access: "read", modeGeneration });
    const { generation: write } = await arm("write");
    expect(await act({ ...reserved.bound, kind: "dispatch" })).toBeNull();
    // A newer generation swapped into the returned binding is not that binding.
    expect(await act({ ...reserved.bound, modeGeneration: write, kind: "dispatch" })).toBeNull();
    expect(await act({ ...reserved.bound, kind: "resolve", outcome: unsent })).toEqual({});
    // Opened in Read, the mode rises and falls back: the first Read's confirmation has expired.
    await arm("read");
    ({ approve, modeGeneration } = await card("SELEKT 2"));
    await arm("write");
    const { generation: reread } = await arm("read");
    expect(reread).not.toBe(modeGeneration);
    expect(await act({ ...approve, confirmed: true, modeGeneration })).toBeNull();
    const again = await act({
      ...approve,
      confirmed: true,
      withoutAutoStop: true,
      modeGeneration: reread,
    });
    expect(again.bound).toMatchObject({ access: "read", modeGeneration: reread });
    expect(await act({ ...again.bound, kind: "dispatch" })).toBeTruthy();
    // A protected connection has a Read generation too, and protection changes rotate it.
    const locked = await card("SELEKT 3", protectedWarehouse);
    expect(locked).toMatchObject({ mode: "read", modeGeneration: expect.any(String) });
    expect(await act({ ...locked.approve, confirmed: true })).toBeNull();
    const confirmed = { ...locked.approve, confirmed: true, modeGeneration: locked.modeGeneration };
    const { bound } = await act(confirmed);
    expect(bound).toMatchObject({ access: "read", modeGeneration: locked.modeGeneration });
    const relaxed = [open, { ...warehouse, readOnly: false }];
    expect(await send({ command: "setProfiles", profiles: relaxed })).toEqual({});
    expect(await act({ ...bound, kind: "dispatch" })).toBeNull();
    const failed = await card("SELECT 2");
    const check = { model: jevId, concerns: null };
    const attempt = await act({ ...failed.approve, check, marks: ["personal_data"] });
    expect(await act({ ...attempt.bound, kind: "resolve", outcome: unsent })).toEqual({});
    expect(get(ctx, failed.approve.requestId)?.policy).toMatchObject({
      sensitivity: { marks: ["personal_data"], check: { ...check, name: "TypeSafe Jev", policy } },
    });
    // An ordinary read is bound without a generation and dispatches whatever the mode does.
    const read = await card("SELECT 1");
    const { bound: reading } = await act(read.approve);
    expect(reading).not.toHaveProperty("modeGeneration");
    await arm("destructive");
    await arm("read");
    expect(await act({ ...reading, kind: "dispatch" })).toBeTruthy();
    expect(ctx.db.prepare("SELECT count(*) FROM modes").pluck().get()).toBe(2);
    // The approval records the confirmation, and history keeps what was decided after a restart.
    const receipt = { status: "approved", rows: [], fields: [], truncated: false, rowCount: 0 };
    expect(await act({ ...again.bound, kind: "resolve", outcome: receipt })).toEqual({});
    const recorded = again.bound.requestId;
    expect(get(ctx, recorded)?.policy).toMatchObject({
      approval: { source: "human", confirmed: true, withoutAutoStop: true },
    });
    await app.close();
    const next = await start(dir, [open, warehouse]);
    // History reads the recorded verdict, never a later classification of the same SQL.
    next.ctx.db.prepare("UPDATE requests SET verdict = 'destructive' WHERE id = ?").run(recorded);
    const history = { command: "history", ...scopeOf(open) };
    const { page } = await next.send(history);
    expect(page.find((e: { id: string }) => e.id === recorded)).toMatchObject({
      verdict: "destructive",
      access: "read",
      armedMode: "read",
      approval: { source: "human", confirmed: true, withoutAutoStop: true },
    });
  });

  it.each(["cancelled", "failed"])(
    "returns a connection to Read when its opening ends %s",
    async (end) => {
      const open = { ...billing, readOnly: false };
      const other = { ...warehouse, readOnly: false };
      const app = await labeled(root(), [open, other]);
      const { send, ctx, client } = app;
      const act = (action: object) => send({ command: "review", action });
      const arm = (mode: string, profile: Profile = open) =>
        send({ command: "mode", ...scopeOf(profile), mode });
      const finish = () => send({ command: "opening", ...scopeOf(open), end });
      let allowed = false;
      const reserve = async () => {
        const sql = "UPDATE invoices SET paid = true";
        await call(client, propose, { ...proposal, sql, idempotency_key: randomUUID() });
        if (!allowed) await app.answer("allow");
        allowed = true;
        const claimed = await app.claim(open);
        const { generation: modeGeneration } = await arm("write");
        const { requestId, leaseId, generation, registrationId } = claimed;
        const approve = { requestId, leaseId, generation, registrationId, sql, ...scopeOf(open) };
        const { bound } = await act({
          ...approve,
          kind: "approve",
          source: "human",
          modeGeneration,
        });
        return { claimed, bound };
      };
      await arm("destructive", other);
      // With nothing waiting, the connection still returns to Read under a new generation.
      const { generation: before } = await arm("write");
      expect(await finish()).toEqual({});
      expect(currentMode(ctx, open)).toEqual({ mode: "read", generation: expect.any(String) });
      expect(currentMode(ctx, open)?.generation).not.toBe(before);
      // The next request reopens in Read. Its reservation, made before the end, stays unsent.
      const unsent = await reserve();
      expect(unsent.claimed).toMatchObject({ mode: "read" });
      expect(await finish()).toEqual({});
      expect(await act({ ...unsent.bound, kind: "dispatch" })).toBeNull();
      const refused = {
        status: "failed",
        error: "The connection check failed or approval authority changed before execution.",
      };
      expect(await act({ ...unsent.bound, kind: "resolve", outcome: refused })).toBeNull();
      expect(await act({ ...unsent.bound, kind: "withdraw" })).toBeNull();
      expect(get(ctx, unsent.bound.requestId)?.state).toBe(end);
      // A sent attempt still settles for history after the end.
      const sent = await reserve();
      expect(await act({ ...sent.bound, kind: "dispatch" })).toBeTruthy();
      expect(await finish()).toEqual({});
      const receipt = { status: "approved", rows: [], fields: [], truncated: false, rowCount: 0 };
      expect(await act({ ...sent.bound, kind: "resolve", outcome: receipt })).toEqual({});
      expect(get(ctx, sent.bound.requestId)?.state).toBe("approved");
      expect(currentMode(ctx, other)?.mode).toBe("destructive");
    },
  );

  it("reports the saved protection and the current mode in connection information", async () => {
    const open = { ...billing, readOnly: false };
    const app = await start(root(), [open]);
    const { client } = await connect(app, app.accesses.register().secret);
    const scope = { profileId: "a", destinationRevision: "1" };
    const ask = async (target = billing.name) => {
      const info = call(client, "get_connection_info", { target });
      await vi.waitFor(() =>
        expect(app.ctx.db.prepare("SELECT count(*) FROM metadata").pluck().get()).toBe(1),
      );
      if (!(await app.grants())[0].allowed) await app.answer("allow");
      const { batch } = await app.send({ command: "collect" });
      const result = { databaseName: "ledger", schema: "public", capturedAt: app.ctx.now() };
      expect(await app.send({ command: "collected", batch, ...scope, result })).toEqual({});
      return info;
    };
    expect(await ask()).toMatchObject({ readOnly: false, mode: "read" });
    await app.send({ command: "mode", ...scope, mode: "destructive" });
    expect(await ask()).toMatchObject({ readOnly: false, mode: "destructive" });
    await app.send({ command: "setProfiles", profiles: [{ ...billing, readOnly: undefined }] });
    expect(await ask("Billing (read-only)")).toMatchObject({ readOnly: true, mode: "read" });
  });

  const interruptions = ["sleep", "swept", "abandoned", "withdrawn", "disconnect"];
  it.each(interruptions)("fences each review stage across %s", async (event) => {
    const dir = root();
    const app = await labeled(dir);
    async function reserve(stage: string) {
      await call(app.client, propose, { ...proposal, idempotency_key: stage });
      if (!(await app.grants())[0].allowed) await app.answer("allow");
      const {
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId,
        destinationRevision,
      } = await app.claim(billing);
      const action = {
        requestId,
        leaseId,
        generation,
        registrationId,
        sql,
        profileId,
        destinationRevision,
        source: "human",
        kind: "approve",
      };
      if (stage === "waiting") return action;
      const { bound } = await app.send({ command: "review", action });
      if (stage === "setup") return bound;
      expect(
        await app.send({ command: "review", action: { ...bound, kind: "dispatch" } }),
      ).toMatchObject({ attemptId: bound.attemptId });
      if (stage === "recorded") {
        expect(
          await app.send({
            command: "review",
            action: {
              ...bound,
              kind: "resolve",
              outcome: {
                status: "approved",
                rows: [],
                fields: [],
                rowCount: 0,
                truncated: false,
              },
            },
          }),
        ).toEqual({});
      }
      return bound;
    }
    const waiting = await reserve("waiting");
    const setup = await reserve("setup");
    const sent = await reserve("sent");
    const recorded = await reserve("recorded");
    let active: App = app;
    if (event !== "disconnect") {
      if (event === "withdrawn") await app.answer("withdraw");
      const clock = vi.spyOn(app.ctx, "now").mockReturnValue(app.ctx.now() + 1_000_000);
      if (event === "swept" || event === "abandoned") requests.sweep(app.ctx);
      if (event === "abandoned") clock.mockReturnValue(app.ctx.now() + 31_000);
      expect(await app.send({ command: "attach", profiles: [billing] })).not.toBeNull();
    } else {
      app.peer.destroy();
      await vi.waitFor(() => expect(app.ctx.db.open).toBe(false));
      active = await start(dir, [billing]);
    }
    const act = (action: object) => active.send({ command: "review", action });
    expect(await act(waiting)).toBeNull();
    expect(await act({ ...setup, kind: "dispatch" })).toBeNull();
    const outcome = { status: "approved", rows: [], fields: [], rowCount: 0, truncated: false };
    const receipt = { ...sent, kind: "resolve", outcome };
    expect(await act({ ...receipt, sql: "SELECT 2" })).toBeNull();
    expect(await act({ ...receipt, attemptId: randomUUID() })).toBeNull();
    expect(await act({ ...receipt, leaseId: randomUUID() })).toBeNull();
    expect(await act({ ...receipt, requestId: recorded.requestId })).toBeNull();
    expect(await act({ ...sent, kind: "dispatch" })).toBeNull();
    const resumed = event === "sleep" || event === "swept";
    const { requestId, leaseId, attemptId } = sent;
    const renew = () =>
      active.send({ command: "maintain", leases: [{ requestId, leaseId, attemptId }] });
    expect((await renew()).deadlines).toEqual([resumed ? expect.any(Number) : null]);
    expect(await act(receipt)).toEqual(resumed ? {} : null);
    expect(await act(receipt)).toBeNull();
    expect((await renew()).deadlines).toEqual([null]);
    if (event === "disconnect")
      expect((await active.claim(billing)).requestId).toBe(waiting.requestId);
    active.ctx.db.exec("UPDATE requests SET lease_expires_at = 0 WHERE state = 'executing'");
    expect(await active.claim(billing)).toBeNull();
    for (const row of resumed ? [setup] : [setup, sent])
      expect(get(active.ctx, row.requestId)?.result).toEqual({ error: "execution_unknown" });
    expect(get(active.ctx, recorded.requestId)?.state).toBe("approved");
  });

  it("preserves sent counts, duplicate columns and unknown totals after purge and restart", async () => {
    const dir = root();
    const app = await labeled(dir);
    const target = {
      profileId: billing.profileId,
      destinationRevision: billing.destinationRevision,
    };
    const history = { command: "history", ...target };
    const archived = randomBytes(96).toString("base64");
    const fields = [0, 1].map(() => ({ name: "same", typeOid: 25 }));
    const ids: string[] = [];
    for (let i = 0; i < 22; i++) {
      await call(app.client, propose, { ...proposal, idempotency_key: String(i) });
      if (!i) await app.answer("allow");
      const { requestId, leaseId, sql, generation, registrationId } = await app.claim(billing);
      ids.push(requestId);
      const act = (action: object) => app.send({ command: "review", action });
      const { bound } = await act({
        kind: "approve",
        ...target,
        requestId,
        leaseId,
        sql,
        generation,
        registrationId,
        source: "human",
      });
      expect(await act({ ...bound, kind: "dispatch" })).not.toBeNull();
      const rows = i < 2 ? [] : [["a", "b"]];
      const outcome = {
        status: "approved",
        fields,
        rows,
        truncated: i !== 1,
        rowCount: i === 1 ? 0 : i === 2 ? 7 : null,
      };
      const done = { ...bound, kind: "resolve", outcome };
      expect(await act({ ...done, archive: "invalid" })).toBeNull();
      expect(await act({ ...done, archive: i === 2 ? archived : undefined })).toEqual({});
      const { terminal } = await call(app.client, read, { request_id: requestId });
      expect(terminal).toMatchObject({ fields, rows, truncated: i !== 1 });
      if (outcome.rowCount === null) expect(terminal).not.toHaveProperty("rowCount");
      else expect(terminal.rowCount).toBe(outcome.rowCount);
    }
    const archive = { command: "archive", ...target, requestId: ids[2] };
    expect(await app.send({ ...archive, destinationRevision: "2" })).toBeNull();
    expect(await app.send({ ...archive, requestId: ids[0] })).toBeNull();
    app.ctx.db
      .prepare("UPDATE requests SET decided_at = decided_at - ?")
      .run(app.ctx.resultTtl + 1);
    requests.sweep(app.ctx);
    expect((await call(app.client, read, { request_id: ids[0] })).terminal).not.toHaveProperty(
      "rowCount",
    );
    await app.close();
    const next = await start(dir, [billing]);
    expect(await next.send(archive)).toBe(archived);
    const { page, more } = await next.send(history);
    expect(more).toBe(true);
    const { id, decidedAt } = page.at(-1);
    const older = await next.send({ ...history, before: { id, decidedAt } });
    expect(older.more).toBe(false);
    const all = page.concat(older.page);
    expect(new Set(all.map((e: { id: string }) => e.id))).toEqual(new Set(ids));
    for (const [index, count, truncated, sentCount] of [
      [0, null, true, 0],
      [1, 0, false, 0],
      [2, 7, true, 1],
      [3, null, true, 1],
    ] as const) {
      expect(all.find((e: { id: string }) => e.id === ids[index])).toMatchObject({
        rowCount: count,
        truncated,
        sentCount,
      });
    }
  });

  it("keeps a failed receipt across edits for its profile alone and out of every export", async () => {
    const { ctx, send, client, answer } = await labeled(root(), [billing, warehouse]);
    const { requestId } = await call(client, propose, proposal);
    await answer("allow");
    const lease = claimNext(ctx, "native", 30_000, billing)!.leaseId!;
    const payload = Buffer.from("Key (email)=(private@example.test) already exists.");
    const at = resolve(ctx, requestId, lease, {
      status: "failed",
      error: "The query failed at execution.",
      archive: payload,
    }).decidedAt!;
    const edited = { ...billing, destinationRevision: "2" };
    expect(await send({ command: "setProfiles", profiles: [edited, warehouse] })).toEqual({});
    const archive = (profile: Profile) =>
      send({ command: "archive", ...scopeOf(profile), requestId });
    expect(await archive(edited)).toBeNull();
    expect(await archive(warehouse)).toBeNull();
    expect(await archive(billing)).toBeNull();
    expect((await send({ command: "history", ...scopeOf(edited) })).page).toEqual([]);
    expect(await send({ command: "setProfiles", profiles: [billing, warehouse] })).toEqual({});
    expect(await archive(billing)).toBe(payload.toString("base64"));
    const scope = scopeOf(billing);
    expect((await send({ command: "history", ...scope })).page[0]).toMatchObject({
      id: requestId,
      state: "failed",
      kept: true,
    });
    const audit = (input: object) => send({ command: "audit", ...scope, input });
    for (const format of ["md", "csv", "json"]) {
      const token = randomUUID();
      let part = await audit({
        kind: "file",
        format,
        token,
        ranges: [[at, at + 1]],
        queries: 1,
        locale: "en-US",
        timeZone: "UTC",
      });
      let data = "";
      while (!part.done) {
        data += part.data;
        part = await audit({ kind: "next", token });
      }
      expect(data).toContain(proposal.sql);
      expect(data).not.toContain("private");
      expect(data).not.toContain(payload.toString("base64"));
    }
  });

  it("exports the active revision, only released decisions on selected days", async () => {
    const first = { ...billing, activation: randomUUID(), revisions: ["1", "2"] };
    const app = await start(root(), [first, warehouse]);
    const audit = (input: object, profile = billing) =>
      app.send({ command: "audit", ...scopeOf(profile), input });
    const insert = app.ctx.db.prepare(`INSERT INTO requests
      (id,created_at,session_id,sql,intent,state,decided_at,expires_at,profile_id,destination_revision,
       released,policy_json,result_json)
      VALUES (?,1,?,?,'=A2','approved',?,3,?,?,?,?,
        '{"rows":[["private row"]],"fields":["private field"],"rowCount":1}')`);
    const at = (day: number) => new Date(2026, 9, day).getTime();
    const sql = "SELECT email FROM customers -- note\r WHERE active\u200b";
    const policy = JSON.stringify({
      approval: { source: "automatic", decision: { key: "private key" } },
    });
    insert.run("unrelated", "one", "SELECT hidden", at(24), "a", "old", 1, policy);
    insert.run("old", "one", sql, at(24), "a", "1", 1, policy);
    insert.run("gap", "two", sql, at(25), "a", "1", 1, policy);
    insert.run(
      "new",
      "one",
      sql,
      at(26),
      "a",
      "1",
      1,
      JSON.stringify({ sensitivity: { pii: false, value: true, client: false } }),
    );
    insert.run(
      "tie",
      "three",
      sql,
      at(26),
      "a",
      "1",
      1,
      JSON.stringify({ approval: { source: "human", withoutAutoStop: true } }),
    );
    insert.run("other", "four", sql, at(26), "b", "1", 1, policy);
    insert.run("waiting", "five", sql, at(26), "a", "1", 0, policy);
    insert.run("pending", "six", sql, null, "a", "1", 1, policy);
    expect(await audit({ kind: "days" })).toEqual([
      { ts: at(26), queries: 2, sessions: 2 },
      { ts: at(25), queries: 1, sessions: 1 },
      { ts: at(24), queries: 1, sessions: 1 },
    ]);
    const ranges = [
      [at(24), at(25)],
      [at(26), at(27)],
    ];
    expect(await audit({ kind: "count", ranges })).toEqual({ queries: 3, sessions: 2 });
    expect(await audit({ kind: "count", ranges: [[at(25), at(24)]] })).toBeNull();
    const token = randomUUID();
    const file = { kind: "file", ranges, token, queries: 3, locale: "en-US", timeZone: "UTC" };
    expect(await audit({ ...file, format: "md", queries: 4 })).toBeNull();
    for (const format of ["md", "csv", "json"]) {
      let part = await audit({ ...file, format });
      expect(await audit({ kind: "next", token }, warehouse)).toBeNull();
      let data = "";
      while (!part.done) {
        data += part.data;
        part = await audit({ kind: "next", token });
      }
      expect(data).not.toMatch(/private|pending|waiting|other/);
      if (format === "json") {
        const rows = JSON.parse(data);
        expect(rows.map((row: { request_id: string }) => row.request_id)).toEqual([
          "old",
          "new",
          "tie",
        ]);
        expect(rows[0]).toMatchObject({ sql, approval: { source: "automatic" }, rows_returned: 1 });
        expect(rows[0].flags).toEqual([]);
        expect(rows[1].flags).toEqual(["Sensitive value"]);
        expect(rows[2].approval).toEqual({ source: "human", withoutAutoStop: true });
      } else {
        expect(data).toContain("-- note\r\n WHERE active[U+200B]");
        expect(data).toContain("Sensitive value");
        expect(data).toContain("Approved by you without auto-stop");
        if (format === "csv") expect(data).toContain(",'=A2,");
        else {
          expect(data).toContain("- Sessions: 2");
          expect(data).not.toContain("Evaluation: null");
        }
      }
    }
    await audit({ ...file, format: "json" });
    expect(await audit({ kind: "stop", token })).toEqual({});
    expect(await audit({ kind: "next", token })).toBeNull();
    const open = await audit({ ...file, format: "json" });
    expect(open.data).toContain("old");
    const away = { ...first, destinationRevision: "2", activation: randomUUID() };
    expect(
      await app.send({ command: "switchDatabase", expected: first.activation, profile: away }),
    ).toEqual({});
    expect(await audit({ kind: "days" }, away)).toEqual([]);
    const back = { ...first, activation: randomUUID() };
    expect(
      await app.send({ command: "switchDatabase", expected: away.activation, profile: back }),
    ).toEqual({});
    expect(await audit({ kind: "next", token })).toBeNull();
    const fresh = randomUUID();
    let part = await audit({ ...file, token: fresh, format: "json" });
    let text = "";
    while (!part.done) {
      text += part.data;
      part = await audit({ kind: "next", token: fresh });
    }
    expect(JSON.parse(text).map((row: { request_id: string }) => row.request_id)).toEqual([
      "old",
      "new",
      "tie",
    ]);
    await audit({ ...file, format: "json" });
    await app.send({ command: "setProfiles", profiles: [warehouse] });
    expect(await audit({ kind: "next", token })).toBeNull();
    expect(await audit({ kind: "days" })).toBeNull();
    expect(await audit({ ...file, format: "csv" })).toBeNull();
  });

  it("separates failed and unconfirmed changes and uses the window's local midnight", async () => {
    const app = await start(root(), [billing]);
    const audit = (input: object) => app.send({ command: "audit", ...scopeOf(billing), input });
    const insert = app.ctx.db.prepare(`INSERT INTO requests
      (id,created_at,session_id,sql,state,decided_at,expires_at,profile_id,destination_revision,
       released,result_json)
      VALUES (?,1,'s','UPDATE t SET x = 1','failed',?,3,'a','1',1,?)`);
    const midnight = Date.UTC(2026, 9, 25, 4);
    insert.run("lost", midnight - 1, JSON.stringify({ error: "execution_unknown" }));
    insert.run("failed", midnight, JSON.stringify({ error: "statement timeout" }));
    const file = {
      kind: "file",
      format: "md",
      ranges: [[midnight - 1, midnight + 1]],
      queries: 2,
      token: randomUUID(),
      timeZone: "America/New_York",
      locale: "fr-FR",
    };
    let data = "";
    for (
      let part = await audit(file);
      !part.done;
      part = await audit({ kind: "next", token: file.token })
    )
      data += part.data;
    expect(data).toContain("2 (1 Failed · 1 Unconfirmed)");
    expect(data).toContain("## 24 oct. 2026");
    expect(data).toContain("#### 23:59:59 · Unconfirmed");
    expect(data).toContain("## 25 oct. 2026");
    expect(data).toContain("#### 00:00:00 · Failed");
  });

  it("streams a file beyond the result export limit and keeps each control reply bounded", async () => {
    const app = await start(root(), [billing]);
    const audit = (input: object) => app.send({ command: "audit", ...scopeOf(billing), input });
    const queries = 1200;
    app.ctx.db
      .prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
      INSERT INTO requests (id,created_at,session_id,sql,state,decided_at,expires_at,profile_id,
        destination_revision,released,policy_json)
      SELECT 'q'||i,1,'session',?,'approved',2,3,'a','1',1,
        '{"sensitivity":{"pii":false,"value":false,"client":false}}' FROM seq`)
      .run(queries, `SELECT '${"𐐀".repeat(14500)}'`);
    const token = randomUUID();
    let part = await audit({
      kind: "file",
      format: "csv",
      queries,
      token,
      ranges: [[2, 3]],
      locale: "en-US",
      timeZone: "UTC",
    });
    let bytes = 0,
      lines = 0;
    while (!part.done) {
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(1024 * 1024);
      expect(part.data.isWellFormed()).toBe(true);
      bytes += Buffer.byteLength(part.data);
      lines += part.data.split("\n").length - 1;
      part = await audit({ kind: "next", token });
    }
    expect(bytes).toBeGreaterThan(64 * 1024 * 1024);
    expect(lines).toBe(queries + 1);
  }, 30000);

  it("pages a grant inventory larger than the native line limit", async () => {
    const profiles = Array.from({ length: 225 }, (_, i) => ({
      name: String(i),
      profileId: String(i).padStart(200, "\u0001"),
      destinationRevision: "\u0002".repeat(200),
    }));
    const app = await start(root(), profiles);
    const add = app.ctx.db.prepare("INSERT INTO grants VALUES (?, ?, ?, ?, ?, 1)");
    const expected = [];
    for (let i = 0; i < 2; i++) {
      const { registrationId } = app.accesses.register();
      for (const profile of profiles) {
        const generation = randomUUID();
        expected.push(generation);
        add.run(
          installationId,
          registrationId,
          profile.profileId,
          profile.destinationRevision,
          generation,
        );
      }
    }
    const seen = [];
    let after: string | undefined;
    do {
      const page = await app.send({ command: "grants", after });
      for (const grant of page.grants) seen.push(grant.generation);
      after = page.next;
    } while (after && seen.length <= expected.length);
    expect(seen).toEqual(expected.sort());
  });

  it("requires the live native owner and a complete directory before admission", async () => {
    const app = await start(root(), null);
    const { send, launch, sessions, ctx } = app;
    const access = app.accesses.register();
    const open = () =>
      sessions.open(InMemoryTransport.createLinkedPair()[0], access.registrationId);
    expect(open()).toBeUndefined();
    const attach = { command: "attach", profiles: [billing] };
    expect(await send({ command: "list" })).toBeNull();
    for (const bad of [
      { name: " " },
      { profileId: "" },
      { destinationRevision: "x\0" },
      { name: "a".repeat(201) },
    ])
      expect(await send({ ...attach, profiles: [{ ...billing, ...bad }] })).toBeNull();
    for (const key of Object.keys(launch))
      expect(await send(attach, { ...launch, [key]: randomUUID() })).toBeNull();
    const { deadline, ownerLease } = await send(attach);
    expect(await send(attach)).toBeNull();
    const { client } = await connect(app, access.secret);
    await client.callTool(label);
    const original = await call(client, propose, proposal);
    const [{ generation }] = await app.grants();
    const allow = { command: "decide", decision: "allow", generation };
    for (const key of Object.keys(launch))
      expect(await send(allow, { ...launch, [key]: randomUUID() })).toBeNull();
    const clock = vi.spyOn(ctx, "now").mockReturnValue(deadline - 1);
    const heartbeat = { command: "maintain", leases: [] };
    const extended = await send(heartbeat);
    expect(extended.deadline).toBeGreaterThan(deadline);
    clock.mockReturnValue(extended.deadline);
    expect(await send(heartbeat)).toBeNull();
    const revoke = { command: "revoke", registrationId: access.registrationId };
    expect(await send(revoke)).toBeNull();
    clock.mockReturnValue(deadline);
    expect(await send(allow)).toBeNull();
    expect(open()).toBeUndefined();
    expect((await client.callTool({ name: propose, arguments: proposal })).isError).toBe(true);
    clock.mockReturnValue(extended.deadline + 120_000);
    const resumed = await send(attach);
    expect(resumed.ownerLease).not.toBe(ownerLease);
    expect(await send(allow, launch, ownerLease)).toBeNull();
    expect(await send(allow)).toEqual({});
    expect(await call(client, propose, proposal)).toEqual(original);
    expect((await app.claim(billing)).requestId).toBe(original.requestId);
    expect(await send(revoke, launch, ownerLease)).toBeNull();
    expect(await send(revoke)).toEqual({});
    expect(await app.grants()).toEqual([]);
    await app.close();
    const next = await start(app.stateDir, [billing]);
    expect(get(next.ctx, original.requestId)?.policy).toMatchObject({ targetRejection: "revoke" });
  });

  it("shares one prompt across sessions, isolates grants and revokes an entire access after EOF", async () => {
    const app = await start(root(), [billing, warehouse]);
    const a = app.accesses.register();
    const b = app.accesses.register();
    const [first, second, other] = await Promise.all(
      [a, a, b].map((access) => connect(app, access.secret)),
    );
    for (const { client } of [first, second, other]) await client.callTool(label);
    const roster = await app.send({ command: "roster" });
    expect(
      roster.sessions.map((session: { registrationId: string }) => session.registrationId),
    ).toEqual([a.registrationId, a.registrationId, b.registrationId]);
    expect(JSON.stringify(roster)).not.toContain(a.secret);
    const tickets = await Promise.all(
      [first, second, other].map(({ client }) => call(client, propose, proposal)),
    );
    const separate = await call(first.client, propose, {
      ...proposal,
      target: warehouse.name,
      idempotency_key: "second",
    });
    const prompts = await app.grants();
    expect(prompts).toHaveLength(3);
    const { generation } = prompts.find(
      (p) => p.registrationId === a.registrationId && p.profileId === billing.profileId,
    )!;
    expect(
      await Promise.all(
        ["allow", "decline", "allow"].map((answer) => app.answer(answer, generation)),
      ),
    ).toEqual([{}, null, null]);
    expect(await app.claim(warehouse)).toBeNull();
    const lease = await app.claim(billing);
    expect(lease.generation).toBe(generation);
    expect(tickets.slice(0, 2).map((t) => t.requestId)).toContain(lease.requestId);
    await first.client.close();
    expect(await app.answer("withdraw", generation)).toEqual({});
    for (const { requestId } of tickets.slice(0, 2))
      expect(get(app.ctx, requestId)?.state).toBe("rejected");
    expect(() => markExecuting(app.ctx, lease.requestId, lease.leaseId)).toThrow();
    for (const p of prompts.filter((p) => p.generation !== generation))
      expect(await app.answer("allow", p.generation)).toEqual({});
    expect((await app.claim(warehouse)).requestId).toBe(separate.requestId);
    const waiting = await call(second.client, propose, { ...proposal, idempotency_key: "again" });
    const extra = await connect(app, a.secret);
    expect(await app.send({ command: "revoke", registrationId: a.registrationId })).toEqual({});
    for (const session of [second, extra])
      expect(app.sessions.registrationFor(session.sessionId)).toBeUndefined();
    for (const ticket of [separate, waiting])
      expect(get(app.ctx, ticket.requestId)?.state).toBe("rejected");
    expect(await app.grants()).toMatchObject([{ registrationId: b.registrationId }]);
    expect((await app.claim(billing)).requestId).toBe(tickets[2].requestId);
  });

  it("blocks approved and late outcomes even after regrant and wakes both reads at withdrawal", async () => {
    const { ctx, client, grants, answer, claim } = await labeled();
    const first = await call(client, propose, proposal);
    const [{ generation }] = await grants();
    await answer("allow", generation);
    const outcome = { status: "approved" as const, rows: ["canary"], fields: ["field"] };
    const approved = await claim(billing);
    resolve(ctx, first.requestId, approved.leaseId, outcome);
    expect((await call(client, propose, proposal)).terminal.rows).toEqual(outcome.rows);
    const input = { ...proposal, idempotency_key: "sent" };
    const sent = await call(client, propose, input);
    const { leaseId } = await claim(billing);
    markExecuting(ctx, sent.requestId, leaseId);
    const result = call(client, read, { request_id: sent.requestId, wait_ms: 25000 });
    const status = call(client, poll, { wait_ms: 25000 });
    await vi.waitFor(() => expect(ctx.waiters.size).toBe(2));
    expect(await answer("withdraw", generation)).toEqual({});
    expect(await result).toMatchObject({ state: "rejected" });
    expect(await status).toMatchObject({
      pending: 0,
      results: [{ state: "rejected" }, { state: "rejected" }],
    });
    resolve(ctx, sent.requestId, leaseId, outcome);
    expect(get(ctx, sent.requestId)?.result).toMatchObject({ rows: outcome.rows });
    await call(client, propose, { ...proposal, idempotency_key: "new" });
    expect((await grants())[0].generation).not.toBe(generation);
    expect(await answer("allow")).toEqual({});
    expect(await answer("withdraw", generation)).toBeNull();
    for (const [ticket, args] of [
      [first, proposal],
      [sent, input],
    ]) {
      const expected = {
        ...ticket,
        state: "rejected",
        terminal: { status: "rejected", gatekeeperWarnings: ["Database unavailable."] },
      };
      expect(await call(client, read, { request_id: ticket.requestId })).toEqual(expected);
      expect(await call(client, propose, args)).toEqual(expected);
    }
  });

  it("rechecks a replay if withdrawal commits between the tool handler and its reply", async () => {
    const { ctx, client, claim, answer } = await labeled();
    await call(client, propose, proposal);
    await answer("allow");
    const { requestId, leaseId, generation } = await claim(billing);
    resolve(ctx, requestId, leaseId, { status: "approved", rows: ["canary"], fields: [] });
    const original = requests.submit;
    vi.spyOn(requests, "submit").mockImplementationOnce((store, input) => {
      const result = original(store, input);
      queueMicrotask(() => queueTransaction(ctx, () => decide(ctx, generation, "withdraw")));
      return result;
    });
    expect(await call(client, propose, proposal)).toMatchObject({ state: "rejected" });
  });

  it("keeps a grant across idle roster removal, renewal and relaunch, reclaiming only unsent work", async () => {
    const dir = root();
    const app = await start(dir, [billing, warehouse]);
    const { ctx } = app;
    const { secret, registrationId } = app.accesses.register();
    const { client } = await connect(app, secret);
    await client.callTool(label);
    await call(client, propose, proposal);
    await app.answer("allow");
    const sent = await app.claim(billing);
    markExecuting(ctx, sent.requestId, sent.leaseId);
    await call(client, propose, { ...proposal, idempotency_key: "leased" });
    const first = await app.claim(billing);
    ctx.db.prepare("UPDATE requests SET lease_expires_at = 0 WHERE id = ?").run(first.requestId);
    const second = await app.claim(billing);
    expect(second.requestId).toBe(first.requestId);
    expect(second.leaseId).not.toBe(first.leaseId);
    const waiting = await call(client, propose, {
      ...proposal,
      target: warehouse.name,
      idempotency_key: "other",
    });
    ctx.db.exec("UPDATE sessions SET last_active = 0");
    const renewed = await app.send({ command: "renew", registrationId });
    app.peer.end();
    await vi.waitFor(() => expect(ctx.db.open).toBe(false));
    const next = await start(dir, [warehouse, { ...billing, name: "Invoices" }]);
    expect(await next.send({ command: "grants" }, app.launch)).toBeNull();
    const fresh = await connect(next, renewed.secret);
    expect(await call(fresh.client, poll)).toEqual({ pending: 0, results: [] });
    expect(await next.claim(billing)).toMatchObject({
      requestId: first.requestId,
      generation: first.generation,
    });
    expect(await next.claim(billing)).toBeNull();
    expect(get(next.ctx, sent.requestId)?.state).toBe("executing");
    expect(get(next.ctx, waiting.requestId)?.state).toBe("pending");
    await fresh.client.callTool(label);
    const request = await call(fresh.client, propose, { ...proposal, target: "Invoices" });
    expect(await next.grants()).toContainEqual(
      expect.objectContaining({ generation: first.generation, allowed: 1, pending: 1 }),
    );
    expect(await next.claim(billing)).toMatchObject({
      requestId: request.requestId,
      generation: first.generation,
    });
    await next.close();
    const replaced = await start(dir, [billing, warehouse], randomUUID());
    expect(await replaced.grants()).toEqual([]);
    for (const { requestId } of [request, waiting])
      expect(get(replaced.ctx, requestId)?.state).toBe("rejected");
  });

  it("drops stale prompts and grants on destination change, but rolls back invalid directories", async () => {
    const app = await labeled();
    const { client, ctx, send, answer, grants } = app;
    const first = await call(client, propose, proposal);
    const [{ generation }] = await grants();
    const replace = (profiles: Profile[]) => send({ command: "setProfiles", profiles });
    expect(await replace([billing, billing])).toBeNull();
    expect((await grants())[0].generation).toBe(generation);
    const revision = { ...billing, destinationRevision: "2" };
    expect(await replace([revision])).toEqual({});
    expect(await answer("allow", generation)).toBeNull();
    expect(get(ctx, first.requestId)?.state).toBe("rejected");
    const second = await call(client, propose, { ...proposal, idempotency_key: "second" });
    expect(await answer("allow")).toEqual({});
    expect(await replace([billing])).toEqual({});
    expect(get(ctx, second.requestId)?.state).toBe("rejected");
    expect(await grants()).toEqual([]);
    // Only the second request had a grant. Its decision survives the edit for the person.
    const history = { command: "history", ...scopeOf(billing) };
    expect((await send(history)).page).toEqual([]);
    expect(await send({ ...history, ...scopeOf(revision) })).toBeNull();
    expect(await replace([])).toEqual({});
    expect(await send(history)).toBeNull();
  });

  it("remembers closing or enabling Schema access per profile across restart", async () => {
    const dir = root();
    const other = { ...billing, profileId: "other", name: "Other", schemaAccess: true };
    const app = await start(dir, [{ ...billing, schemaAccess: false }, other]);
    const offers = async (server: typeof app) =>
      (await server.send({ command: "roster" })).modes.filter((m: { offer: number }) => m.offer);
    expect(await offers(app)).toMatchObject([{ profileId: billing.profileId }]);
    expect(
      await app.send({
        command: "dismissSchema",
        profileId: billing.profileId,
        destinationRevision: billing.destinationRevision,
      }),
    ).toEqual({});
    expect(await offers(app)).toEqual([]);
    await app.close();
    const next = await start(dir, [billing, { ...other, schemaAccess: false }]);
    expect(await offers(next)).toEqual([]);
  });

  it("refuses an app.sqlite its migrations did not write and leaves the file as it was", async () => {
    const dir = root();
    const app = await start(dir, [billing]);
    const access = app.accesses.register();
    const { client } = await connect(app, access.secret);
    await client.callTool(label);
    const { requestId } = await call(client, propose, proposal);
    await app.close();
    const path = join(dir, "app.sqlite");
    const stamp = (version: number) => {
      const db = new Database(path);
      try {
        db.pragma(`user_version = ${version}`);
      } finally {
        db.close();
      }
    };
    // Tables at version 0 come from before schema versions, a higher version from a newer app.
    for (const version of [0, 99]) {
      stamp(version);
      const before = fs.readFileSync(path);
      await expect(startAppService(options(dir))).rejects.toThrow(
        `Unsupported queue schema version ${version}.`,
      );
      expect(fs.readFileSync(path).equals(before)).toBe(true);
    }
    // Restore the queue as it existed at version 1, before feedback drafts and decision facts.
    const previous = new Database(path);
    previous.exec(`DROP TABLE last_activation;
      DROP TABLE schema_hints; DROP TABLE ask_questions; DROP TABLE messages; DROP TABLE conversations; DROP INDEX idx_ask_errors;
      DROP INDEX idx_ask_sessions; DROP INDEX idx_ask_told; ALTER TABLE requests DROP COLUMN told;
      ALTER TABLE sessions DROP COLUMN conversation_id; ALTER TABLE requests DROP COLUMN withheld;
      DROP TABLE schema_hint_closed; DROP TABLE feedback_drafts; DROP TABLE feedback_receipts;
      ALTER TABLE requests DROP COLUMN verdict; ALTER TABLE requests DROP COLUMN access;
      ALTER TABLE requests DROP COLUMN armed_mode`);
    previous.close();
    stamp(1);
    const next = await start(dir, [billing]);
    expect(next.ctx.db.pragma("user_version", { simple: true })).toBe(9);
    expect(get(next.ctx, requestId)?.state).toBe("pending");
    expect(next.ctx.db.prepare("SELECT registration_id FROM request_targets").pluck().get()).toBe(
      access.registrationId,
    );
  });

  it("refuses a file from before versions or from a newer app, leaving its bytes and folder as they were", async () => {
    const before = "CREATE TABLE requests (id TEXT PRIMARY KEY, connection TEXT)";
    const newer = "CREATE TABLE requests (id TEXT PRIMARY KEY); PRAGMA user_version = 99";
    for (const [journal, setup, version] of [
      ["delete", before, 0],
      ["wal", before, 0],
      ["delete", newer, 99],
      ["wal", newer, 99],
    ] as const) {
      const dir = root();
      const path = join(dir, "app.sqlite");
      const db = new Database(path);
      try {
        db.pragma(`journal_mode = ${journal}`);
        db.exec(setup);
      } finally {
        db.close();
      }
      fs.chmodSync(path, 0o600);
      const bytes = fs.readFileSync(path);
      expect(fs.readdirSync(dir)).toEqual(["app.sqlite"]);
      await expect(startAppService(options(dir))).rejects.toThrow(
        `Unsupported queue schema version ${version}.`,
      );
      expect(fs.readdirSync(dir)).toEqual(["app.sqlite"]);
      expect(fs.readFileSync(path).equals(bytes)).toBe(true);
    }
  });

  it("rolls back the reservation, audit and decision signal together", async () => {
    const { ctx, client, grants } = await labeled();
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
    const [{ generation }] = await grants();
    const decline = () => {
      expect(decide(ctx, generation, "decline")).toEqual({});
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
    const { ctx, client, grants, answer } = await labeled();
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
    const [{ generation }] = await grants();
    ctx.db.exec("UPDATE requests SET expires_at = 0");
    expect(await answer("allow", generation)).toBeNull();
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
    const { ctx, client, answer } = await labeled();
    const { requestId } = await call(client, propose, proposal);
    expect(await answer("allow")).toEqual({});
    const lease = claimNext(ctx, "native", 30_000, billing)!.leaseId!;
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
    ctx.db.prepare("UPDATE requests SET decided_at = ?").run(decidedAt! - 600_000);
    vi.spyOn(ctx, "now").mockReturnValue(decidedAt!);
    const purged = { status: "approved", rows: [], fields: [], rowCount: 1000, purged: true };
    expect((await call(client, read, args)).terminal).toEqual(purged);
    expect((await call(client, propose, proposal)).terminal).toEqual(purged);
    expect(
      ctx.db.prepare("SELECT length(result_json) FROM requests").pluck().get(),
    ).toBeGreaterThan(6_000_000);
  });

  it("never accepts a saved registration from another channel on the relay", async () => {
    const dir = root();
    const first = await start(dir, [billing]);
    const { registrationId, secret } = first.accesses.register();
    const { client } = await connect(first, secret);
    await client.callTool(label);
    const { requestId } = await call(client, propose, proposal);
    await first.answer("allow");
    expect(await first.grants()).toMatchObject([{ registrationId, allowed: 1 }]);
    first.ctx.db.prepare("UPDATE registrations SET channel='https' WHERE id=?").run(registrationId);
    await first.close();
    const app = await start(dir, [billing]);
    expect(await app.send({ command: "list" })).toEqual({
      accesses: [{ registrationId, channel: "https" }],
    });
    expect(app.accesses.authenticate(secret)).toBeUndefined();
    expect(await app.send({ command: "renew", registrationId })).toBeNull();
    expect(await app.grants()).toEqual([]);
    expect(get(app.ctx, requestId)?.state).toBe("rejected");
    await app.send({ command: "revoke", registrationId });
    expect(await app.send({ command: "list" })).toEqual({ accesses: [] });
  });

  it("accepts only strict commands and isolates registrations with identical client names", async () => {
    const app = await start(root());
    const { send } = app;
    for (const invalid of [
      { command: "register", channel: "https" },
      { command: "setIdentity", cert: "", key: "" },
      { command: "register", channel: "stdio" },
      { command: "list", extra: true },
      { command: "revoke", registrationId: "unknown" },
      { command: "openPairing" },
    ])
      expect(await send(invalid)).toBeNull();
    const register = { command: "register" };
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
    expect(app.accesses.authenticate(renewed.secret)).toBeUndefined();
    expect(await send({ command: "revoke", registrationId })).toEqual({});
    expect(await send({ command: "renew", registrationId })).toBeNull();
    expect(await send(list)).toEqual({ accesses: [accesses[1]] });
    expect((await send(register)).registrationId).not.toBe(registrationId);
    expect((await other.client.callTool(label)).isError).toBeFalsy();
  });

  it("keeps relay access and history through the Ask migration and revocation", async () => {
    const dir = root();
    const app = await start(dir, [billing, warehouse]);
    const agent = { harness: "claude-code", project: "Claude Code 2" };
    const { secret, registrationId } = await app.send({
      command: "register",
      agent,
    });
    const { client, sessionId } = await connect(app, secret);
    await client.callTool(label);
    const { requestId } = await call(client, propose, proposal);
    await app.answer("allow");
    await call(client, cancel, { request_id: requestId });
    const history = { command: "history", profileId: billing.profileId, destinationRevision: "1" };
    const entry = { ...agent, id: requestId, sessionLabel: label.arguments.label };
    const original = await app.send(history);
    expect(original.page).toMatchObject([entry]);
    entry.sessionLabel = "Compare invoices";
    await client.callTool({ name: label.name, arguments: { label: entry.sessionLabel } });
    expect((await app.send({ command: "roster" })).sessions).toMatchObject([
      { sessionId, label: entry.sessionLabel },
    ]);
    const renamed = await app.send(history);
    expect(renamed.page).toMatchObject([entry]);
    expect(renamed.labelRevision).not.toBe(original.labelRevision);
    expect(await app.send({ ...history, labelsFor: [requestId] })).toEqual([
      { sessionId, label: entry.sessionLabel },
    ]);
    expect(await app.send({ ...history, ...scopeOf(warehouse), labelsFor: [requestId] })).toEqual(
      [],
    );
    await client.callTool({ name: label.name, arguments: { label: entry.sessionLabel } });
    expect((await app.send(history)).labelRevision).toBe(renamed.labelRevision);

    // Simulate history written before the host supplied access names.
    app.ctx.db
      .prepare("UPDATE sessions SET project=NULL, harness=? WHERE session_id=?")
      .run(info.name, sessionId);
    const grants = await app.grants();
    expect(grants).toMatchObject([{ registrationId, allowed: 1 }]);
    await app.close();
    const previous = new Database(join(dir, "app.sqlite"));
    previous.exec(`DROP TABLE last_activation;
      DROP TABLE schema_hints; DROP TABLE ask_questions; DROP TABLE messages; DROP TABLE conversations; DROP INDEX idx_ask_errors;
      DROP INDEX idx_ask_sessions; DROP INDEX idx_ask_told; ALTER TABLE requests DROP COLUMN told;
      ALTER TABLE sessions DROP COLUMN conversation_id; ALTER TABLE requests DROP COLUMN withheld;
      PRAGMA user_version=5`);
    previous.close();
    const next = await start(dir, null);
    await next.send({
      command: "attach",
      profiles: [billing],
      agents: { [registrationId]: agent },
    });
    expect(next.ctx.db.pragma("user_version", { simple: true })).toBe(9);
    expect(await next.grants()).toEqual(grants);
    const fresh = await connect(next, secret);
    await fresh.client.callTool(label);
    expect(getSession(next.ctx, fresh.sessionId)).toMatchObject(agent);
    expect(await next.send({ command: "revoke", registrationId })).toEqual({});
    expect((await next.send(history)).page).toMatchObject([entry]);
  });

  it("keeps the registration across restart without pairing or carrying over a session", async () => {
    const dir = root();
    const app = await start(dir);
    const agent = { harness: "opencode", project: "OpenCode" };
    const access = await app.send({ command: "register", agent });
    const { client, sessionId } = await connect(app, access.secret);
    expect(client.getServerVersion()).toEqual({ name: "gatekeeper-app", version: app.version });
    expect(client.getInstructions()).not.toContain("Beekeeper");
    await checkTools(client);
    expect(getSession(app.ctx, sessionId)).toMatchObject({
      ...agent,
      sessionLabel: label.arguments.label,
      leftAt: null,
    });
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
  });

  it("registers presence once and checks the session binding on each call", async () => {
    const app = await start(root());
    const access = app.accesses.register();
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
    expect(app.accesses.authenticate(access.secret)).toBeUndefined();
    const fresh = await connect(app, renewed);
    expect(getSession(app.ctx, fresh.sessionId)?.sessionLabel).toBeNull();
    app.accesses.revoke(access.registrationId);
    expect(app.sessions.registrationFor(fresh.sessionId)).toBeUndefined();
    await expect(fresh.client.callTool(label)).rejects.toThrow();
    expect(getSession(app.ctx, fresh.sessionId)?.leftAt).toEqual(expect.any(Number));
  });

  it("keeps its queue, results, alert stamps and credentials across relaunch", async () => {
    const dir = root();
    const shared = createContext({ path: join(root(), "requests.db") });
    const expected = settings(shared.db);
    shared.db.close();

    const first = await start(dir);
    expect(settings(first.ctx.db)).toEqual(expected);
    const access = first.accesses.register();
    const id = seed(first.ctx, "app");
    const own = canaries(first.ctx.db);
    expect(own.alerts).toEqual([1234]);
    for (const launch of [1, 2]) {
      const app = launch === 1 ? first : await start(dir);
      expect(app.accesses.authenticate(access.secret)).toBe(access.registrationId);
      expect(get(app.ctx, id)?.result).toMatchObject({ rows: ["app"] });
      expect(canaries(app.ctx.db)).toEqual(own);
      await app.close();
    }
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
    const access = await app.send({ command: "register" });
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
    const next = await app.send({ command: "register" });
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
    const queueBusy = vi.fn();
    await expect(startAppService({ ...options(dir, other), queueBusy })).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    });
    await expect(startAppService({ ...options(other, dir), queueBusy })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    expect(queueBusy).toHaveBeenCalledTimes(1);
    await start(other);
    const access = app.accesses.register();
    await connect(app, access.secret);
    const pending = createConnection(app.socketPath);
    cleanup.push(() => pending.destroy());
    await once(pending, "connect");
    const closed = once(pending, "close");
    app.peer.end();
    await closed;
    await vi.waitFor(() => expect(app.ctx.db.open).toBe(false));
    expect(fs.existsSync(app.socketPath)).toBe(false);
  });

  it("sweeps at startup, every five seconds and on resume with one shared heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const hooks = process.listeners("SIGCONT");
    const dir = root();
    const app = await start(dir);
    const access = app.accesses.register();
    const a = await connect(app, access.secret);
    const b = await connect(app, access.secret);
    expect(vi.getTimerCount()).toBe(1);
    const pending = () => {
      const { request } = submit(app.ctx, { sessionId: "test", sql: "SELECT 1" });
      app.ctx.db.prepare("UPDATE requests SET expires_at = 0 WHERE id = ?").run(request.id);
      return request.id;
    };
    const ring = vi.spyOn(app.ctx, "ring");
    const first = pending();
    vi.advanceTimersByTime(4999);
    expect(get(app.ctx, first)?.state).toBe("pending");
    vi.advanceTimersByTime(1);
    expect(get(app.ctx, first)?.state).toBe("expired");
    expect(ring).toHaveBeenCalledTimes(1);
    // Two sweeps, one of them with the heartbeat of both sessions: nothing the host would show.
    vi.advanceTimersByTime(10_000);
    expect(ring).toHaveBeenCalledTimes(1);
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
