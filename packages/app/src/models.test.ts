import { expect, it } from "vitest";
import {
  type Catalog,
  concernText,
  disclosure,
  fields,
  library,
  type Model,
  routineFinding,
  selectedModel,
  tabs,
  viewFinding,
} from "./models";

it("keeps the catalog hold separate from the model and escapes identifiers", () => {
  const model = { model: "jev", name: "TypeSafe Jev" };
  expect(concernText()).toBe("");
  expect(concernText({ ...model, concerns: [] })).toContain("No concerns flagged");
  expect(concernText({ ...model, concerns: null })).toContain("Unavailable");
  expect(concernText({ ...model, concerns: null, reason: "size" })).toContain("Too long to check");
  const finding = concernText({
    ...model,
    concerns: ["personal_disclosure", "organization_disclosure", "secret_disclosure"],
  });
  expect(finding).toContain("May identify people or companies.");
  expect(finding).toContain("Credentials");
  expect(routineFinding("public.<x>")).toContain("public.&lt;x&gt;");
  expect(viewFinding("public.<v>")).toContain("Views</span>");
  expect(viewFinding("public.<v>")).toContain("public.&lt;v&gt;");
});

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
    inUse: true,
    hasKey: true,
    needsUpdate: false,
    thresholds: { ...cloud.defaults, action_danger: 0.25 },
  },
};

it("keeps unavailable models out of the keyboard path and displays the selected cutoffs", () => {
  expect(selectedModel(catalog)).toBe(cloud);
  expect(tabs("agents")).toContain("Decision model");
  const list = library(catalog);
  expect(list.match(/Coming soon/g)).toHaveLength(3);
  expect(list.match(/data-open/g)).toHaveLength(1);
  expect(list).toContain("In use");
  expect(list).toContain("Rows and values are never sent.");
  const content = fields(catalog, cloud);
  expect(content).toContain("Saved in Keychain");
  expect(content).toContain("Example Remote is a cloud model.");
  expect(content).toContain("25%");
  expect(fields(catalog, cloud, "cutoffs")).toContain('value="25"');
  const inactive = { ...catalog, selected: { ...catalog.selected!, inUse: false } };
  expect(library(inactive)).not.toContain("In use");
  expect(fields(inactive, cloud)).toContain("Use Example Remote");
  expect(fields({ ...catalog, selected: undefined }, cloud)).toContain('type="password"');
  expect(disclosure(cloud)).toBe(
    "<b>Example Remote is a cloud model.</b>Only the SQL structure with table and column names is sent. Rows and values are never sent.",
  );
  expect(disclosure(local)).toBe(
    "<b>Lab Offline is a local model that runs on this Mac.</b>All data stays on this Mac.",
  );
  expect(disclosure({ ...cloud, name: "<x>" })).toContain("Example &lt;x&gt;");
  expect(content).toContain(disclosure(cloud));
  expect(fields(catalog, local)).toContain(disclosure(local));
});
