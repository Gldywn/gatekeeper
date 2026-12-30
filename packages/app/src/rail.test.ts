import { expect, it } from "vitest";
import { cells, labeled, moved } from "./rail";

it("inserts on either edge without activating a neighbour or changing colliding marks", () => {
  const ids = ["first", "second", "third"];
  expect(moved(ids, "third", 1)).toEqual(["first", "third", "second"]);
  expect(moved(ids, "first", 3)).toEqual(["second", "third", "first"]);
  expect(moved(ids, "second", 0)).toEqual(["second", "first", "third"]);
  for (const gap of [-1, 1, 2, 4]) expect(moved(ids, "second", gap)).toBeUndefined();
  expect(moved(ids, "missing", 0)).toBeUndefined();
  const rows = [
    { profileId: "first", name: "Atlas", railPosition: 7, pending: 2 },
    { profileId: "second", name: "ATLAS", railPosition: 0 },
    { profileId: "third", name: "New" },
  ];
  const html = cells(rows, "first");
  expect(Array.from(html.matchAll(/data-profile="(.*?)"/g), (match) => match[1])).toEqual([
    "second",
    "first",
    "third",
  ]);
  expect(Array.from(html.matchAll(/<gk-initials>(.*?)</g), (match) => match[1])).toEqual([
    "A1",
    "A",
    "N",
  ]);
  expect(html).toMatch(
    /data-profile="first">\s*<button [^>]+aria-current="true".*?class="count">2/s,
  );
  expect(rows.map((p) => p.profileId)).toEqual(ids);
  expect(cells(rows.slice(0, 1))).not.toContain("aria-keyshortcuts");
});

it("distinguishes similar connection names and escapes both the name and the mark", () => {
  const html = cells(
    ["Billing", "billing eu", "Billing UK", "Billing US", "local", "<tag>"].map((name, i) => ({
      profileId: String(i),
      name,
    })),
  );
  for (const mark of ["B", "EU", "UK", "US", "L", "&lt;"])
    expect(html).toContain(`<gk-initials>${mark}</gk-initials>`);
  expect(html).toContain("&lt;tag&gt;");
  expect(html).not.toContain("<tag>");
});

function marks(...names: string[]) {
  const html = cells(names.map((name, i) => ({ name, profileId: String(i) })));
  return Array.from(html.matchAll(/<gk-initials>([^<]+)</g), (match) => match[1]);
}

it("combines the initial and the distinguishing letter when suffixes collide", () => {
  expect(marks("Billing EU", "Billing US", "Orders EU", "Orders US")).toEqual([
    "BE",
    "BU",
    "OE",
    "OU",
  ]);
});

it("reserves distinct marks before numbering case variants or further collisions", () => {
  expect(marks("1", "Billing", "billing", "Billing 1", "Billing 2")).toEqual([
    "1",
    "B",
    "B3",
    "B1",
    "B2",
  ]);
  const many = marks(
    "Billing EU",
    "Billing UK",
    "Billing US",
    "Orders EU",
    "Orders UK",
    "Orders US",
  );
  expect(new Set(many).size).toBe(many.length);
});

it("keeps the selection on the original identity after rename and name reuse", () => {
  const html = cells(
    [
      { profileId: "new", name: "Billing" },
      { profileId: "old", name: "Accounts" },
    ],
    "old",
  );
  expect(html.match(/aria-current/g)).toHaveLength(1);
  expect(html).toMatch(/data-profile="old">\s*<button [^>]+aria-current="true"/);
  expect(html).not.toContain("disabled");
});

it("shows only active modes under each connection", () => {
  const armed = cells([
    { profileId: "a", name: "Sandbox", pending: 2, connected: true, mode: "write", auto: true },
  ]);
  expect(armed).toContain('class="count">2');
  expect(armed).toContain('aria-label="Connected"');
  expect(armed).toContain("Write");
  expect(armed).toContain("Auto mode");
  expect(cells([{ profileId: "b", name: "Local" }])).not.toContain("Auto mode");
  expect(cells([{ profileId: "b", name: "Local", pending: 0 }])).not.toMatch(
    /count|Connected|Write/,
  );
});

it("uses the tag for the letters and color, and a lock for protection only", () => {
  const rows = ["Billing", "Billing", "Atlas", "Atlas"].map((name, i) => ({
    profileId: String(i),
    name,
    readOnly: i === 3,
    tag: [
      { name: "Prod", color: "Rose" },
      { name: "Dev", color: "Mint" },
    ][i],
  }));
  expect(labeled(rows).map((p) => p.label)).toEqual(["BP", "BD", "A", "A"]);
  const html = cells(rows);
  expect(html.match(/class="ct-lock"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Atlas, Read-only connection"');
  expect(html).toContain('aria-label="Billing, Prod"');
  expect(html).not.toContain("data-connection-hint");
  expect(html).toContain('data-color="Rose" data-profile="0"');
  expect(html).toContain('data-color="Graphite" data-profile="3"');
  const same = ["Atlas", "ATLAS", "Billing", "Orders"].map((name, i) => ({
    ...rows[0],
    name,
    profileId: String(i),
  }));
  expect(labeled(same).map((p) => p.label)).toEqual(["A", "A1", "B", "O"]);
});
