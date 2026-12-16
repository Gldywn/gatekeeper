import { expect, it } from "vitest";
import { cells } from "./rail";

it("distinguishes similar connection names and escapes both the name and the mark", () => {
  const html = cells(
    ["Billing", "billing eu", "Billing UK", "Billing US", "local", "<tag>"].map((name) => ({
      name,
    })),
  );
  for (const mark of ["B", "EU", "UK", "US", "L", "&lt;"])
    expect(html).toContain(`true">${mark}</span>`);
  expect(html).toContain("&lt;tag&gt;");
  expect(html).not.toContain("<tag>");
});

it("keeps the initial with numeric suffixes and uses the same mark for case variants", () => {
  const html = cells(
    ["1", "Billing", "billing", "Billing 1", "Billing 2"].map((name) => ({ name })),
  );
  const marks = Array.from(
    html.matchAll(/class="mark" aria-hidden="true">([^<]+)</g),
    (match) => match[1],
  );
  expect(marks).toEqual(["1", "B", "B", "B1", "B2"]);
});

it("shows only the active indicators", () => {
  const armed = cells([{ name: "Sandbox", pending: 2, connected: true, write: true, auto: true }]);
  expect(armed).toContain('class="count">2');
  expect(armed).toContain('aria-label="Connected"');
  expect(armed).toContain("Write");
  expect(armed).toContain("Auto mode");
  expect(cells([{ name: "Local", pending: 0 }])).not.toMatch(/count|Connected|Write|Auto mode/);
});
