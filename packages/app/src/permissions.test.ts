import { expect, it } from "vitest";
import { type Proposal, permissions } from "../../server/app-only/marks";
import { tabs } from "./models";
import { batch, permissionFinding } from "./permissions";
import { sensitivity } from "./review";

const phone = { schema: "public", table: "contacts", column: "phone" };
const item: Proposal = {
  id: "one",
  profileId: "sandbox",
  destinationRevision: "now",
  revision: null,
  agent: "Codex CLI",
  harness: "codex-cli",
  reason: "<img> & text",
  changes: [
    { ...phone, value: true, property: "personal_data" },
    { ...phone, value: false, property: "always_ask" },
    { ...phone, column: "a.<b>", property: "client_data", value: true },
  ],
};
it("renders one escaped batch with reductions first and independent overrides", () => {
  expect(tabs("permissions")).toMatch(/Service.*Permissions.*Agents.*Decision model/);
  const html = batch(item);
  expect(html).toContain("Accept all 3 changes");
  expect(html).toContain("“&lt;img&gt; &amp; text”");
  expect(html).not.toContain("<img>");
  expect(html).toContain("a.&lt;b&gt;");
  expect(html.indexOf("Always ask")).toBeLessThan(html.indexOf("Personal data"));
  const read = permissions([
    ...item.changes,
    { schema: "public", table: "contacts", property: "always_ask", value: true },
  ]);
  expect(read(phone, "always_ask")).toBe(false);
  expect(read({ ...phone, column: "new" }, "always_ask")).toBe(true);
  expect(read(phone, "personal_data")).toBe(true);
});
it("adds confirmed marks to recorded sensitivity and separates unresolved reads", () => {
  const check = { unresolved: false, hits: item.changes };
  const text = permissionFinding(check);
  expect(text).toContain(
    "Reading <code>public.contacts.phone</code> always requires your approval.",
  );
  expect(text).toContain("Personal data");
  expect(text).toContain("Client data");
  expect(text).not.toContain("<b>");
  expect(sensitivity({}, check)).toEqual({ pii: true, client: true, value: false });
  expect(permissionFinding({ unresolved: true, hits: [] })).toContain("Review required.");
  expect(permissionFinding({ unresolved: false, hits: [] })).toBe("");
});
