import { expect, it, vi } from "vitest";
import type { Snapshot } from "../src/review";

it("shows the four invoices before asking for the write and keeps both receipts", async () => {
  vi.stubGlobal("document", { body: { dataset: { fixtures: "story=invoices&profiles=1" } } });
  vi.stubGlobal("window", {});
  vi.useFakeTimers();
  try {
    await import("./host");
    const shell = (action: string, args = {}) =>
      window.__TAURI__.core.invoke("shell", { action, ...args });
    const queue = async () => ((await shell("accesses")) as Snapshot).reviews;
    const [read] = await queue();
    const id = read.profileId;
    await shell("review", { reference: read.reference, decision: "approve" });
    await vi.runAllTimersAsync();
    expect(await queue()).toHaveLength(0);
    expect(await shell("rows", { id, requestId: read.id })).toMatchObject({ rowCount: 4 });
    const [write] = await queue();
    expect(write).toMatchObject({ verdict: "write", mode: "read", profileId: id });
    await shell("mode", { profileId: id, mode: "write" });
    await shell("review", { reference: (await queue())[0].reference, decision: "approve" });
    await vi.runAllTimersAsync();
    expect(await queue()).toHaveLength(0);
    expect(await shell("rows", { id, requestId: write.id })).toMatchObject({
      affectedRows: 2,
      rows: [
        ["411", "void"],
        ["518", "void"],
      ],
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
