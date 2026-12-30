import { expect, it } from "vitest";
import { importRow } from "../src/imports";
import { nameInUse, sheet } from "../src/profile";
import { importList, profiles } from "./fixtures";

function rows(view: string) {
  const result = importList(view);
  if ("error" in result) throw Error(result.error);
  return result.connections;
}

it("keeps each imported protection in the form without changing manual entry", () => {
  const [atlas, orders] = rows("standard");
  const readOnly = /data-setting="readOnly"[^>]+checked/;
  const html = sheet(undefined, atlas);
  expect(html).toMatch(readOnly);
  expect(html).toContain("Enter your password");
  expect(html).toContain('<option value="require" selected>');
  expect(html).not.toContain("Use URL");
  expect(sheet(undefined, orders)).not.toMatch(readOnly);
  expect(sheet()).not.toMatch(readOnly);
  expect(sheet()).toContain("Use URL");
});

it("checks names separately from destinations against the latest saved profiles", () => {
  const [row] = rows("standard");
  const saved = {
    ...profiles()[0],
    ...row,
    port: 5432,
    defaultDatabase: row.database,
    database: "other",
  };
  expect(importRow(row, []).html).toContain(">Import<");
  expect(nameInUse(" atlas ", [])).toBe(false);
  expect(importRow({ ...row, name: "Other" }, [saved]).html).toContain("May already exist");
  for (const change of [
    { host: "other.example.com" },
    { port: 6432 },
    { database: "other" },
    { user: "other" },
  ]) {
    expect(importRow({ ...row, ...change }, [saved]).html).toContain(">Import<");
  }
  expect(nameInUse(" atlas ", [saved])).toBe(true);
  expect(nameInUse("Atlas", [saved], saved)).toBe(false);
  const added = importRow(row, [saved], { ...saved, name: "Renamed" });
  expect(added.html).toContain(">Added<");
  expect(added.text).toContain("Renamed");
});

it("escapes the list and form and leaves a rejected port blank", () => {
  const [row] = rows("incomplete");
  const draft = { ...row, name: "<script>", user: 'user" autofocus' };
  const { html } = importRow(draft, []);
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain('data-color="Graphite"');
  expect(html).not.toMatch(/<script>|:null|:5432/);
  const form = sheet(undefined, draft);
  expect(form).toContain('name="port" value=""');
  expect(form).toContain("user&quot; autofocus");
  expect(form).not.toContain("<script>");
});

it("keeps certificate notes beside imported details only when needed", () => {
  const archive = rows("mixed").find((row) => row.caCertificate)!;
  const form = sheet(undefined, archive);
  expect(form).toContain("Choose the CA certificate again.");
  expect(form).toContain("The client certificate and key were left out.");
  const local = sheet(
    undefined,
    rows("mixed").find((row) => row.tls === "disable"),
  );
  expect(local).toContain('<option value="disable" selected>');
  for (const form of [local, sheet(undefined, rows("mixed")[0])])
    expect(form).not.toContain("CA certificate again");
});
