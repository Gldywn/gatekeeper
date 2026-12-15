import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request, Server } from "node:http";
import { type AddressInfo, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BROKER_HOST, SWEEP_INTERVAL_MS } from "../src/config.js";
import { RequestStore } from "../src/store.js";
import { SERVER_IDENTITY } from "../src/version.js";
import { startBeekeeper } from "./beekeeper.js";
import * as channel from "./private.js";
import { MAX_INPUT } from "./protocol.js";

const windows = process.platform === "win32";
let dir: string;
let path: string;
let url: string;
let token: string;
let service: Awaited<ReturnType<typeof startBeekeeper>> | undefined;
let inspect: string;

beforeAll(() => {
  if (!windows) return;
  const csc = join(
    process.env.SystemRoot!,
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  execFileSync(csc, ["/nologo", "pipe.cs"], { cwd: import.meta.dirname, windowsHide: true });
  const build = mkdtempSync(join(tmpdir(), "gk-pipe-"));
  inspect = join(build, "inspect.exe");
  execFileSync(csc, ["/nologo", `/out:${inspect}`, "pipe.test.cs"], {
    cwd: import.meta.dirname,
    windowsHide: true,
  });
  return () => rmSync(build, { recursive: true, force: true });
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gk-"));
  path = windows ? `\\\\.\\pipe\\gatekeeper-${randomUUID()}` : join(dir, "relay");
  token = randomBytes(32).toString("base64url");
  const reservation = createServer().listen(0, BROKER_HOST);
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  url = `http://${BROKER_HOST}:${port}`;
  vi.stubEnv("GATEKEEPER_BROKER_PORT", String(port));
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
  vi.stubEnv("GATEKEEPER_DB", join(dir, "requests.db"));
  vi.stubEnv("GATEKEEPER_TOKEN", token);
  vi.stubEnv("GATEKEEPER_NOTIFY", "off");
});

afterEach(async () => {
  await service?.close();
  service = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function probe(message: string) {
  const socket = createConnection(path);
  try {
    await once(socket, "connect");
    socket.write(message);
    let response = "";
    for await (const chunk of socket) response += chunk;
    return response;
  } finally {
    socket.destroy();
  }
}

it("keeps the broker and cleanup running with no relay or plugin and reports the startup mode", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const sweep = vi.spyOn(RequestStore.prototype, "sweep");
  service = await startBeekeeper(path);
  await expect(channel.listenPrivate(path, async () => {})).rejects.toThrow();
  if (windows) execFileSync(inspect, [basename(path)], { windowsHide: true });
  else expect(statSync(path).mode & 0o777).toBe(0o600);
  const cancelled = createConnection(path);
  await once(cancelled, "connect");
  cancelled.destroy();
  vi.stubEnv("GATEKEEPER_NOTIFY", "sound");
  const [a, b] = await Promise.all([probe('{"notify":"off"}\n'), probe('{"notify":"sound"}\n')]);
  expect(JSON.parse(a)).toEqual({ notify: "off", notifyMismatch: false });
  expect(JSON.parse(b)).toEqual({ notify: "off", notifyMismatch: true });
  expect(await probe('{"method":"initialize"}\n')).toBe("");
  expect(await probe(" ".repeat(MAX_INPUT + 1))).toBe("");
  vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
  expect(sweep).toHaveBeenCalledTimes(2);
  expect((await fetch(`${url}/pair/status`)).status).toBe(200);
  const idle = createConnection(path);
  await once(idle, "connect");
  const closed = new Promise<void>((resolve) =>
    idle.on("error", () => {}).on("close", () => resolve()),
  );
  await service.close();
  expect(await service.closed).toEqual({ listenerLost: false });
  await closed;
  await expect(fetch(`${url}/pair/status`)).rejects.toThrow();
  await expect(probe("\n")).rejects.toThrow();
  vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
  expect(sweep).toHaveBeenCalledTimes(2);
});

it("reports a lost listener after releasing the broker", async () => {
  const close = vi.fn(async () => {});
  vi.spyOn(channel, "listenPrivate").mockResolvedValueOnce({ close, closed: Promise.resolve() });
  service = await startBeekeeper(path);
  expect(await service.closed).toEqual({ listenerLost: true });
  expect(close).toHaveBeenCalledOnce();
  await expect(fetch(`${url}/pair/status`)).rejects.toThrow();
});

it("never opens a relay channel without the broker or takes a development socket", async () => {
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", path);
  await expect(startBeekeeper(path)).rejects.toThrow("Broker port required");
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
  service = await startBeekeeper(path);
  await expect(startBeekeeper(path)).rejects.toThrow("Broker port unavailable");
  expect((await fetch(`${url}/pair/status`)).status).toBe(200);
});

it("releases the broker when the private listener cannot start", async () => {
  // The runtime tightens the database directory, so use a separate socket directory.
  const other = mkdtempSync(join(dir, "open-"));
  if (!windows) chmodSync(other, 0o755);
  await expect(startBeekeeper(join(other, "relay"))).rejects.toThrow();
  service = await startBeekeeper(path);
});

it.each(["complete", "stalled"])("drains a %s plugin upload on shutdown", async (state) => {
  const started = vi.spyOn(RequestStore.prototype, "markPaired");
  service = await startBeekeeper(path);
  const stop = vi.spyOn(Server.prototype, "close");
  const upload = request(`${url}/host/lease`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Gatekeeper-Host": "plugin_test",
      Connection: "close",
    },
  });
  try {
    upload.write('{"connection":');
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closing = service.close();
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    if (state === "stalled") {
      const disconnected = once(upload, "error");
      vi.advanceTimersByTime(15_000);
      await Promise.all([closing, disconnected]);
      return;
    }
    const response = once(upload, "response");
    upload.end('{"connectionName":"test","databaseType":"postgresql","databaseName":"test"}}');
    const [reply] = await response;
    reply.resume();
    await closing;
    expect(reply.statusCode).toBe(200);
  } finally {
    upload.destroy();
  }
});

const previous = process.env.GATEKEEPER_TEST_PLUGIN_1_2 === "1";
it(`pairs and reconnects with ${previous ? "the v1.2.0" : "the current"} BrokerClient`, async () => {
  const source = previous
    ? "../../../.scratch/plugin-v1.2.0/packages/plugin/src/net/broker.ts"
    : "../../plugin/src/net/broker.ts";
  const { BrokerClient } = await import(new URL(source, import.meta.url).href);
  const storage = new Map<string, string>();
  let page = "";
  const client = () =>
    new BrokerClient({
      baseUrl: url,
      tokenKey: "token",
      storage: {
        get: async ({ key }: { key: string }) => storage.get(key),
        set: async ({ key, value }: { key: string; value: string }) => storage.set(key, value),
      },
      open: async (target: string) => {
        expect(target).toBe(`${url}/pair`);
        const response = await fetch(target);
        expect(response.headers.has("access-control-allow-origin")).toBe(false);
        page = await response.text();
      },
    });
  service = await startBeekeeper(path);
  const plugin = client();
  expect(await plugin.probe()).toBe(true);
  expect((await fetch(`${url}/sessions`)).status).toBe(401);
  await plugin.openPairingPage();
  const code = page.match(/class="code">(\d{6})</)?.[1];
  expect(Boolean(code)).toBe(true);
  expect(await plugin.exchange(code)).toEqual({ ok: true });
  expect(storage.get("token") === token).toBe(true);
  expect((await plugin.exchange(code)).ok).toBe(false);
  expect(await plugin.sessions()).toEqual([]);
  await plugin.openPairingPage();
  expect(page.includes('class="code"')).toBe(false);
  await service.close();
  service = await startBeekeeper(path);
  const reloaded = client();
  expect(await reloaded.paired()).toBe(true);
  await reloaded.postConnection({
    connectionName: "test",
    databaseType: "postgresql",
    databaseName: "test",
  });
  // The first poll can still use an HTTP connection that the old broker just closed.
  await vi.waitFor(async () => {
    const pending = await reloaded.pending("test");
    expect(pending.status).toBe(204);
    expect(JSON.parse(decodeURIComponent(pending.serverIdentity))).toEqual(SERVER_IDENTITY);
  });
});
