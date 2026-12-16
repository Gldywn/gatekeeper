import { expect, it } from "vitest";
import { queue } from "./queue";

it("keeps an empty installation free of connection and service claims", () => {
  const empty = queue("0.2.3");
  expect(empty).toContain("Queue is empty");
  expect(empty).toContain("0.2.3");
  expect(empty).not.toMatch(
    /agent-link|Read-only|chip-name|It runs once approved|Beekeeper|MCP server/,
  );
  expect(queue("<version>")).toContain("&lt;version&gt;");
});

it("names only the selected profile without claiming a live service", () => {
  const html = queue("1", { name: "Billing <EU>", database: "a&b" });
  expect(html).toContain("Billing &lt;EU&gt;");
  expect(html).toContain("a&amp;b");
  expect(html).toContain("It runs once approved");
  expect(html).not.toMatch(/Beekeeper|agent-link|<EU>/);
});
