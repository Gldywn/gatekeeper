import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  exportDialog,
  exportStem,
  openExport,
  periodBounds,
  rangesFor,
  scopeLine,
} from "./audit-export";
import type { Profile } from "./profile";
import { queue } from "./queue";

vi.stubEnv("TZ", "Europe/Paris");
afterAll(() => vi.unstubAllEnvs());
afterEach(() => vi.unstubAllGlobals());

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
    const stem = exportStem("a".repeat(200), [day(22), day(16)], {
      tag: { id: "t", name: "ProductionEurope", color: "Rose" },
      database: "analytics",
      readOnly: true,
    });
    expect(new TextEncoder().encode(stem).length).toBeLessThanOrEqual(120);
    expect(stem).toMatch(/^[a-z0-9_-]+$/);
    expect(stem).toContain("-analytics-");
    expect(stem).toMatch(/-productioneurope-read-only-2026-10-16_2026-10-22$/);
    expect(exportStem("../", [day(22)])).toBe("gatekeeper-audit-trail-connection-2026-10-22");
  });

  it.each([".cancel", ".close", "Escape", "Backdrop"])("%s stops export", async (control) => {
    const buttons = new Map<string, HTMLButtonElement>();
    const find = (selector: string) => {
      if (!buttons.has(selector))
        buttons.set(selector, {
          disabled: false,
          prepend: vi.fn(),
          focus: vi.fn(),
        } as unknown as HTMLButtonElement);
      return buttons.get(selector)!;
    };
    find("[name=period]:checked").value = "all";
    find("[name=format]:checked").value = "md";
    const dialog = Object.assign(new EventTarget(), {
      classList: { add: vi.fn(), contains: () => false },
      getBoundingClientRect: () => ({ left: 10, right: 80, top: 10, bottom: 90 }),
      open: true,
      showModal: vi.fn(),
      close: vi.fn(),
      querySelector: find,
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      remove: vi.fn(),
    }) as unknown as HTMLDialogElement;
    vi.stubGlobal("document", {
      body: { append: vi.fn() },
      createElement: () => dialog,
      querySelectorAll: () => [],
    });
    let finish!: (saved: boolean) => void;
    const write = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const invoke = vi
      .fn()
      .mockResolvedValueOnce([day(22)])
      .mockResolvedValueOnce({ queries: 3, sessions: 1 })
      .mockReturnValueOnce(write)
      .mockResolvedValueOnce(null);
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
    openExport(find("trigger"), {
      name: "Billing",
      profileId: "a",
      destinationRevision: "1",
    } as Profile);
    const go = find(".btn");
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    const saving = go.onclick!(new Event("click") as PointerEvent);
    const { token, locale, timeZone } = invoke.mock.calls[2][1];
    expect(find(".cancel").disabled).toBe(false);
    expect(find(".close").disabled).toBe(false);
    if (control === "Escape") await dialog.oncancel!(new Event("cancel"));
    else if (control === "Backdrop") {
      dialog.addEventListener("cancel", dialog.oncancel!);
      const outside = (detail: number) => {
        for (const type of ["pointerdown", "click"])
          dialog.dispatchEvent(Object.assign(new Event(type), { clientX: 2, clientY: 2, detail }));
      };
      // The first click dismissed a question over this window.
      outside(2);
      expect(invoke).toHaveBeenCalledTimes(3);
      outside(1);
      await vi.waitFor(() => expect(dialog.close).toHaveBeenCalledOnce());
    } else await find(control).onclick!(new Event("click") as PointerEvent);
    expect(token).toBeTruthy();
    expect(new Intl.DateTimeFormat().resolvedOptions()).toMatchObject({ locale, timeZone });
    expect(invoke).toHaveBeenLastCalledWith(
      "shell",
      expect.objectContaining({ action: "cancelAudit", token }),
    );
    expect(dialog.close).toHaveBeenCalledOnce();
    finish(false);
    await saving;
  });

  it("names one list action and defaults to seven days of Markdown", () => {
    expect(queue().match(/aria-label="Export the Audit Trail"/g)).toHaveLength(1);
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
