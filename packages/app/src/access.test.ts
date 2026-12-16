import { expect, it } from "vitest";
import { type Agent, detail, list } from "./access";

const agent: Agent = {
  id: "a",
  name: "Codex CLI 2",
  client: "codex-cli",
  sessions: [],
  allowed: [],
};
it("keeps a single access selectable and shows stale grants nowhere", () => {
  expect(list([agent]).match(/data-agent=/g)).toHaveLength(1);
  expect(
    detail(
      { ...agent, allowed: [{ profileId: "p", destinationRevision: "gone", generation: "old" }] },
      [],
    ),
  ).not.toContain("data-withdraw");
  expect(detail(agent, [])).toContain("No active sessions");
  expect(detail(agent, [])).toContain("Revoke access");
  expect(list([agent], false)).toContain('class="plain connect" disabled');
  expect(list([agent], false)).toContain('data-agent="0"');
});
it("escapes untrusted session text and preserves unknown clients and idle labels", () => {
  const now = Date.now();
  const html = detail(
    {
      ...agent,
      client: "report-bot",
      sessions: [
        { label: "<b>Work", active: now, seen: now, version: "<script>" },
        { label: "Other", active: now - 480000, seen: now, version: null },
      ],
    },
    [],
  );
  expect(html).toContain("Active");
  expect(html).toContain("Idle · 8 min");
  expect(html).not.toMatch(/<script>|<b>Work/);
  expect(html).toContain("polygon");
});
