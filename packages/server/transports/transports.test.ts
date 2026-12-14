import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ROSTER_IDLE_TTL_MS } from "../src/config.js";
import { startRuntime } from "../src/runtime.js";
import type { RequestStore } from "../src/store.js";
import { listenHttp } from "./http.js";
import { listenSocket } from "./socket.js";

let runtime: Awaited<ReturnType<typeof startRuntime>>;
let store: RequestStore;
vi.mock("../src/broker.js", () => ({
  createBroker(queue: RequestStore) {
    store = queue;
    return Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, ready: () => void) => ready(),
      close() {},
    });
  },
}));

const cleanup: (() => unknown)[] = [];
const clientInfo = { name: "test", version: "0" };
const submit = { name: "submit_query", arguments: { sql: "SELECT 1", idempotency_key: "same" } };
const label = { name: "set_session_label", arguments: { label: "same" } };
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { clientInfo, protocolVersion: "2025-06-18", capabilities: {} },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

beforeEach(async () => {
  vi.stubEnv("GATEKEEPER_DB", ":memory:");
  vi.stubEnv("GATEKEEPER_TOKEN", "test-token");
  vi.stubEnv("GATEKEEPER_NOTIFY", "off");
  vi.stubEnv("GATEKEEPER_BROKER_PORT", "0");
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
  runtime = await startRuntime();
  store.markPaired();
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  runtime.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function http() {
  const listener = await listenHttp(runtime, (req) => req.headers["x-test"]?.toString());
  cleanup.push(listener.close);
  const connect = async () => {
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    const transport = new StreamableHTTPClientTransport(listener.url, {
      requestInit: { headers: { "x-test": "one" } },
    });
    await client.connect(transport);
    await client.callTool(label);
    return { client, transport };
  };
  const post = async (body: unknown, headers: Record<string, string>) => {
    const response = await fetch(listener.url, {
      method: "POST",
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
  return { connect, post };
}

it("checks access and the transport session before dispatch, including after DELETE", async () => {
  const { connect, post } = await http();
  const a = await connect();
  const b = await connect();
  const first = store.listSessions(null)[0];
  expect(first.project).toBeNull();
  expect(a.transport.sessionId).not.toBe(first.sessionId);
  const id = { "mcp-session-id": a.transport.sessionId! };
  const request = { jsonrpc: "2.0", id: 8, method: "tools/call", params: submit };
  const write = vi.spyOn(store, "submitNew");
  expect(await post(request, id)).toBe(401);
  expect(await post(request, { ...id, "x-test": "two" })).toBe(404);
  expect(await post(request, { ...id, "x-test": "one", origin: "null" })).toBe(403);
  expect(await post(request, { "x-test": "one" })).toBe(400);
  expect(await post(initialize, { "x-test": "one" })).toBe(200);
  expect(write).not.toHaveBeenCalled();

  for (const { client } of [a, b]) expect((await client.callTool(submit)).isError).toBeFalsy();
  const [ours, theirs] = write.mock.calls.map(([{ sessionId }]) => ({
    sessionId,
    ...store.listSessionRequests(sessionId)[0],
  }));
  expect(ours.id).not.toBe(theirs.id);
  for (const name of ["get_query_result", "cancel_query"]) {
    const reply = await b.client.callTool({ name, arguments: { request_id: ours.id } });
    expect(JSON.stringify(reply.content)).toContain("NOT_OWNER");
  }
  await a.transport.terminateSession();
  expect(store.getSession(ours.sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(await post(request, { ...id, "x-test": "one" })).toBe(404);
  expect(write).toHaveBeenCalledTimes(2);
  expect((await b.client.callTool(submit)).isError).toBeFalsy();
  expect(store.listSessionRequests(theirs.sessionId)).toHaveLength(1);
});

it("expires an idle HTTP session even with a heartbeat and an open event stream", async () => {
  const { connect, post } = await http();
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const heartbeat = vi.spyOn(store, "heartbeatSession");
  const { client, transport } = await connect();
  const { sessionId } = store.listSessions(null)[0];
  await vi.advanceTimersByTimeAsync(ROSTER_IDLE_TTL_MS - 1000);
  await client.ping();
  await vi.advanceTimersByTimeAsync(1000);
  expect(store.getSession(sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(heartbeat).toHaveBeenCalled();
  heartbeat.mockClear();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(heartbeat).not.toHaveBeenCalled();
  expect(await post(initialize, { "mcp-session-id": transport.sessionId!, "x-test": "one" })).toBe(
    404,
  );
  const replacement = await connect();
  expect(replacement.transport.sessionId).not.toEqual(transport.sessionId);
  expect((await replacement.client.callTool(submit)).isError).toBeFalsy();
  expect(store.listSessionRequests(sessionId)).toEqual([]);
});

const waiting = (id: number) => ({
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

it("closes a cancelled HTTP wait without cancelling the proposal", async () => {
  const { connect, post } = await http();
  const { client, transport } = await connect();
  await client.callTool(submit);
  const reads = vi.spyOn(store, "listSessionRequests");
  const headers = { "mcp-session-id": transport.sessionId!, "x-test": "one" };
  const pending = post(waiting(10), headers);
  await vi.waitFor(() => expect(reads).toHaveBeenCalled());
  expect(await post(cancel(10), headers)).toBe(202);
  expect(await pending).toBe(200);
  expect(store.listSessionRequests(store.listSessions(null)[0].sessionId)[0].state).toBe("pending");
});

function socketPath() {
  const dir = mkdtempSync(join(tmpdir(), "gk-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "mcp") };
}

it.skipIf(process.platform === "win32")(
  "accepts the previous minor over protocol 1 and refuses an unknown protocol before initialization",
  async () => {
    const { path, dir } = socketPath();
    chmodSync(dir, 0o755);
    await expect(listenSocket(runtime, path)).rejects.toThrow("Private");
    chmodSync(dir, 0o700);
    const listener = await listenSocket(runtime, path);
    cleanup.push(listener.close);
    const sessions = vi.spyOn(runtime, "createSession");
    const stream = (version: number, protocolVersion = "2025-06-18") => {
      const socket = createConnection(path);
      cleanup.push(() => socket.destroy());
      const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
      const request = { ...initialize, params: { ...initialize.params, protocolVersion } };
      socket.write(
        `Gatekeeper/${version} 1.1.0\n${JSON.stringify(request)}\n${JSON.stringify(initialized)}\n`,
      );
      return { socket, read: async () => (await reader.next()).value };
    };
    expect(await stream(2).read()).toBe("Unsupported");
    expect(sessions).not.toHaveBeenCalled();
    const a = stream(1);
    const b = stream(1, "2099-01-01");
    for (const [connection, expected] of [
      [a, "2025-06-18"],
      [b, "2025-11-25"],
    ] as const) {
      expect(await connection.read()).toBe("Gatekeeper/1");
      expect(JSON.parse(await connection.read()).result.protocolVersion).toBe(expected);
    }
    const [first, second] = sessions.mock.results.map((result) => result.value.sessionId);
    expect(first).not.toEqual(second);
    a.socket.end();
    await once(a.socket, "close");
    await vi.waitFor(() => expect(store.getSession(first)?.leftAt).toEqual(expect.any(Number)));
    expect(store.getSession(second)?.leftAt).toBeNull();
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
    cleanup.push(() => incompatible.close());
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    await expect(
      client.connect(new StdioClientTransport({ command, args: [path], stderr: "pipe" }), {
        timeout: 6500,
      }),
    ).rejects.toThrow("Update Gatekeeper");
    expect(frames.join("")).toBe("Gatekeeper/1 1.1.0\n");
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
        if (line === "Gatekeeper/1 Unknown") return socket.write("Gatekeeper/1\n");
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
    cleanup.push(() => service.close());
    const relay = new StdioClientTransport({ command, args: [path], stderr: "pipe" });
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
    const listener = await listenSocket(runtime, path);
    cleanup.push(listener.close);
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    const transport = new StdioClientTransport({ command, args: [path] });
    await client.connect(transport);
    await client.callTool(label);
    await client.callTool(submit);
    for (let id = 10; id < 140; id++) {
      await transport.send(waiting(id));
      await transport.send(cancel(id));
    }
    await client.ping();
    const { id, leaseId } = store.claimNext("test", 30000)!;
    const rows = Array(1000).fill({ values: Array(3000).fill(0) });
    store.resolve(id, leaseId!, { status: "approved", rows, fields: [] });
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
    const createSession = runtime.createSession;
    const sessions = vi.spyOn(runtime, "createSession");
    const write = vi.spyOn(store, "submitNew");
    let service = await listenSocket(runtime, path);
    cleanup.push(() => service.close());
    const client = new Client(clientInfo);
    cleanup.push(() => client.close());
    await client.connect(new StdioClientTransport({ command, args: [path] }), { timeout: 6500 });
    await client.callTool(label);
    await client.callTool(submit);
    const previous = write.mock.calls[0][0].sessionId;
    const original = store.listSessionRequests(previous)[0];
    write.mockClear();
    const lost = expect(
      client.callTool({ name: "run_query", arguments: { sql: "SELECT 1" } }),
    ).rejects.toThrow("Audit Trail");
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    await service.close();
    await lost;
    await expect(client.callTool(submit)).rejects.toThrow("unavailable");
    sessions.mockImplementationOnce((project) => {
      const session = createSession(project);
      session.server.server.registerCapabilities({ prompts: {} });
      return session;
    });
    service = await listenSocket(runtime, path);
    await vi.waitFor(() => expect(sessions).toHaveBeenCalledTimes(2), { timeout: 3000 });
    const fresh = sessions.mock.results[1].value.sessionId;
    await vi.waitFor(() => expect(store.getSession(fresh)).toBeTruthy());
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(await client.callTool(submit))).toContain("NO_SESSION_LABEL");
    expect(write).toHaveBeenCalledOnce();
    expect(store.listSessionRequests(fresh)).toEqual([]);
    await client.callTool(label);
    await client.callTool(submit);
    expect(store.listSessionRequests(fresh)[0].id).not.toBe(original.id);
    expect(store.get(original.id)?.state).toBe("pending");
  },
  30000,
);
