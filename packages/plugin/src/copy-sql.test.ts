import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const writeText = vi.hoisted(() => vi.fn());
vi.mock("@beekeeperstudio/plugin", () => ({
  appStorage: { getItem: vi.fn(), setItem: vi.fn() },
  log: { error: vi.fn() },
  addNotificationListener: vi.fn(),
  broadcast: {},
  clipboard: { writeText },
  getColumns: vi.fn(),
  getConnectionInfo: vi.fn(),
  openExternal: vi.fn(),
  runQuery: vi.fn(),
  setTabTitle: vi.fn(),
}));
vi.mock("./anim", () => ({ enter: vi.fn(), reveal: vi.fn(), pulse: vi.fn() }));

import { sqlBlockHtml } from "../../ui/src/render/queue";
import { Gatekeeper } from "./app";

// The button as the page holds it: its attribute read back as the HTML parser hands it over.
function button(sql: string) {
  const raw = /data-copy-sql="([^"]*)"/.exec(sqlBlockHtml(sql, false, "postgresql"))?.[1] ?? "";
  const copySql = raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
  return { dataset: { copySql }, classList: { add: vi.fn(), remove: vi.fn() }, innerHTML: "" };
}

describe("Copy SQL", () => {
  const app = Object.create(Gatekeeper.prototype);
  beforeAll(() => vi.stubGlobal("window", { setTimeout: vi.fn() }));
  afterAll(() => vi.unstubAllGlobals());

  // The check says the statement is on the clipboard: a reviewer who sees it pastes this one,
  // never the one copied before.
  it("hands over the exact statement and shows the check only once it is copied", async () => {
    const sql = "DELETE FROM t x\u00a0WHERE\u00a0false";
    let land = () => {};
    writeText.mockReturnValueOnce(new Promise<void>((resolve) => (land = resolve)));
    const copied = button(sql);
    const copying = app.copySql(copied);
    expect(writeText).toHaveBeenLastCalledWith(sql);
    expect(copied.classList.add).not.toHaveBeenCalled();
    land();
    await copying;
    expect(copied.classList.add).toHaveBeenCalledWith("copied");

    writeText.mockRejectedValueOnce(new Error("denied"));
    const refused = button(sql);
    await app.copySql(refused);
    expect(refused.classList.add).not.toHaveBeenCalled();
  });
});
