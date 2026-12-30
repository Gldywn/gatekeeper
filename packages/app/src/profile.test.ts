import { expect, it, vi } from "vitest";
import * as native from "./controls";
import {
  connected,
  editProfile,
  identifier,
  nameInUse,
  type Profile,
  readCertificate,
  sheet,
} from "./profile";
import { cells, labeled } from "./rail";
import { settingsHtml } from "./settings";
import * as sheets from "./sheet";
import * as tags from "./tags";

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

function editorFixture() {
  // Stand-ins for all that the form reads and writes, made as it asks for them.
  let printed = false;
  const made = new Map<string, unknown>();
  const stand = (): object =>
    new Proxy(
      { dataset: {}, value: "", isConnected: true, inert: false } as Record<string, unknown>,
      {
        get: (own, key) => {
          if (typeof key !== "string" || key in own) return Reflect.get(own, key);
          if (key === "classList") return stand();
          return key.startsWith("query") ? query(key) : () => null;
        },
      },
    );
  const bar = {
    remove() {
      printed = false;
    },
  };
  const query = (key: string) => (selector: string) => {
    if (key === "querySelectorAll") return [];
    if (selector.endsWith(".opening")) return printed ? bar : null;
    if (/failure|field-error|\.saved|\.issue/.test(selector)) return null;
    if (!made.has(selector)) made.set(selector, stand());
    return made.get(selector);
  };
  const invoke = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
  vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
  vi.stubGlobal("document", { createElement: stand, body: stand() });
  vi.spyOn(native, "layout").mockResolvedValue();
  vi.spyOn(native, "opening").mockImplementation(() => {
    printed = true;
    return undefined;
  });
  const start = vi.spyOn(native, "startEditor").mockResolvedValue();
  const original: Profile = {
    profileId: "p",
    destinationRevision: "b",
    activation: "before",
    editId: "active",
    defaultDatabase: "billing",
    database: "analytics",
    name: "Billing",
    host: "db.example.com",
    port: 5432,
    user: "analyst",
    tls: "verify-full",
    readOnly: true,
    hasPassword: false,
    caName: null,
    settings: { schemaAccess: false, recentlyResolved: 20 },
  };
  const saved: Profile = {
    ...original,
    tag: { id: "t", name: "Prod", color: "Sky" },
    destinationRevision: "a",
    activation: "after",
    database: "billing",
    editId: "returned",
  };
  return {
    start,
    invoke,
    made,
    original,
    saved,
    main: stand() as HTMLElement,
    printed: () => printed,
  };
}

it.each([false, true])(
  "keeps Delete password after Cancel, with deferred return %s",
  async (returned) => {
    const { start, invoke, made, original, saved, main } = editorFixture();
    original.hasPassword = true;
    const updated = { ...(returned ? saved : original), editId: "forgot", hasPassword: false };
    const state = { profiles: [updated], profileId: "p" };
    invoke.mockReset().mockResolvedValue(state);
    vi.stubGlobal("DocumentFragment", class {});
    vi.spyOn(sheets, "showConfirmation").mockImplementation((dialog) => {
      dialog.returnValue = "yes";
      dialog.onclose!(new Event("close"));
    });
    const click = (key: string) =>
      (made.get(key) as HTMLButtonElement).onclick!({} as PointerEvent);
    try {
      const refresh = editProfile(main, original, () => {}, [original]);
      if (returned) refresh([saved]);
      await click(".forget");
      await vi.waitFor(() => expect(start.mock.calls.at(-1)![0].editId).toBe("forgot"));
      expect(invoke).toHaveBeenCalledWith("shell", {
        action: "forget",
        editId: returned ? "returned" : "active",
      });
      click(".cancel");
      expect(original).toMatchObject({
        editId: returned ? "active" : "forgot",
        hasPassword: returned,
        activation: "before",
      });
      const row = returned ? updated : original;
      editProfile(main, row, () => {}, [row]);
      click(".btn");
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(
          "shell",
          expect.objectContaining({ action: "save", editId: "forgot" }),
        ),
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps typed fields through a database change without rebinding the panel on a tag save", async () => {
  const { start, made, main, original, saved } = editorFixture();
  const picker = vi.spyOn(tags, "tagPicker");
  try {
    const refresh = editProfile(main, original, () => {}, [original]);
    const [session] = start.mock.calls[0];
    const name = made.get('[name="name"]') as HTMLInputElement;
    name.value = "Billing operations";
    picker.mock.calls[0][3]({ profiles: [saved], profileId: null });
    expect(original).toMatchObject({
      tag: saved.tag,
      database: "analytics",
      activation: "before",
      editId: "active",
      destinationRevision: "b",
    });
    session.form.inert = true;
    refresh([saved]);
    expect(session.editId).toBe("active");
    session.form.inert = false;
    refresh([saved]);
    expect(start).toHaveBeenLastCalledWith(session);
    expect(session.editId).toBe("returned");
    expect(await session.read()).toMatchObject({
      editId: "returned",
      fields: { name: "Billing operations" },
    });
    expect(original.editId).toBe("active");
    refresh([saved]);
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("lets go of what a failed test printed once an edit takes its button away", async () => {
  const { start, invoke, main, printed } = editorFixture();
  const released = { action: "cancelOpening", attempt: "one" };
  try {
    editProfile(main, undefined, () => {}, []);
    const [form] = start.mock.calls[0];
    form.finish("test", {
      ...{ id: "", revision: "", attempt: "one", hasOutput: true },
      phase: { state: "timeout", number: 1, total: 1, cause: "unreachable" },
    });
    expect(printed()).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("shell", released);
    form.form.oninput!({ target: null } as unknown as InputEvent);
    expect(printed()).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("shell", released);
    // A refused release is asked again before the next test, then settled for good.
    await new Promise((resolve) => setTimeout(resolve));
    await form.read();
    await form.read();
    expect(invoke.mock.calls).toEqual([
      ["shell", released],
      ["shell", released],
    ]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
