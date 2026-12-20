import { expect, it } from "vitest";
import { instructions } from "./setup";

it("copies the selected client, actual executable and profile as data", () => {
  const relay = "/Applications/Gatekeeper's $test.app/Contents/MacOS/gatekeeper-relay";
  const reference = "codex-cli-0123";
  const [prompt, command, skill, test] = instructions(
    "codex-cli",
    { reference, relay },
    { name: "Billing" },
  ).map((part) => part.text);
  expect(command).toBe(
    "codex mcp add gatekeeper -- '/Applications/Gatekeeper'\\''s $test.app/Contents/MacOS/gatekeeper-relay' --access codex-cli-0123",
  );
  expect(prompt).toContain(
    `${command}\n\nInstall the gatekeeper skill for Codex CLI.\n${skill}\n\n${test}`,
  );
  expect(test).toBe("Run SELECT 1 through Gatekeeper on Billing.");
  const [other] = instructions("other", { reference, relay }, { name: "Sandbox" }).map(
    (part) => part.text,
  );
  expect(other).toContain(
    `Use ${JSON.stringify(relay)} as the command and ["--access", "${reference}"] as its arguments.`,
  );
  expect(other).toContain("propose SELECT 1 on Sandbox.");
  const [claude] = instructions(
    "claude-code",
    { reference: "claude-code-123", relay },
    { name: "Sales" },
  ).map((part) => part.text);
  expect(claude).toContain("claude mcp add gatekeeper --scope user -- ");
  expect(claude).toContain("for Claude Code.");
  const [open, entry] = instructions("opencode", { reference, relay }, { name: 'x"\\n' }).map(
    (part) => part.text,
  );
  expect(JSON.parse(entry).mcp.gatekeeper.command).toEqual([relay, "--access", reference]);
  expect(open).toContain("Merge this MCP entry into ~/.config/opencode/opencode.json.");
});
