import { expect, it, vi } from "vitest";
import { commandRows, connectionError, controls, startEditor, statusText } from "./controls";

it("releases the native form when a draft cannot be read and allows another press", async () => {
  const form = {
    isConnected: true,
    inert: false,
    querySelector: vi.fn((selector: string) => selector.includes("data-control") || null),
  } as unknown as HTMLElement;
  const desktop = {
    __TAURI__: { core: { invoke: vi.fn() }, event: { listen: vi.fn() } },
    addEventListener: vi.fn(),
    connectionDraft: vi.fn(),
  };
  vi.stubGlobal("window", desktop);
  vi.stubGlobal("document", {
    querySelector: vi.fn(),
    querySelectorAll: () => [],
    addEventListener: vi.fn(),
  });
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
    },
  );
  try {
    await controls();
    const read = vi
      .fn()
      .mockResolvedValueOnce({ invalid: "ca" })
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue({ fields: {} });
    const finish = vi.fn(() => expect(form.inert).toBe(false));
    await startEditor({ session: "one", form, read, finish, rows: vi.fn() });
    expect(await desktop.connectionDraft("one", "save")).toBeNull();
    expect(finish).toHaveBeenCalledWith("save", { invalid: "ca" });
    expect(await desktop.connectionDraft("one", "test")).toBeNull();
    expect(finish).toHaveBeenCalledWith("test", { error: true });
    expect(await desktop.connectionDraft("one", "test")).toBe('{"fields":{}}');
    expect(read).toHaveBeenLastCalledWith(undefined, false);
    for (const [action, index, mode] of [
      ["test", 2, "require"],
      ["test", 1, "disable"],
      ["trust", 1, undefined],
    ] as const) {
      await startEditor({ session: "two", form, read, finish, rows: vi.fn() });
      expect(await desktop.connectionDraft("two", action, index)).toBe('{"fields":{}}');
      expect(form.querySelector).toHaveBeenCalledWith(
        `[data-control="${action}"][data-index="${index}"]:enabled`,
      );
      expect(read).toHaveBeenLastCalledWith(mode, action === "trust");
      expect(await desktop.connectionDraft("two", action, index)).toBeNull();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps all command bodies native and the move controls bounded", () => {
  const html = commandRows({ choices: [false, true, false], menu: 1, valid: true, editId: null });
  expect(html.match(/data-control="line"/g)).toHaveLength(3);
  expect(html.match(/Wait until it finishes/g)).toHaveLength(2);
  expect(html).toContain("Keep running");
  expect(html).toContain("Move up");
  expect(html).toContain("Move down");
  expect(html).toContain("Remove");
  const one = commandRows({ choices: [true], menu: 0, valid: true, editId: null });
  expect(one).not.toContain("Move");
  expect(one).not.toContain("input");
});

it("uses the transport address for readiness and the verified identity for TLS", () => {
  const address = { host: "127.0.0.1", port: 15432, serverName: "db.example.com" };
  const phase = (state: string) => ({ state, number: 2, total: 3 });
  const text = (state: string) => statusText(phase(state), address);
  expect(text("running")).toBe("Running command 2 of 3…");
  expect(text("waiting")).toBe("Waiting for host 127.0.0.1 on port 15432…");
  expect(text("taken")).toBe("127.0.0.1:15432 is already in use.");
  expect(text("timeout")).toBe(connectionError("unreachable", address));
  expect(statusText({ ...phase("connection"), cause: "verification" }, address)).toBe(
    "The server certificate doesn’t match db.example.com.",
  );
  expect(text("unexpected")).toBe("Connection failed");
  expect(text("unsupported")).toBe("This login shell isn't supported.");
  expect(text("command")).toBe("Command 2 failed.");
  expect(text("checking")).toBe("Checking server…");
  expect(text("connecting")).toBe("Connecting…");
});
