import { expect, it, vi } from "vitest";
import type { Profile } from "../src/profile";
import type { Snapshot } from "../src/review";

it("keeps the original Ask previews and details on their own database", async () => {
  vi.resetModules();
  vi.stubGlobal("document", {
    body: { dataset: { fixtures: "ask=ready&profiles=1&queue=0&history=0" } },
  });
  vi.stubGlobal("window", {});
  try {
    await import("./host");
    const shell = (action: string, args = {}) =>
      window.__TAURI__.core.invoke("shell", { action, ...args });
    const profile = async () => ((await shell("profiles")) as Profile[])[0];
    const list = ({ profileId, activation }: Profile) =>
      shell("ask", { input: { action: "list", profileId, activation } }) as Promise<{
        conversations: { id: string }[];
      }>;
    const first = await profile();
    const before = await list(first);
    expect(before.conversations).toHaveLength(2);
    const open = () =>
      shell("ask", { input: { action: "open", conversationId: before.conversations[0].id } });
    const content = await open();
    const change = ({ editId, profileId }: Profile, database: string) =>
      shell("switchDatabase", { editId, profileId, database });
    expect(await change(first, "analytics")).toEqual({ ok: true });
    const next = await profile();
    expect((await list(next)).conversations).toEqual([]);
    await expect(open()).rejects.toThrow("Unknown conversation");
    expect(await change(next, first.database)).toEqual({ ok: true });
    await expect(list(first)).rejects.toThrow("Database changed");
    expect(await list(await profile())).toEqual(before);
    expect(await open()).toEqual(content);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([0, 6])("keeps both receipts after %i minutes per approval", async (minutes) => {
  vi.resetModules();
  vi.stubGlobal("document", { body: { dataset: { fixtures: "story=invoices&profiles=1" } } });
  vi.stubGlobal("window", {});
  vi.useFakeTimers();
  try {
    await import("./host");
    const shell = (action: string, args = {}) =>
      window.__TAURI__.core.invoke("shell", { action, ...args });
    const queue = async () => ((await shell("accesses")) as Snapshot).reviews;
    const waiting = async () => {
      const [initial] = await queue();
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      const [current] = await queue();
      expect(current.expiresAt).toBeGreaterThan(Date.now());
      expect(current.reference === initial.reference).toBe(minutes === 0);
      return current;
    };
    const read = await waiting();
    const id = read.profileId;
    const [{ activation }] = (await shell("profiles")) as Profile[];
    await shell("review", { reference: read.reference, decision: "approve" });
    await vi.runAllTimersAsync();
    expect(await queue()).toHaveLength(0);
    expect(await shell("rows", { id, activation, requestId: read.id })).toMatchObject({
      rowCount: 4,
    });
    const write = await waiting();
    expect(write).toMatchObject({ verdict: "write", mode: "read", profileId: id });
    await shell("mode", { profileId: id, mode: "write" });
    await shell("review", { reference: (await queue())[0].reference, decision: "approve" });
    await vi.runAllTimersAsync();
    expect(await queue()).toHaveLength(0);
    expect(await shell("rows", { id, activation, requestId: write.id })).toMatchObject({
      affectedRows: 2,
      rows: [
        ["411", "void"],
        ["518", "void"],
      ],
    });
    const [{ editId }] = (await shell("profiles")) as Profile[];
    expect(await shell("switchDatabase", { profileId: id, editId, database: "analytics" })).toEqual(
      { ok: true },
    );
    await expect(shell("history", { id, activation })).rejects.toThrow("Database changed");
    await expect(shell("rows", { id, activation, requestId: read.id })).rejects.toThrow(
      "Database changed",
    );
    await expect(
      shell("ask", { input: { action: "list", profileId: id, activation } }),
    ).rejects.toThrow("Database changed");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
