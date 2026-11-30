import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { listen } = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("./broker.js", () => ({
  createBroker: () => ({ listen, once: vi.fn(), off: vi.fn(), close: vi.fn() }),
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
  });
});
