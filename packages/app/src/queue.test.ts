import { expect, it } from "vitest";
import { queue } from "./queue";

it("keeps an empty installation free of connection and service claims", () => {
  const empty = queue("0.2.3");
  expect(empty).toContain("Queue is empty");
  expect(empty).toMatch(/<button[^>]+class="ver-dock"[^>]+title="Settings">.*0\.2\.3/);
  expect(empty).not.toMatch(
    /agent-link|Read-only|chip-name|It runs once approved|Beekeeper|MCP server/,
  );
  expect(queue("<version>")).toContain("&lt;version&gt;");
});

it("offers the repository link in the status bar", () => {
  expect(queue("1")).toMatch(
    /<button[^>]+class="cta-fab star twinkle" aria-label="Star Gatekeeper on GitHub">.*Star on GitHub/,
  );
});

it("names only the selected profile without claiming a live service", () => {
  const html = queue("1", { name: "Billing <EU>", database: "a&b" });
  expect(html).toContain("Billing &lt;EU&gt;");
  expect(html).toContain("a&amp;b");
  expect(html).toContain("It runs once approved");
  expect(html).not.toMatch(/Beekeeper|agent-link|<EU>/);
});
