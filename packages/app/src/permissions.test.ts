import { expect, it, vi } from "vitest";
import { type Proposal, permissions } from "../../service/src/marks";
import { currentReceipts, undoValue } from "./corrections";
import { tableGrid, tabs } from "./models";
import {
  batch,
  byTable,
  catalogReader,
  countTables,
  permissionFinding,
  ruleSummary,
  tableHeading,
} from "./permissions";
import type { Profile } from "./profile";

it("distinguishes an empty catalog from filters with no matches in the table heading", () => {
  expect(tableHeading(0, false)).toBe(`${tableGrid}No tables found`);
  expect(tableHeading(0, true)).toBe(`${tableGrid}No matches`);
  expect(tableHeading(1, true)).toBe("1 table");
  expect(tableHeading(3, false)).toBe("3 tables");
});

it("shares active counts across visits and skips queued work after leaving", async () => {
  const invoke = vi.fn().mockResolvedValue(3);
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  try {
    const profile = { profileId: "a", destinationRevision: "1" } as Profile;
    const first = { isConnected: true };
    const next = { isConnected: true } as HTMLElement;
    const starts = [
      countTables(profile, first as HTMLElement),
      countTables({ ...profile }, next),
      countTables({ ...profile, destinationRevision: "2" }, next),
      countTables({ ...profile, profileId: "b" }, first as HTMLElement),
    ];
    first.isConnected = false;
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await Promise.all(starts)).toEqual([3, 3, 3, undefined]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await countTables(profile, next)).toBe(3);
    expect(invoke).toHaveBeenCalledTimes(3);
    invoke.mockResolvedValueOnce(null).mockRejectedValueOnce(Error());
    expect(await countTables(profile, next)).toBeNull();
    expect(await countTables(profile, next)).toBeUndefined();
    invoke.mockClear();
    const readSuggestions = catalogReader("suggest");
    const start = { agent: "codex-cli", checkOnly: false };
    await Promise.all([
      readSuggestions(profile, next, start),
      readSuggestions({ ...profile }, next, start),
      readSuggestions(profile, next, { ...start, checkOnly: true }),
      readSuggestions({ ...profile, profileId: "b" }, first as HTMLElement, start),
    ]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.map(([, body]) => body.input.checkOnly)).toEqual([false, true]);
  } finally {
    vi.unstubAllGlobals();
  }
});

const phone = { schema: "public", table: "contacts", column: "phone" };
const item: Proposal = {
  id: "one",
  profileId: "sandbox",
  destinationRevision: "now",
  revision: null,
  agent: "Codex CLI",
  harness: "codex-cli",
  reason: "<img> & text",
  changes: [
    { ...phone, value: true, property: "personal_data" },
    { ...phone, value: false, property: "always_ask" },
    { ...phone, column: "a.<b>", property: "client_data", value: true },
  ],
};
it("finds column-only rules without merging names across schemas", () => {
  const change = { ...phone, column: "<phone>", property: "personal_data", value: true } as const;
  const grouped = byTable([change, { ...change, schema: "billing" }]);
  expect(grouped.size).toBe(2);
  expect(ruleSummary([change])).toMatch(/&lt;phone&gt;.*Personal data/);
  expect(ruleSummary([])).toBe("");
});

it("renders one escaped batch with reductions first and independent overrides", () => {
  expect(tabs("permissions")).toMatch(/General.*Permissions.*Agents.*Decision model/);
  const html = batch(item);
  expect(html).toContain("Accept all 3 changes");
  expect(html).toContain("<blockquote><p>&lt;img&gt; &amp; text</p></blockquote>");
  expect(html).not.toContain("<img>");
  expect(html).toContain("a.&lt;b&gt;");
  expect(html.indexOf("Always ask")).toBeLessThan(html.indexOf("Personal data"));
  const read = permissions([
    ...item.changes,
    { schema: "public", table: "contacts", property: "always_ask", value: true },
  ]);
  expect(read(phone, "always_ask")).toBe(false);
  expect(read({ ...phone, column: "new" }, "always_ask")).toBe(true);
  expect(read(phone, "personal_data")).toBe(true);
});
it("labels data marks and separates unresolved reads", () => {
  const check = { unresolved: false, hits: item.changes };
  const text = permissionFinding(check);
  expect(text.match(/title="public\.contacts\.phone"/g)).toHaveLength(1);
  for (const label of ["Always ask", "Personal data", "Company data"])
    expect(text).toContain(`role="img" aria-label="${label}" data-tip="${label}"`);
  expect(text).not.toContain("change-symbol");
  expect(text).toContain("a.&lt;b&gt;");
  expect(text).not.toContain("<b>");
  const refreshing = permissionFinding({ ...check, refreshing: true });
  expect(refreshing).toContain('aria-busy="true"');
  expect(refreshing).toContain("Personal data");
  expect(refreshing).toContain("Company data");
  expect(permissionFinding({ unresolved: true, hits: [] })).toContain(
    "Can’t tell which tables or columns this query reads.",
  );
  const uncertain = (hits: typeof item.changes) => permissionFinding({ hits, unresolved: true });
  expect(uncertain(item.changes.slice(0, 2))).toContain(
    "Can’t tell if this query reads this column.",
  );
  expect(uncertain(item.changes)).toContain("Can’t tell which of these columns this query reads.");
  expect(uncertain([{ ...item.changes[0], column: undefined }])).toContain(
    "which columns this query reads from this table.",
  );
  expect(permissionFinding({ unresolved: false, hits: [] })).toBe("");
});
it("keeps the direction and original setting for each receipt", () => {
  const off = {
    ...phone,
    property: "personal_data" as const,
    value: false,
    prior: true,
    tableDefault: true,
  };
  const on = {
    ...phone,
    property: "client_data" as const,
    value: true,
    prior: false,
    tableDefault: false,
  };
  expect(undoValue([off, on], off)).toBe(true);
  expect(undoValue([off, on], on)).toBe(false);
  const table = { schema: phone.schema, table: phone.table, property: off.property, value: true };
  const rules = { revision: "next", marks: [table, off, on, { ...on, column: "email" }] };
  expect(currentReceipts([off, on], rules)).toEqual([off, on]);
  expect(currentReceipts([off, on], { ...rules, marks: [table, on] })).toEqual([on]);
  expect(currentReceipts([off, on], { ...rules, marks: [on] })).toEqual([on]);
  const backOn = { ...off, value: true };
  expect(undoValue([off, backOn], off)).toBe(true);
  expect(undoValue([backOn], backOn)).toBe(true);
  const item = {
    id: "one",
    profileId: "sandbox",
    destinationRevision: "now",
    revision: null,
  };
  const html = batch({ ...item, remember: true, changes: [off] });
  expect(html).toContain("#ff646d");
  expect(html).toContain("You approved 3 reads held because");
  expect(html).toContain("More rejection options");
  const ask = batch({ ...item, remember: true, changes: [{ ...on, property: "always_ask" }] });
  expect(ask).toContain("#6de5a4");
  expect(ask).toContain("You rejected 3 reads");
});
