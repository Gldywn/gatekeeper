import { expect, it, vi } from "vitest";
import { connected, identifier, nameInUse, type Profile, readCertificate, sheet } from "./profile";
import { cells, labeled } from "./rail";
import { settingsHtml } from "./settings";

it("keeps the normal status and announces a different user as isolated text", () => {
  expect(sheet()).toContain('class="change-user" role="status"');
  expect(connected()).toMatch(/Connected<\/div><\/section>$/);
  expect(connected("a  <b>")).toContain(
    "Changes will run as <code><bdi>a  &lt;b&gt;</bdi></code>.",
  );
});

it("trims pasted identifiers but keeps unchanged saved destinations intact", () => {
  expect(identifier(" \tbooks eu\t ")).toBe("books eu");
  expect(identifier(" analyst ", "analyst")).toBe("analyst");
  expect(identifier(" books ", " books ")).toBe(" books ");
  expect(identifier("books\teu")).toBe("books\teu");
  expect(identifier(" \t ")).toBe("");
  expect(identifier("\t\u00a0books\u00a0 ")).toBe("\u00a0books\u00a0");
});

it("tolerates non-UTF-8 comments but stops on an oversized or unreadable certificate", async () => {
  const file = new File(["# ", new Uint8Array([0xff]), "\nsample"], "example.pem");
  expect(await readCertificate(file)).toEqual({ name: file.name, pem: "# \ufffd\nsample" });
  vi.spyOn(file, "text").mockRejectedValue(new Error());
  expect(await readCertificate(file)).toBeNull();
  expect(await readCertificate(new File([new Uint8Array(262145)], file.name))).toBeNull();
});

it("shows the tag picker in the connection forms and the tag color on the rail", () => {
  const profile: Profile = {
    profileId: "a",
    editId: "edit",
    destinationRevision: "1",
    name: "Billing",
    host: "db.example.com",
    port: 5432,
    database: "ledger",
    user: "analyst",
    tls: "verify-full",
    readOnly: true,
    hasPassword: false,
    caName: null,
    tag: { id: "t", name: "Prod", color: "Sky" },
    settings: { schemaAccess: false, recentlyResolved: 10 },
  };
  expect(nameInUse("Billing", [profile], undefined, profile.tag, true)).toBe(true);
  expect(nameInUse("Billing", [profile], undefined, profile.tag, false)).toBe(false);
  expect(nameInUse("Billing (Prod, read-only)", [profile], undefined, null, false)).toBe(true);
  expect(nameInUse("Billing (Prod, read-only)", [profile], undefined, null, true)).toBe(true);
  const literal = { ...profile, name: "Billing (Prod, read-only)" };
  expect(nameInUse("Billing", [literal], undefined, profile.tag, true)).toBe(true);
  expect(nameInUse("Billing", [{ ...profile, tag: null }], undefined, null, false)).toBe(false);
  expect(nameInUse("Billing", [profile], undefined, null, false)).toBe(false);
  const [selected] = labeled([profile, { ...profile, name: "Broker" }]);
  expect(settingsHtml(selected)).toContain(`data-color="Sky"`);
  expect(settingsHtml(selected)).toContain('<option value="0" selected>Never</option>');
  expect(settingsHtml(selected)).toContain("Gatekeeper sets no time limit.");
  expect(
    settingsHtml({ ...selected, settings: { ...selected.settings, autoStopMinutes: 5 } }),
  ).toContain("Gatekeeper asks the database to stop queries that reach this limit.");
  for (const n of [1, 5, 15, 30]) {
    expect(
      settingsHtml({ ...selected, settings: { ...selected.settings, autoStopMinutes: n } }),
    ).toContain(`<option value="${n}" selected>${n} min</option>`);
  }
  expect(sheet(undefined)).not.toMatch(/data-setting="readOnly"[^>]+checked/);
  const modes = (html: string) =>
    [...html.matchAll(/<option value="([a-z-]+)"( selected)?>\1</g)].map(
      ([, mode, selected]) => mode + (selected ?? ""),
    );
  expect(modes(sheet())).toEqual(["verify-full selected", "require", "disable"]);
  expect(modes(sheet({ ...profile, tls: "require" }))).toEqual([
    "verify-full",
    "require selected",
    "disable",
  ]);
  expect(modes(sheet({ ...profile, tls: "disable" }))).toEqual([
    "verify-full",
    "require",
    "disable selected",
  ]);
  expect(sheet(selected)).toMatch(/data-setting="readOnly"[^>]+checked/);
  expect(sheet({ ...selected, readOnly: false })).not.toMatch(
    /data-setting="readOnly"[^>]+checked/,
  );
  expect(settingsHtml(selected)).toContain(`data-label="${selected.label}"`);
  expect(settingsHtml(selected)).toContain(">ledger</code>");
  for (const form of [sheet(), sheet(profile)]) {
    expect(form).not.toContain("tone-selector");
    expect(form).toContain("ct-trigger");
    expect(form).toContain('<small class="panel-context">PostgreSQL</small>');
    expect(form).toContain('aria-label="Close"');
  }
  expect(settingsHtml(profile)).not.toContain("tone-selector");
  expect(cells([profile])).toContain('data-color="Sky"');
});

it("keeps the password out of the editor and escapes imported names and ignored keys", () => {
  const html = sheet(undefined, {
    token: "private-import-id",
    ignored: ["<option>"],
    name: "<script>",
    host: "db.example.com",
    port: 5432,
    user: 'user" autofocus',
    database: "ledger",
    tls: "verify-full",
  });
  expect(html).toContain("From URL");
  expect(html).toContain('name="serverName"');
  expect(html).toContain("Another app on this Mac could receive your password and queries.");
  expect(html).toContain("&lt;option&gt;");
  expect(html).toContain("user&quot; autofocus");
  expect(html).not.toMatch(/private-import-id|<script>|New password/);
  expect(html).toContain("Before connecting");
  expect(html).toContain("Prevents you from enabling Write or Destructive mode.");
});
