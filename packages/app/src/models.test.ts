import { expect, it } from "vitest";
import { concerns } from "../../service/src/decision";
import { localModelName } from "../../shared/src/local-model";
import { spinner } from "./appearance";
import {
  type Catalog,
  concernText,
  disclosure,
  fields,
  holdFinding,
  library,
  type Model,
  recordedFindings,
  tabs,
} from "./models";

it("keeps the catalog hold separate from the model and escapes identifiers", () => {
  const model = { model: "jev", name: "TypeSafe Jev" };
  expect(concernText()).toBe("");
  const pending = concernText(null, { ...model, name: "Example <Cloud>" });
  expect(pending).toContain("Example &lt;Cloud&gt;");
  expect(pending).toContain(spinner);
  expect(concernText({ ...model, concerns: [] }, model)).not.toContain(spinner);
  expect(concernText({ ...model, concerns: [] })).toContain("No concerns flagged");
  expect(concernText({ ...model, concerns: null })).toContain("Check unavailable.");
  expect(concernText({ ...model, concerns: null, reason: "size" })).toContain(
    "Query too long to check.",
  );
  const finding = concernText({
    ...model,
    concerns: ["identity", "company", "secret"],
  });
  expect(finding).toContain("May identify people.");
  expect(finding).toContain("May expose company data.");
  expect(finding).toContain("May expose secrets or credentials.");
  for (const [kind, source, noun] of [
    ["custom", "Functions", "the custom function "],
    ["function", "Functions", "the function "],
    ["view", "Views", "the view "],
    ["foreign", "Tables", "the foreign table "],
    ["relation", "Tables", ""],
  ] as const) {
    const hold = holdFinding({ kind, name: 'public."a.<x>"' });
    expect(hold).toContain(`${source}</span>`);
    expect(hold).toContain(`Can’t check ${noun}<span class="punctuated">`);
    expect(hold).not.toContain("Auto mode");
    expect(hold).toContain("this read needs your review.");
    expect(hold).toContain('title="public.&quot;a.&lt;x&gt;&quot;"');
    expect(hold).toContain("<strong>&quot;a.&lt;x&gt;&quot;</strong></code>,</span> so");
    expect(holdFinding({ kind, name: null })).not.toContain("<code");
  }
});

it("keeps one icon and sentence per alert in all 31 combinations", () => {
  const words = ["people", "financial data", "company data", "credentials", "fields"];
  expect(concerns).toHaveLength(5);
  for (let mask = 1; mask < 32; mask++) {
    const selected = concerns.filter((_, i) => mask & (1 << i));
    const render = () => concernText({ model: "test", name: "Test", concerns: selected });
    const html = render();
    const lines = html.split('<span class="review-icons">').slice(1);
    expect(lines).toHaveLength(selected.length);
    for (const [i, line] of lines.entries()) {
      const sentence = line.replace(/<[^>]+>/g, "").trim();
      expect(sentence).toMatch(/^[A-Z][^.!?]+\.$/);
      expect(line.match(/role="img"/g)).toHaveLength(1);
      for (const [j, word] of words.entries())
        expect(sentence.includes(word)).toBe(selected[i] === concerns[j]);
    }
    selected.reverse();
    expect(render()).toBe(html);
  }
});

it("keeps the previous questions in old entries and distinguishes pay from identity", () => {
  const check = {
    model: "jev-1.13.0",
    name: "TypeSafe Jev",
    policy: "sql-v6",
    concerns: [
      "personal_disclosure",
      "organization_disclosure",
      "action_danger",
      "secret_disclosure",
      "insufficient_context",
    ],
  };
  const previous = recordedFindings({ marks: [], check });
  for (const name of [
    "Personal data",
    "Company data",
    "Risky actions",
    "Secrets",
    "Unclear context",
  ])
    expect(previous).toContain(name);
  expect(previous).toEqual(
    recordedFindings({ marks: [], check: { ...check, model: "jev-1.16.0" } }),
  );
  const pay = concernText({ ...check, concerns: ["money"] });
  expect(pay).toContain("Finances and ID");
  expect(pay).not.toContain("May identify people.");
});

it("shows recorded sources without turning unknown answers into a clear check", () => {
  const check = { model: "test", name: "Test", policy: "v1", concerns: ["later"] };
  expect(recordedFindings({ marks: [], check })).toBe("");
  check.concerns.push("company");
  const detail = recordedFindings({ marks: ["client_data"], check });
  expect(detail).toContain("Permissions");
  expect(detail).toContain("Company data");
  expect(detail).toContain("May expose company data.");
  expect(detail).not.toContain("later");
  expect(recordedFindings({ pii: true, client: false, value: true })).toBe("");
});

it("announces Auto mode once and attributes only its own run", () => {
  const model = { model: "test", name: "<Cloud>", automatic: true };
  const pending = concernText(null, model, "judging");
  expect(pending).toContain("Auto mode is evaluating this read with &lt;Cloud&gt;.");
  expect(pending).toContain('aria-hidden="true"><span class="evaluating">Evaluating…');
  expect(pending).not.toContain("Checking…");
  const early = concernText(null, model);
  expect(early).not.toContain("Evaluating…");
  expect(early).toContain('id="auto-evaluation" hidden>Auto mode is evaluating');
  expect(pending).toContain('id="auto-evaluation" class="sr-only">Auto mode is evaluating');
  expect(concernText(null, { ...model, automatic: false })).toContain(spinner);
  const finding = { ...model, concerns: [] };
  expect(concernText(finding, undefined, "approved")).toContain("Approved automatically");
  expect(concernText(finding)).not.toContain("Approved automatically");
});

const cloud = {
  name: "Example Remote",
  id: "remote",
  provider: "Example",
  location: "cloud",
  credential: "apiKey",
  disclosure: "sql",
  downloadBytes: null,
  state: "available",
  defaults: {
    identity: 0.1,
    company: 0.2,
    secret: 0.3,
    money: 0.4,
    unknown: 0.5,
  },
} satisfies Model;
const local: Model = {
  ...cloud,
  name: "Lab Offline",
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
    thresholds: { ...cloud.defaults, money: 0.25 },
  },
};

it("puts the recommended model first without changing the saved selection or catalog", () => {
  const suggested = { ...cloud, name: "Another cloud", id: "other", recommended: true };
  const available = [cloud, suggested];
  const html = library({ ...catalog, available });
  expect(html).toMatch(/Another cloud.*Recommended.*Example Remote.*In use/s);
  expect(available[0]).toBe(cloud);
});

it("keeps OpenAI Decisions out of the keyboard path and an empty local list readable", () => {
  const list = library({ ...catalog, available: [cloud] });
  expect(list).toContain('<div class="bunch">Unavailable</div>');
  expect(list).toContain("<b>OpenAI Decisions</b><small>Coming soon</small>");
  expect(list.match(/data-open/g)).toHaveLength(1);
});

it("announces the local model without offering the unpublished helper", () => {
  const list = library({
    ...catalog,
    available: [{ ...local, name: "Kev-4B", state: "unavailable", downloadBytes: null }],
  });
  expect(list).toContain(`<b>${localModelName}</b><small>Coming soon</small>`);
  expect(list).not.toMatch(/Kev|data-open/);
});

it("keeps unavailable models out of the keyboard path and displays the selected cutoffs", () => {
  expect(tabs("agents")).toContain("Decision model");
  const list = library(catalog);
  expect(list.match(/Coming soon/g)).toHaveLength(1);
  expect(list.match(/data-open/g)).toHaveLength(2);
  expect(list).toContain("In use");
  expect(list).toContain(
    '<p class="kind">Cloud models run on the provider’s servers. Only the SQL structure with table and column names is sent. Rows and values are never sent.</p>',
  );
  expect(list).toContain(
    '<p class="kind">Local models run on this Mac. All data stays on this Mac.</p>',
  );
  expect(list).not.toContain('class="privacy"');
  const content = fields(catalog, cloud);
  expect(content).toContain("Saved in Keychain");
  expect(content).toContain("Turn off");
  expect(fields(catalog, cloud, "cutoffs")).toContain("disabled>Turn off");
  expect(content).toContain("Example Remote is a cloud model.");
  expect(content).toContain("25%");
  expect(fields(catalog, cloud, "cutoffs")).toContain('value="25"');
  const inactive = { ...catalog, selected: { ...catalog.selected!, inUse: false } };
  expect(library(inactive)).not.toContain("In use");
  expect(fields(inactive, cloud)).toContain("Use Example Remote");
  expect(fields({ ...catalog, selected: undefined }, cloud)).toContain('type="password"');
  expect(disclosure(cloud)).toContain(
    "<b>Example Remote is a cloud model.</b>Only the SQL structure with table and column names is sent. Rows and values are never sent.",
  );
  expect(disclosure(local)).toContain(
    "<b>Lab Offline is a local model that runs on this Mac.</b>All data stays on this Mac.",
  );
  expect(disclosure({ ...cloud, name: "<x>" })).toContain("&lt;x&gt;");
  expect(content).toContain(disclosure(cloud));
  expect(fields(catalog, local)).toContain(disclosure(local));
});

it("shows only the opened model's saved key and cutoffs", () => {
  const second = { ...cloud, name: "Gemini Decision", id: "gemini-decision-2" };
  const other = { ...catalog, available: [cloud, second] };
  expect(library(other)).not.toContain("API key required");
  const first = fields(other, second);
  expect(first).toContain('type="password"');
  expect(first).toContain("Paste your API key");
  expect(first).toContain("Get a key in Google AI Studio");
  expect(first).toContain(
    '<span class="set-note" id="key-storage">API keys are saved in macOS Keychain.</span>',
  );
  expect(first).toContain("Test and save key");
  expect(first).toContain(disclosure(second));
  expect(first).not.toMatch(/Cutoffs|Use Gemini Decision|foreword|Cancel|Test connection/);
  const saved = {
    ...catalog.selected!,
    model: second.id,
    thresholds: { ...second.defaults, money: 0.73 },
    inUse: false,
  };
  const both = { ...other, saved: [saved] };
  expect(fields(both, second)).toContain("Saved in Keychain");
  expect(fields(both, second)).toContain("Use Gemini Decision");
  expect(fields(both, second)).toContain("73%");
  expect(fields(both, cloud)).toContain("25%");
  expect(library(both).match(/In use/g)).toHaveLength(1);
  expect(library(both)).toBe(library(other));
  expect(fields(both, second, "key")).toMatch(/New API key.*Cancel/s);
  expect(fields(both, second, "key")).toContain(disclosure(second));
  expect(fields(both, second)).toContain(disclosure(second));
  expect(fields(both, second, "key")).not.toContain("Cutoffs");
});

it("keeps local setup separate from activation and uses the pinned byte count", () => {
  const file: Model = { ...local, name: "Kev-4B", state: "download", downloadBytes: 683041327 };
  const missing = fields(catalog, file);
  expect(missing).toContain("683 MB");
  expect(missing).toContain("Download");
  expect(missing).toContain("disabled>Use Kev-4B");
  const broken: Model = { ...file, state: "unavailable", failed: true };
  expect(library({ ...catalog, available: [broken] })).toContain("data-open=");
  const repair = fields(catalog, broken);
  expect(repair).toContain("Unavailable");
  expect(repair).toContain("Remove file");
  expect(repair).toContain("disabled>Use Kev-4B");
  expect(missing).not.toContain("API key");
  const progress = fields(catalog, { ...file, received: 246000000 });
  expect(progress).toContain("246 of 683 MB");
  expect(progress).toContain("Cancel download");
  const offline = library({ available: [file], policy: "" });
  expect(offline).toContain("data-open=");
  expect(offline).not.toContain('class="service" disabled');
  expect(offline).toContain('class="agents" disabled');
  expect(offline).toContain('class="permissions" disabled');
  expect(progress).toContain('max="683041327" value="246000000"');
  expect(fields(catalog, { ...file, failed: true })).toContain("Unavailable");
  const ready: Model = { ...file, state: "available" };
  const retrying = fields(catalog, { ...ready, failed: true });
  expect(retrying).toContain("Unavailable");
  expect(retrying).not.toContain("Ready");
  expect(retrying).toContain("disabled>Use Kev-4B");
  expect(fields(catalog, ready)).toContain("Remove file");
  expect(fields(catalog, ready)).not.toContain("disabled>Use Kev-4B");
  const current = {
    ...catalog,
    selected: { ...catalog.selected!, model: ready.id, hasKey: false },
  };
  expect(fields(current, ready)).toContain("In use");
  expect(fields(current, ready)).not.toContain("Use Kev-4B");
  // A failed start says so next to the file. The choice and its cutoffs stay in view.
  const down = fields(current, { ...ready, failed: true });
  expect(down).toContain("In use");
  expect(down).toContain("Unavailable");
  expect(down).toContain("Cutoffs");
  const list = library({ ...current, available: [{ ...file, state: "unavailable" }] });
  expect(list).not.toContain("In use");
  expect(list).not.toContain("data-open");
});

it("rounds large sizes, shows a check in progress and keeps unqualified downloads inactive", () => {
  const file: Model = { ...local, name: "Kev-4B", defaults: null, downloadBytes: 9467906416 };
  const progress = fields(catalog, { ...file, state: "download", received: 5329398712 });
  expect(progress).toContain("5.33 of 9.47 GB");
  expect(progress).toContain('max="9467906416" value="5329398712"');
  expect(progress).not.toContain(spinner);
  const received = fields(catalog, { ...file, state: "download", received: 9467906416 });
  expect(received).toContain(`${spinner}Checking…`);
  const ready = fields(catalog, file);
  expect(ready).toContain("Ready");
  expect(ready).not.toContain(spinner);
  expect(ready).toContain("disabled>Use Kev-4B");
  expect(ready).not.toContain("Cutoffs");
  const checking = fields(catalog, { ...local, checking: true });
  expect(checking).toContain("disabled>Use Lab Offline");
  expect(checking).toContain(`${spinner}Checking…`);
});

it("says why a Mac with too little memory cannot open a local model", () => {
  const small: Model = { ...local, name: "Kev-4B", state: "unavailable", memory: 24 };
  const list = library({ ...catalog, available: [cloud, small] });
  expect(list).toContain("<b>Kev-4B</b><small>Needs 24 GB of memory</small>");
  expect(list.match(/data-open/g)).toHaveLength(1);
});
