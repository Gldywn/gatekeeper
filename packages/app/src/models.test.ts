import { expect, it } from "vitest";
import { type Catalog, concernText, fields, type Model, selectedModel, tabs } from "./models";
import { disclosure } from "./settings";

const cloud: Model = {
  name: "Remote",
  id: "remote",
  provider: "Example",
  location: "cloud",
  credential: "apiKey",
  disclosure: "sql",
  downloadBytes: null,
  state: "available",
  defaults: {
    personal_disclosure: 0.1,
    organization_disclosure: 0.2,
    secret_disclosure: 0.3,
    action_danger: 0.4,
    function_call: 0.35,
    insufficient_context: 0.5,
  },
};
const local: Model = {
  ...cloud,
  name: "Offline",
  id: "offline",
  location: "local",
  credential: null,
  disclosure: "none",
  provider: "Lab",
  downloadBytes: 10000000,
};
const catalog: Catalog = {
  available: [cloud, local],
  policy: "version",
  selected: {
    model: "remote",
    revision: "one",
    hasKey: true,
    needsUpdate: false,
    thresholds: { ...cloud.defaults, action_danger: 0.25 },
  },
};

it("renders the selected declaration without sharing its key or overrides with a different model", () => {
  expect(selectedModel(catalog)).toBe(cloud);
  expect(tabs("agents")).toContain("Decision model");
  const remote = fields(catalog, cloud);
  expect(remote).toContain("API key saved");
  expect(remote).toContain("Example receives the SQL structure");
  expect(remote).toContain('value="0.25"');
  const offline = fields(catalog, local);
  expect(offline).toContain("On this Mac");
  expect(offline).toContain("10 MB");
  expect(offline).not.toContain("API key");
  expect(offline).toContain('value="0.4"');
  expect(offline).not.toContain('value="0.25"');
});
it("identifies each concern and distinguishes a missing verdict from an empty set", () => {
  const finding = { model: "remote", name: "Remote" };
  expect(concernText({ ...finding, concerns: [] })).toBe("");
  expect(concernText({ ...finding, concerns: null })).toContain("Evaluation unavailable.");
  const text = concernText({
    ...finding,
    concerns: ["action_danger", "function_call", "insufficient_context"],
  });
  expect(text).toContain("Remote");
  expect(text.match(/Action risk/g)).toHaveLength(1);
  expect(concernText({ ...finding, concerns: ["function_call"] })).toContain("Action risk");
  expect(text).toContain("Unclear meaning");
  expect(text).not.toContain("Personal data");
});
it("discloses the selected destination on the connection and when arming", () => {
  expect(disclosure(cloud, "sees")).toBe(
    "Example sees the SQL structure and the schema names it reads, never result rows.",
  );
  expect(disclosure(cloud, "receives")).toBe(
    "Example receives the SQL structure and the schema names it reads, never result rows.",
  );
  expect(disclosure(local, "receives")).toBe("On this Mac");
});
