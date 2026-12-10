import { describe, expect, it } from "vitest";
import { connChipInner } from "./connchip";

describe("connChipInner", () => {
  // A narrow header can hide the dialect tag; the name keeps the dialect within reach.
  it("gives the name the dialect as its title", () => {
    const html = connChipInner({ name: "billing", dialect: "postgresql", path: "billing_prod" });
    expect(html).toContain('<span class="chip-name" title="postgresql">billing</span>');
    expect(html).toContain(
      '<span class="badge">postgresql</span><span class="chip-path">billing_prod</span>',
    );
  });
});
