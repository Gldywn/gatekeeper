import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { connChipInner } from "./connchip";

describe("connChipInner", () => {
  const html = connChipInner({ name: "billing", dialect: "postgresql", path: "billing_prod" });

  it("keeps the dialect findable when its tag gives way", () => {
    expect(html).toContain('<span class="chip-name" title="postgresql">billing</span>');
  });

  // Reading order stays name, dialect, database; only the layout puts the tag last in line.
  it("groups the tag and the path, the tag first", () => {
    expect(html).toContain(
      '<span class="chip-tail"><span class="badge">postgresql</span><span class="chip-path">billing_prod</span></span>',
    );
  });

  // The tag is the item that wraps out of the one-line clip only while it comes after the path
  // in flex order and the tail is laid out from the right.
  it("lets the tag, not the path, give way", () => {
    const css = readFileSync(new URL("../style.css", import.meta.url), "utf8");
    // Every block for the selector, the narrow one included.
    const rule = (selector: string) =>
      [...css.matchAll(new RegExp(`\\n *${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`, "g"))]
        .map((m) => m[1])
        .join("");
    expect(rule(".chip-tail")).toMatch(/flex-flow: row-reverse wrap;/);
    expect(rule(".chip-tail")).toMatch(/overflow: hidden;/);
    expect(rule(".chip-tail .chip-path")).toMatch(/order: 0;/);
    expect(rule(".chip-tail .badge")).toMatch(/order: 1;/);
  });
});
