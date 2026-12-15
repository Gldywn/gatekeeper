import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_HEARTBEAT_MS, SWEEP_INTERVAL_MS } from "./config.js";
import type { RequestStore } from "./store.js";

const { listen, close } = vi.hoisted(() => ({ listen: vi.fn(), close: vi.fn() }));
let store: RequestStore;
vi.mock("./broker.js", () => ({
  createBroker: (queue: RequestStore) => {
    store = queue;
    return Object.assign(new EventEmitter(), { listen, close });
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    start = async () => {};
    send = async () => {};
    close = async () => {};
  },
}));

// The entry runs main() on import, so each case imports a fresh copy under its own environment,
// then runs the clock past the rebind delay.
async function start(port: string): Promise<void> {
  vi.stubEnv("GATEKEEPER_BROKER_PORT", port);
  vi.resetModules();
  await import("./index.js");
  await vi.advanceTimersByTimeAsync(5_000);
}

beforeEach(() => {
  vi.useFakeTimers();
  listen.mockReset();
  close.mockClear();
  vi.stubEnv("GATEKEEPER_DB", ":memory:");
  vi.stubEnv("GATEKEEPER_TOKEN", "test-token");
  vi.stubEnv("GATEKEEPER_NOTIFY", "off");
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
  // The server exits when stdin ends or on a signal: the test worker must not go with it.
  vi.spyOn(process.stdin, "on").mockReturnValue(process.stdin);
  vi.spyOn(process, "on").mockReturnValue(process);
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("server entry", () => {
  it("catches up when the broker starts or receives SIGCONT", async () => {
    vi.stubEnv("GATEKEEPER_BROKER_PORT", "15999");
    listen.mockImplementation((_port, _host, onListening: () => void) => {
      vi.spyOn(store, "sweep");
      onListening();
    });
    const { startRuntime } = await import("./runtime.js");
    const runtime = await startRuntime();
    expect(store.sweep).toHaveBeenCalledOnce();
    const resume = vi.mocked(process.on).mock.calls.find(([event]) => event === "SIGCONT")!;
    resume[1]();
    expect(store.sweep).toHaveBeenCalledTimes(2);
    runtime.close();
  });

  it("never listens with the broker off, not even to take over later", async () => {
    await start("off");
    expect(listen).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("no broker"));
    expect(console.error).toHaveBeenCalledWith("[gatekeeper] MCP server ready on stdio");
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("listens on a numeric port", async () => {
    listen.mockImplementation((_port, _host, onListening: () => void) => onListening());
    await start("15999");
    expect(listen).toHaveBeenCalledWith(15999, "127.0.0.1", expect.any(Function));
    expect(console.error).toHaveBeenCalledWith("[gatekeeper] MCP server ready on stdio");
    expect(process.exit).not.toHaveBeenCalled();

    const end = vi.mocked(process.stdin.on).mock.calls.find(([event]) => event === "end")!;
    await end[1]();
    expect(close).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("drops each failed listen callback before retrying the broker port", async () => {
    const listeners: number[] = [];
    listen.mockImplementation(function (this: EventEmitter, _port, _host, onListening) {
      // Node's listen callback stays registered until the first successful bind.
      this.once("listening", onListening);
      listeners.push(this.listenerCount("listening"));
      if (listeners.length < 3) this.emit("error", { code: "EADDRINUSE" });
      else this.emit("listening");
    });
    await start("15999");
    expect(listeners).toEqual([1, 1, 1]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("took over the broker"));
  });
});

it("shares the broker queue and sweep but closes each MCP session independently", async () => {
  vi.stubEnv("GATEKEEPER_BROKER_PORT", "15999");
  listen.mockImplementation((_port, _host, onListening: () => void) => onListening());
  const { startRuntime } = await import("./runtime.js");
  const runtime = await startRuntime();
  store.markPaired();
  const sweep = vi.spyOn(store, "sweep");
  const heartbeat = vi.spyOn(store, "heartbeatSession");

  async function connect(label: string) {
    const { server, sessionId } = runtime.createSession();
    const client = new Client({ name: "test", version: "0" });
    const [remote, local] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(local), client.connect(remote)]);
    await client.callTool({ name: "set_session_label", arguments: { label } });
    const submit = () =>
      client.callTool({
        name: "submit_query",
        arguments: { sql: "SELECT 1", idempotency_key: "same" },
      });
    await submit();
    return { client, sessionId, submit };
  }

  const a = await connect("one");
  const b = await connect("two");
  expect(vi.getTimerCount()).toBe(2); // One sweep and one heartbeat for both clients.
  expect(listen).toHaveBeenCalledOnce();
  expect(store.getSession(a.sessionId)?.sessionLabel).toBe("one");
  expect(store.getSession(b.sessionId)?.sessionLabel).toBe("two");
  const first = store.listSessionRequests(a.sessionId)[0];
  const second = store.listSessionRequests(b.sessionId)[0];
  expect(first.id).not.toBe(second.id);
  expect(() => store.getForSession(first.id, b.sessionId)).toThrow("NOT_OWNER");

  const reads = vi.spyOn(store, "getForSession");
  const waiting = a.client.callTool({
    name: "get_query_result",
    arguments: { request_id: first.id, wait_ms: 5000 },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toHaveBeenCalledOnce();
  const disconnected = expect(waiting).rejects.toThrow();
  await a.client.close();
  await disconnected;
  expect(store.getSession(a.sessionId)?.leftAt).toEqual(expect.any(Number));
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(SESSION_HEARTBEAT_MS);
  expect(reads).toHaveBeenCalledOnce();
  expect(heartbeat.mock.calls).toEqual([[b.sessionId]]);
  expect(sweep).toHaveBeenCalledTimes(Math.floor(SESSION_HEARTBEAT_MS / SWEEP_INTERVAL_MS));
  expect((await b.submit()).isError).toBeFalsy();
  expect(store.listSessionRequests(b.sessionId)).toEqual([second]);
  await b.client.close();
  runtime.close();
  expect(close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
