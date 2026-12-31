import { expect, it, vi } from "vitest";
import { type Change, choose, type Proposal, permissions } from "../../service/src/marks";
import { currentEdits, type Edit } from "./corrections";
import { tableGrid, tabs } from "./models";
import {
  batch,
  byTable,
  catalogReader,
  countTables,
  dataRule,
  invalidTargets,
  permissionFinding,
  ruleSummary,
  savedRules,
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
it("never delivers a delayed read to a later connection on the same destination", async () => {
  const view = { isConnected: true } as HTMLElement;
  const access = { editId: "e", activation: "a", intent: null, attempt: null, needs: null };
  const profile = { profileId: "p", destinationRevision: "r", window: access } as Profile;
  let complete!: (rows: string[]) => void;
  const first = new Promise<string[]>((resolve) => {
    complete = resolve;
  });
  const invoke = vi.fn().mockReturnValueOnce(first).mockResolvedValue(["new"]);
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  try {
    const read = catalogReader<string[]>("suggest");
    const options = { agent: "codex-cli", checkOnly: false };
    const old = read(profile, view, options);
    for (const needs of ["opening", "edit", "connect"] as const) {
      profile.window = { ...access, needs, intent: "paused" };
      expect(await read(profile, view, options)).toBeUndefined();
    }
    profile.window = { ...access, intent: "paused" };
    expect(await read(profile, view, options)).toEqual(["new"]);
    complete(["old"]);
    expect(await old).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("checks revisions and targets independently of connection availability", () => {
  const catalog = {
    revision: "new",
    hasMemory: false,
    marks: [],
    tables: [{ ...phone, columns: ["phone"] }],
  };
  expect(invalidTargets(catalog, "new", [phone], true)).toBeUndefined();
  expect(invalidTargets(catalog, "old", [phone], true)).toBe("This proposal is out of date.");
  expect(invalidTargets(catalog, "new", [{ ...phone, column: "absent" }], false)).toBe(
    "This column is no longer available.",
  );
  expect(invalidTargets(catalog, "new", [{ ...phone, schema: "other" }], false)).toBe(
    "Unavailable",
  );
});

it("displays saved table marks and explicit column exceptions without claiming a live table", () => {
  const html = savedRules([
    { schema: "public", table: "contacts", property: "always_ask", value: true },
    { ...phone, property: "always_ask", value: false },
    { ...phone, column: "<address>", property: "personal_data", value: true },
  ]);
  expect(html).toContain("Always ask");
  expect(html).toContain("Standard checks");
  expect(html).toContain("&lt;address&gt;");
  expect(html).toContain("Personal data");
  expect(html).not.toContain("<button");
});

const item: Proposal = {
  id: "one",
  profileId: "sandbox",
  destinationRevision: "now",
  revision: null,
  agent: "Codex CLI",
  harness: "codex-cli",
  reason: "<img> & text",
  changes: [
    { ...phone, value: true, property: "personal_data", from: "ask" },
    { ...phone, value: false, property: "always_ask", from: "yes" },
    { ...phone, column: "a.<b>", property: "client_data", value: true, from: "ask" },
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
it("keeps Undo only while the answer and the table's mark are still the same", () => {
  const edit = (
    column: string,
    property: Edit["property"],
    answer: Edit["answer"],
    tableOn = false,
  ) => ({ column: { ...phone, column }, property, answer, past: ["yes"], tableOn }) satisfies Edit;
  const off = edit("phone", "personal_data", "ask", true);
  const no = edit("phone", "client_data", "no");
  const table = { schema: phone.schema, table: phone.table, property: off.property, value: true };
  const saved = (e: Edit) => choose(e.column, e.property, e.answer);
  const kept = (marks: Change[]) => currentEdits([off, no], { revision: "next", marks });
  const other = choose({ ...phone, column: "email" }, "client_data", "no");
  expect(kept([table, saved(off), saved(no), other])).toEqual([off, no]);
  // The exception went away: the column follows its table again.
  expect(kept([table, saved(no)])).toEqual([no]);
  // Off means nothing more than the usual checks, and that is not a No.
  expect(kept([table, saved(off), { ...saved(no), excluded: undefined }])).toEqual([off]);
  expect(kept([saved(no)])).toEqual([no]);
});

it("shows what each proposed change leads to, and never calls it a No", () => {
  const item = { id: "one", profileId: "sandbox", destinationRevision: "now", revision: null };
  const off = { ...phone, property: "personal_data", value: false, from: "yes" } as const;
  const html = batch({ ...item, remember: true, changes: [off] });
  expect(html).toContain("#ff646d");
  expect(html).toContain("You approved 3 reads held because");
  expect(html).toContain("More rejection options");
  expect(html).toMatch(/class="shift">Yes<svg.*<b>Ask the model<\/b>/);
  const always = { ...off, property: "always_ask", value: true, from: "ask" } as const;
  const ask = batch({ ...item, remember: true, changes: [always] });
  expect(ask).toContain("#6de5a4");
  expect(ask).toContain("You rejected 3 reads");
  expect(ask).toMatch(/class="shift">No<svg.*<b>Yes<\/b>/);
  const agent = { ...item, agent: "Codex CLI", harness: "codex-cli", reason: "Contacts" };
  const on = (from: "no" | "ask") => ({ ...off, value: true, from });
  expect(batch({ ...agent, changes: [on("no")] })).toMatch(/shift">No<svg.*<b>Yes<\/b>/);
  expect(batch({ ...agent, changes: [on("ask")] })).toMatch(/shift">Ask the model<svg.*<b>Yes/);
});

it("asks the same question in Permissions and in Adjust", () => {
  const html = dataRule("<phone>", "client_data", "no");
  expect(html).toContain('aria-label="Does &lt;phone&gt; contain company data?"');
  expect(html.match(/type="radio"/g)).toHaveLength(3);
  expect(html.match(/checked/g)).toHaveLength(1);
  expect(html).toMatch(/value="no" data-property="client_data" checked>No</);
  const names = (rule: string) =>
    new Set(Array.from(rule.matchAll(/ name="([^"]+)"/g), (m) => m[1]));
  // Two rows on one screen never share a group, or one choice would clear the other.
  expect(names(html).size).toBe(1);
  expect(names(html + dataRule("phone", "client_data", "ask")).size).toBe(2);
});

it("names a No where only saved rules can be shown", () => {
  expect(savedRules([choose(phone, "client_data", "no")])).toContain("Company data (No)");
  expect(savedRules([choose(phone, "client_data", "ask")])).toContain("Standard checks");
});
