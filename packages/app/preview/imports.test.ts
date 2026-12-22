import { expect, it, vi } from "vitest";
import type { Directory } from "../src/profile";

it("keeps each save and returns the first connection only when the import ends", async () => {
  vi.stubGlobal("document", { body: { dataset: { fixtures: "imports=standard&profiles=0" } } });
  vi.stubGlobal("window", {});
  try {
    const { finishImport } = await import("./host");
    const { candidates } = await import("./fixtures");
    const shell = (action: string, args = {}) =>
      window.__TAURI__.core.invoke("shell", { action, ...args });
    const results: Directory[] = [];
    await window.__TAURI__.event.listen("controls", ({ payload }) => {
      const { result } = JSON.parse(payload);
      if (result) results.push(result);
    });
    let first: string | null = null;
    for (const { color, readOnly, ...fields } of candidates("standard")) {
      const saved = (await shell("save", { fields, color, readOnly })) as Directory;
      first ??= saved.profileId;
    }
    const profiles = (await shell("profiles")) as Directory["profiles"];
    expect(profiles.map((p) => [p.name, p.settings.color, p.readOnly])).toEqual([
      ["Atlas", "Sky", true],
      ["Orders", "Mint", false],
      ["Ledger", "Honey", true],
    ]);
    expect(results).toHaveLength(0);
    finishImport({ profiles, profileId: first });
    await shell("editor", { session: "import" });
    await shell("editor", { session: "next" });
    expect(results).toEqual([{ profiles, profileId: profiles[0].profileId }]);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
