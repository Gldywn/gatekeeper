import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BROKER_HOST } from "../src/config.js";
import { startRuntime } from "../src/runtime.js";
import { SERVER_IDENTITY } from "../src/version.js";

const previous = process.env.GATEKEEPER_TEST_PLUGIN_1_2 === "1";
it(`pairs and reconnects with ${previous ? "the v1.2.0" : "the current"} BrokerClient`, async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "gk-"));
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  onTestFinished(() => {
    runtime?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const token = randomBytes(32).toString("base64url");
  const reservation = createServer().listen(0, BROKER_HOST);
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const url = `http://${BROKER_HOST}:${port}`;
  vi.stubEnv("GATEKEEPER_BROKER_PORT", String(port));
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "");
  vi.stubEnv("GATEKEEPER_DB", join(dir, "requests.db"));
  vi.stubEnv("GATEKEEPER_TOKEN", token);
  vi.stubEnv("GATEKEEPER_NOTIFY", "off");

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
  runtime = await startRuntime();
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
  runtime.close();
  runtime = await startRuntime();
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
