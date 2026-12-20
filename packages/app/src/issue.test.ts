import { describe, expect, it } from "vitest";
import { issue } from "./issue";

const draft = {
  kind: "Bug report",
  title: "A & B",
  description: "Résumé\n+ #",
  includeVersions: true,
} as const;
const versions = "Gatekeeper 0.1.0 on macOS 15.6";

describe("feedback handoff", () => {
  it("copies exactly the reviewed title and body with versions only for opted-in bug reports", () => {
    expect(issue(draft, versions).text).toBe(`A & B\n\nRésumé\n+ #\n\n${versions}`);
    for (const kind of ["Feedback", "Feature idea"] as const)
      expect(issue({ ...draft, kind }, versions).body).toBe(draft.description);
    expect(issue({ ...draft, includeVersions: false }, versions).body).toBe(draft.description);
  });

  it("counts the whole encoded URL and preserves all text over the boundary", () => {
    const remaining =
      1800 - "https://github.com/Gldywn/gatekeeper/issues/new?title=A+%26+B&body=%C3%A9".length;
    const fit = { ...draft, includeVersions: false, description: `é${"x".repeat(remaining)}` };
    expect(issue(fit, versions).overflow).toBe(false);
    const long = issue({ ...fit, description: `${fit.description}!` }, versions);
    expect(long.overflow).toBe(true);
    expect(long.text).toBe(`A & B\n\n${fit.description}!`);
  });
});
