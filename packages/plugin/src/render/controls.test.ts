import { describe, expect, it } from "vitest";
import { accessSelector, modeDropdown } from "./controls";

const NAMES = { read: "Read-only", write: "Write", destructive: "Destructive" } as const;

describe("accessSelector", () => {
  it.each(["read", "write", "destructive"] as const)(
    "names the armed mode on the button and its tooltip: %s",
    (mode) => {
      const html = accessSelector(mode, "");
      expect(html).toContain(`aria-label="Access mode: ${NAMES[mode]}"`);
      expect(html).toContain(`title="Access mode: ${NAMES[mode]}"`);
      expect(html).toContain(`data-mode="${mode}"`);
      // The landing demo locks every mode trigger against a visitor's click.
      expect(html).toContain("data-mode-trigger");
      expect(html).toContain('aria-haspopup="menu"');
      expect(html).toContain('aria-expanded="false"');
    },
  );

  it("offers each mode as a focusable item, the armed one checked", () => {
    const html = accessSelector("write", "");
    // The button controls the menu itself, not the popup around it.
    expect(html).toContain('aria-controls="accessMenu"');
    expect(html).toContain('role="menu" id="accessMenu"');
    for (const mode of ["read", "write", "destructive"]) {
      expect(html).toMatch(
        new RegExp(
          `<button type="button" class="dd-opt[^"]*" role="menuitemradio" aria-checked="${mode === "write"}" tabindex="-1" data-mode-opt="${mode}"`,
        ),
      );
    }
    expect(html).toContain('<div class="pop-eyebrow');
    expect(html).toContain(">Access</div>");
    expect(html).not.toContain('role="option"');
  });

  it("shows Double confirmation only once a mode is armed", () => {
    const row = '<label class="qs-row">Double confirmation</label>';
    expect(accessSelector("read", row)).toContain('<div class="access-confirm" hidden>');
    expect(accessSelector("write", row)).toContain('<div class="access-confirm">');
    expect(accessSelector("destructive", row)).toContain(row);
  });
});

describe("modeDropdown", () => {
  it("shares the focusable items with the bar", () => {
    const html = modeDropdown("destructive");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain(
      'role="menuitemradio" aria-checked="true" tabindex="-1" data-mode-opt="destructive"',
    );
    expect(html).not.toContain('role="option"');
  });
});
