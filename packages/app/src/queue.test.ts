import { expect, it } from "vitest";
import { queue } from "./queue";

it("keeps an empty installation free of connection and service claims", () => {
  const empty = queue("0.2.3");
  expect(empty).toContain("Queue is empty");
  expect(empty).toContain("0.2.3");
  expect(empty).not.toMatch(/agent-link|Read-only|chip-name|It runs once approved|Beekeeper/);
  expect(queue("<version>")).toContain("&lt;version&gt;");
});
