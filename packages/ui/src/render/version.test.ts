import { describe, expect, it } from "vitest";
import { versionDockHtml } from "./version";

describe("version rendering", () => {
  it("escapes the version it shows", () => {
    const { cls, html } = versionDockHtml({
      kind: "ok",
      version: '<img src=x onerror="alert(1)">',
    });
    expect(cls).toBe("ok");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("keeps the corner indicator short", () => {
    expect(versionDockHtml({ kind: "update", latest: "0.5.0" }).html).not.toContain("available");
    expect(versionDockHtml({ kind: "mismatch" }).cls).toBe("warn");
    expect(versionDockHtml({ kind: "update", latest: "0.5.0" }).cls).toBe("info");
  });
});
