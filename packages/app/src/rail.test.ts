import { expect, it } from "vitest";
import { cells } from "./rail";

it("distinguishes similar connection names and escapes both the name and the mark", () => {
  const html = cells(
    ["Billing", "billing eu", "Billing UK", "Billing US", "local", "<tag>"].map((name, i) => ({
      profileId: String(i),
      name,
    })),
  );
  for (const mark of ["B", "EU", "UK", "US", "L", "&lt;"])
    expect(html).toContain(`true">${mark}</span>`);
  expect(html).toContain("&lt;tag&gt;");
  expect(html).not.toContain("<tag>");
});

function marks(...names: string[]) {
  const html = cells(names.map((name, i) => ({ name, profileId: String(i) })));
  return Array.from(
    html.matchAll(/class="mark" aria-hidden="true">([^<]+)</g),
    (match) => match[1],
  );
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

it("shows each Auto mode setting and only active connection indicators", () => {
  const armed = cells([
    { profileId: "a", name: "Sandbox", pending: 2, connected: true, mode: "write", auto: true },
  ]);
  expect(armed).toContain('class="count">2');
  expect(armed).toContain('aria-label="Connected"');
  expect(armed).toContain("Write");
  expect(armed).toContain("Auto mode");
  expect(cells([{ profileId: "b", name: "Local" }])).toContain("Off");
  expect(cells([{ profileId: "b", name: "Local", pending: 0 }])).not.toMatch(
    /count|Connected|Write/,
  );
});
