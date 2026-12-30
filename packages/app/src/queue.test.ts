import { expect, it } from "vitest";
import { emptyQueue, queue, sharingLabel, vignette } from "./queue";

it("keeps all five echoes to the right of the pending clock", () => {
  const pending = vignette("<svg/>", true);
  expect(pending.match(/ x="[1-9]\d*"/g)).toHaveLength(5);
  expect(pending).not.toContain(' x="-');
  expect(vignette("<svg/>")).toContain(' x="-');
});

it("names the product when sharing a result in Ask", () => {
  expect(sharingLabel(true, "codex-cli")).toContain("Shared with Codex CLI ");
  expect(sharingLabel(false, "claude")).toContain("Not shared with Claude Code ");
});

it("keeps an empty installation free of connection and service claims", () => {
  const empty = queue();
  expect(empty).toContain("Queue is empty");
  expect(empty).toContain('aria-label="An update is available. Settings"');
  expect(empty).not.toContain("Version");
  expect(empty).not.toMatch(
    /agent-link|Read-only|chip-name|It runs once approved|Beekeeper|MCP server/,
  );
});

it("offers the repository link in the status bar", () => {
  expect(queue()).toMatch(
    /<button[^>]+class="cta-fab star twinkle" aria-label="Star Gatekeeper on GitHub">.*Star on GitHub/,
  );
});

it("names only the selected profile without claiming a live service", () => {
  const html = queue({ name: "Billing <EU>", database: "a&b" });
  expect(html).toContain("Billing &lt;EU&gt;");
  expect(html).toContain("a&amp;b");
  expect(html).not.toContain("Connect an agent");
  expect(html).not.toMatch(/Beekeeper|agent-link|<EU>/);
});

it("points to a selectable proposal before running or resolved queries", () => {
  const waiting = { waiting: true };
  const running = { startedAt: 123 };
  expect(emptyQueue([waiting, running, {}], true, true)).toContain("Select a proposal");
  expect(emptyQueue([waiting, running], true, true)).toContain("Select a running query");
  expect(emptyQueue([waiting], true, true)).toContain("Select a recent decision");
  expect(emptyQueue([waiting], false, true)).toContain("Connecting");
  expect(emptyQueue([], false, true)).toContain("Waiting for a query proposal");
  const first = emptyQueue([], false, false);
  expect(first).toContain(">Connect an agent<");
  expect(first).toContain("Click “Connect an agent” at the top right to set up your first agent.");
});
