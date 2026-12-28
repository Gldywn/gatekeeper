import { expect, it, vi } from "vitest";
import {
  commandRows,
  connectionError,
  controls,
  layout,
  startEditor,
  statusText,
} from "./controls";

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
    // A lock erases the output in the host, so no bar has anything left to show.
    const show = { remove: vi.fn() };
    const all = vi.spyOn(document, "querySelectorAll");
    all.mockReturnValueOnce([show] as unknown as NodeListOf<Element>);
    desktop.__TAURI__.event.listen.mock.calls[0][1]({ payload: '{"clear":true}' });
    expect(all).toHaveBeenNthCalledWith(1, ".opening .show, .before .opening");
    expect(show.remove).toHaveBeenCalledOnce();
    const read = vi
      .fn()
      .mockResolvedValueOnce({ invalid: "ca" })
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue({ fields: {} });
    const finish = vi.fn(() => expect(form.inert).toBe(false));
    const session = { session: "one", form, read, finish, rows: vi.fn(), editId: "before" };
    await startEditor(session);
    session.editId = "after";
    const rebinding = startEditor(session);
    expect(await desktop.connectionDraft("one", "save")).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(form.inert).toBe(false);
    await rebinding;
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
  expect(html.match(/data-control="(terminal|line)" data-index="\d+"/g)).toEqual(
    [0, 1, 2].flatMap((i) => [
      `data-control="terminal" data-index="${i}"`,
      `data-control="line" data-index="${i}"`,
    ]),
  );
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

// The page as an opening goes on and ends. The connection menu comes before the bar and names
// the attempt only while it runs. Every end but a failure takes the bar away.
it("leaves AppKit nothing of an opening that ended", async () => {
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  type Node = { is: string[]; dataset: Record<string, string> };
  let page: Node[] = [];
  const control = (kind: string) => ({
    is: ["[data-control]"],
    dataset: { control: kind },
    matches: () => false,
    closest: () => null,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 90, height: 24 }),
  });
  const show = (menu: string, bar?: string, ...controls: string[]) => {
    page = [{ is: ["[data-attempt]"], dataset: { attempt: menu } }];
    if (bar) page.push({ is: ["[data-attempt]", ".opening"], dataset: { attempt: bar } });
    page.push(...controls.map(control));
  };
  // The host refuses a layout that names no real attempt, and AppKit keeps the one before.
  let kept: { attempt?: string; controls: string[] } = { controls: [] };
  const invoke = vi.fn(async (_: string, args: Record<string, unknown>) => {
    const attempt = args.attempt as string | undefined;
    if (attempt !== undefined && attempt.length !== 36) throw Error("invalid attempt");
    kept = { attempt, controls: (args.areas as { kind: string }[]).map((area) => area.kind) };
  });
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  const label = { textContent: "Hide output" };
  const frame = {
    is: [".opening pre", ".opening pre:not([hidden])"],
    dataset: {},
    hidden: false,
    parentElement: { querySelector: () => label },
  };
  vi.stubGlobal("document", {
    querySelector: (selector: string) => page.find((n) => n.is.includes(selector)) ?? null,
    querySelectorAll: (selector: string) => page.filter((n) => n.is.includes(selector)),
  });
  const drawn = async () => {
    await layout().catch(() => {});
    return kept;
  };
  try {
    show(first, first, "output");
    expect(await drawn(), "running").toEqual({ attempt: first, controls: ["output"] });
    show("");
    expect(await drawn(), "ended").toEqual({ attempt: undefined, controls: [] });
    show("", first, "output", "retry");
    expect(await drawn(), "failed").toEqual({ attempt: first, controls: ["output", "retry"] });
    show(second, second);
    expect(await drawn(), "again").toEqual({ attempt: second, controls: [] });

    // An open frame stays with its text, and closes once a sheet or a dialog covers it.
    show(second, second, "output", "tail");
    page.push(frame);
    await drawn();
    expect(frame.hidden).toBe(false);
    show(second, second);
    page.push(frame);
    await drawn();
    expect(frame.hidden).toBe(true);
    expect(label.textContent).toBe("Show output");
  } finally {
    vi.unstubAllGlobals();
  }
});
