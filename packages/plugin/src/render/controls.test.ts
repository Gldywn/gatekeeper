import { describe, expect, it } from "vitest";
import { alertTriangleIcon, pencilIcon } from "../icons";
import {
  accessCueBadge,
  accessCueText,
  accessSelector,
  modeDropdown,
  modeNeedLine,
} from "./controls";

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

describe("access cue", () => {
  const none = { write: 0, destructive: 0 };

  it("names the smallest mode a waiting query requires", () => {
    expect(accessCueText({ write: 1, destructive: 0 })).toBe(
      "Write mode is required to approve a pending query.",
    );
    expect(accessCueText({ write: 2, destructive: 0 })).toBe(
      "Write mode is required to approve 2 pending queries.",
    );
    expect(accessCueText({ write: 0, destructive: 1 })).toBe(
      "Destructive mode is required to approve a pending query.",
    );
    expect(accessCueText({ write: 0, destructive: 3 })).toBe(
      "Destructive mode is required to approve 3 pending queries.",
    );
    expect(accessCueText({ write: 1, destructive: 1 })).toBe(
      "Pending queries require Write or Destructive mode.",
    );
    expect(accessCueText(none)).toBe("");
  });

  it("badges the button with the glyph of the smallest mode to arm", () => {
    const write = accessCueBadge({ write: 1, destructive: 1 }, false);
    expect(write).toContain('class="access-cue"');
    expect(write).toContain('data-need="write"');
    expect(write).toContain('aria-hidden="true"');
    expect(write).toContain(pencilIcon);
    const destructive = accessCueBadge({ write: 0, destructive: 1 }, false);
    expect(destructive).toContain('data-need="destructive"');
    expect(destructive).toContain(alertTriangleIcon);
    expect(accessCueBadge({ write: 1, destructive: 0 }, true)).toContain(
      'class="access-cue still"',
    );
    expect(accessCueBadge(none, false)).toBe("");
  });

  it("says under each needed mode how many queries require it", () => {
    expect(modeNeedLine(1)).toBe("Required by a pending query.");
    expect(modeNeedLine(2)).toBe("Required by 2 pending queries.");
  });

  it("keeps the button's name and leaves room for the requirement", () => {
    const html = accessSelector("read", "");
    expect(html).toContain('aria-label="Access mode: Read-only"');
    expect(html).toContain('<span id="accessCue" hidden></span>');
  });

  // patchAccessCue and the app find their way by these and say nothing when one is missing, so a
  // rename would switch the cue off with no other test failing.
  it("renders every hook the cue is patched through", () => {
    const html = accessSelector("write", "");
    expect(html).toContain('<span class="mode-dd access"');
    expect(html).toContain('class="sa-hint access-btn"');
    expect(html).toContain('id="accessCue"');
    for (const mode of ["read", "write", "destructive"]) {
      expect(html).toContain(`data-mode-opt="${mode}"`);
    }
    expect(html.match(/class="o-text"/g)).toHaveLength(3);
  });
});
