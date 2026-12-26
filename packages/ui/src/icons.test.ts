import { expect, test } from "vitest";
import { harnessIcon } from "./icons";

test("draws agent icons without style attributes, which the policy blocks", () => {
  for (const harness of ["claude-code", "claude", "codex", "opencode", "gemini", "kimi"])
    expect(harnessIcon(harness), harness).not.toContain("style=");
  expect(harnessIcon("gemini")).toContain('mask-type="alpha"');
  // The one of the terminal and the one of Ask are two products.
  expect(harnessIcon("claude")).not.toBe(harnessIcon("claude-code"));
});
