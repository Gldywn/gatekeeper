import { expect, it } from "vitest";
import {
  type Catalog,
  disclosure,
  fields,
  library,
  type Model,
  selectedModel,
  tabs,
} from "./models";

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
    "Example receives the SQL structure and the schema names it reads, never result rows.",
  );
  expect(disclosure(local)).toBe("Offline checks reads on this Mac.");
});
