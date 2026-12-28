import { expect, test } from "vitest";
import { harnessIcon } from "./icons";

test("draws agent icons without style attributes, which the policy blocks", () => {
  for (const harness of ["claude-code", "claude", "codex", "opencode", "gemini", "kimi"])
    expect(harnessIcon(harness), harness).not.toContain("style=");
  expect(harnessIcon("gemini")).toContain('mask-type="alpha"');
});

test("shares the Claude Code mascot with Claude in Ask", () => {
  expect(harnessIcon("claude")).toBe(harnessIcon("claude-code"));
  expect(harnessIcon("claude")).not.toBe(harnessIcon(null));
});
