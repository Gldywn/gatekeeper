import { afterAll, describe, expect, it, vi } from "vitest";
import { exportDialog, exportStem, periodBounds, rangesFor, scopeLine } from "./audit-export";
import { queue } from "./queue";

vi.stubEnv("TZ", "Europe/Paris");
afterAll(() => vi.unstubAllEnvs());

const october = (date: number, hour = 0) => +new Date(2026, 9, date, hour);
const day = (date: number) => ({ ts: october(date, 15), queries: 3, sessions: 1 });

describe("Audit Trail export", () => {
  it.each([
    [2, 29, 23],
    [9, 25, 25],
  ])("cuts month %i at local midnight", (month, date, hours) => {
    const bounds = periodBounds(new Date(2026, month, date, 9));
    expect(bounds.end - bounds.today).toBe(hours * 3_600_000);
    expect(bounds.today).toBe(+new Date(2026, month, date));
    expect(bounds.last7).toBe(+new Date(2026, month, date - 6));
    expect(bounds.month).toBe(+new Date(2026, month, 1));
  });

  it("merges adjacent dates, keeps gaps and stops at the last decision shown", () => {
    expect(rangesFor([day(28), day(26), day(25), day(23)])).toEqual([
      [october(23), october(24)],
      [october(25), october(27)],
      [october(28), october(28, 15) + 1],
    ]);
    expect(rangesFor([])).toEqual([]);
  });

  it("names the connection and the first and last day in the file", () => {
    expect(exportStem("Billing Staging", [day(22), day(16)])).toBe(
      "gatekeeper-audit-trail-billing-staging-2026-10-16_2026-10-22",
    );
    expect(exportStem("../", [day(22)])).toBe("gatekeeper-audit-trail-connection-2026-10-22");
  });

  it("names one list action and defaults to seven days of Markdown", () => {
    expect(queue("1").match(/aria-label="Export the Audit Trail"/g)).toHaveLength(1);
    const dialog = exportDialog(new Date(2026, 9, 22));
    expect(dialog.match(/name="period"/g)).toHaveLength(5);
    expect(dialog.match(/name="format"/g)).toHaveLength(3);
    expect(dialog).toContain('value="last7" checked');
    expect(dialog).toContain('value="md" checked');
    expect(dialog).toContain('class="ex-days" hidden');
    expect(dialog).toContain('aria-describedby="scope" disabled>Export<');
    expect(dialog).toContain("Result rows are never included.");
    expect(scopeLine(1204, 7, 1)).toBe(
      "<b>1,204</b> queries over <b>7</b> days, from <b>1</b> session.",
    );
    expect(scopeLine(1, 1, 1)).toBe("<b>1</b> query over <b>1</b> day, from <b>1</b> session.");
  });
});
