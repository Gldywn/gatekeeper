import { expect, it, vi } from "vitest";
import {
  type Agent,
  activeSessions,
  detail,
  hasAgent,
  list,
  presence,
  sessionEntries,
  sessionNumbers,
} from "./access";
import type { Profile } from "./profile";
import { queue } from "./queue";
import { serviceSheet } from "./service";

it("keeps login approval, stopped, startup failure and SQLite contention distinct", () => {
  const permission = serviceSheet("permission", "1");
  expect(permission).toContain("Needs approval");
  expect(permission).toContain("Open System Settings");
  expect(permission).toContain("Allow Gatekeeper to run in the background in System Settings.");
  expect(permission).not.toContain("Disable");
  expect(serviceSheet("busy", "1")).toContain("The queue is busy.");
  expect(serviceSheet("unavailable", "1")).not.toContain("port");
  expect(serviceSheet("unavailable", "1")).toContain("Try again");
  expect(serviceSheet("unavailable", "1")).toContain('class="agents" disabled');
  const active = serviceSheet("login", "1");
  expect(active).not.toContain('class="agents" disabled');
  expect(active).toContain("Running");
  expect(active).toContain("Try again");
  expect(active).not.toContain("System Settings");
  expect(active).not.toContain('role="alert"');
  expect(serviceSheet("stopped", "1")).toContain("Stopped");
  for (const state of ["stopped", "unavailable"] as const) {
    expect(serviceSheet(state, "1")).toContain('class="models" disabled');
    const downloading = serviceSheet(state, "1", false, true);
    expect(downloading).toContain('class="models" ');
    expect(downloading).not.toContain('class="models" disabled');
    expect(downloading).toContain('class="agents" disabled');
    expect(downloading).toContain('class="permissions" disabled');
  }
  expect(serviceSheet("running", "<script>")).not.toContain("<script>");
});

it("keeps the installed version below all General settings", () => {
  const normal = serviceSheet("running", "1.2.3");
  expect(normal).toMatch(
    /General.*Gatekeeper service.*Alert sound.*Usage statistics.*Version 1\.2\.3/s,
  );
  expect(normal).toContain('aria-label="Alert sound" checked');
});

it.each([true, false])(
  "explains a blocked sound switch without changing the saved choice (%s)",
  (enabled) => {
    const sound = { enabled, blocked: true };
    const render = () => serviceSheet("running", "1", false, false, { sound });
    const toggle = (html: string) => html.match(/<input [^>]*data-setting="alertSound"[^>]*>/)?.[0];
    const muted = render();
    expect(muted).toContain('class="warning" role="alert"');
    expect(muted).toContain(
      'id="sound-summary">Allow notifications and sounds for Gatekeeper in System Settings > Notifications.',
    );
    expect(toggle(muted)).toContain('aria-describedby="sound-summary"');
    expect(toggle(muted)).toContain("disabled");
    expect(toggle(muted)).not.toContain("checked");
    sound.blocked = false;
    const allowed = render();
    expect(allowed).not.toContain('role="alert"');
    expect(toggle(allowed)).not.toContain("disabled");
    expect(toggle(allowed)?.includes("checked")).toBe(enabled);
  },
);

const agent: Agent = {
  id: "a",
  name: "Codex CLI 2",
  client: "codex-cli",
  sessions: [],
  allowed: [],
};
it("recognizes a registered agent before its first session, excluding Ask", () => {
  expect(hasAgent({ agents: [agent] })).toBe(true);
  expect(hasAgent({ agents: [{ ...agent, ask: true }] })).toBe(false);
  expect(hasAgent({ agents: [] })).toBe(false);
});

it("keeps the empty strip label when registration replaces the invitation with Settings", () => {
  const link = { hidden: false, disabled: true };
  const settings = { focus: vi.fn() };
  const title = { textContent: queue().match(/class="ae-title">([^<]+)/)?.[1] };
  const empty = { removeAttribute: vi.fn() };
  const strip = {
    querySelector: (selector: string) => ({ ".ae-title": title, ".agents-empty": empty })[selector],
  };
  const main = {
    querySelector: (selector: string) => (selector === ".agents-strip" ? strip : null),
  } as unknown as HTMLElement;
  const page = {
    activeElement: link as typeof link | null,
    querySelector: (selector: string) =>
      ({ ".setup-link": link, ".app-settings": settings })[selector],
  };
  vi.stubGlobal("document", page);
  const update = (agents: Agent[]) =>
    presence(main, { agents, lost: [] }, new Map(), {} as Profile, vi.fn());
  try {
    const ask = { ...agent, id: "ask", ask: true };
    update([ask]);
    expect(link).toEqual({ hidden: false, disabled: false });
    expect(title.textContent).toBe("No agent connected");
    expect(settings.focus).not.toHaveBeenCalled();
    update([ask, agent]);
    expect(link).toEqual({ hidden: true, disabled: true });
    expect(title.textContent).toBe("No agent connected");
    expect(empty.removeAttribute).toHaveBeenCalledWith("hidden");
    expect(settings.focus).toHaveBeenCalledOnce();
    page.activeElement = null;
    update([]);
    expect(link).toEqual({ hidden: false, disabled: false });
    expect(title.textContent).toBe("No agent connected");
    update([agent]);
    expect(settings.focus).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("counts a session only against the grant it used", () => {
  const profile = { profileId: "p", destinationRevision: "active" };
  const session = { sessionId: "s1", label: null, active: 1, seen: 1, version: null };
  const current = {
    ...agent,
    allowed: [{ ...profile, generation: "current" }],
    sessions: [
      { ...session, targets: ["old"] },
      { ...session, sessionId: "s2", targets: ["current"] },
    ],
  };
  expect(activeSessions(current, profile)).toHaveLength(1);
  expect(activeSessions(current, { ...profile, destinationRevision: "new" })).toHaveLength(0);
  expect(activeSessions(current)).toHaveLength(0);
});
it("names a single session and numbers unnamed sessions just like duplicate labels", () => {
  const profile = { profileId: "p", destinationRevision: "r" };
  const now = Date.now();
  const session = {
    sessionId: "s1",
    label: 'a<"\u200b',
    active: now,
    seen: now,
    version: null,
    targets: ["g"],
  };
  const current = { ...agent, allowed: [{ ...profile, generation: "g" }], sessions: [session] };
  for (const html of [sessionEntries(current, profile)[0], detail(current, [])]) {
    expect(html).toContain('aria-label="Codex CLI 2" title="Codex CLI 2"');
    expect(html).toContain(">a&lt;&quot;[U+200B]<");
    expect(html).not.toContain("\u200b");
  }
  const unnamed = {
    ...current,
    sessions: ["s1", "s2"].map((sessionId) => ({ ...session, sessionId, label: null })),
  };
  const { numbers, refresh } = sessionNumbers();
  refresh([unnamed], []);
  const html = sessionEntries(unnamed, profile, numbers)[0];
  expect(html).toContain('title="Codex CLI 2 #1"');
  expect(html).toMatch(/>Codex CLI 2<\/span>.*aria-label="Session 1"> #1<\/span>/);
  expect(html).toContain('aria-hidden="true" title="Codex CLI 2"');
  expect(detail(unnamed, [], numbers)).toContain('title="Codex CLI 2 #2"');
  refresh(
    [{ ...unnamed, sessions: unnamed.sessions.map((s) => ({ ...s, label: s.sessionId })) }],
    [],
  );
  expect(numbers.size).toBe(0);
  const pair = ["s3", "s4"].map((sessionId) => ({ ...session, sessionId, label: "Invoices" }));
  refresh([{ ...current, sessions: pair }], []);
  expect([...numbers.values()]).toEqual([1, 2]);
  refresh(
    [{ ...current, sessions: pair.map((s) => ({ ...s, sessionId: `new-${s.sessionId}` })) }],
    [],
  );
  expect([...numbers.values()]).toEqual([1, 2]);
});

it("keeps separate session names and idle times for one grant", () => {
  const profile = { profileId: "p", destinationRevision: "r" };
  const now = Date.now();
  const live = {
    sessionId: "s1",
    label: "<task>",
    active: now,
    seen: now,
    version: null,
    targets: ["g"],
  };
  const current = {
    ...agent,
    allowed: [{ ...profile, generation: "g" }],
    sessions: [
      live,
      { ...live, sessionId: "s2", active: now - 7 * 60000 },
      { ...live, sessionId: "s3", label: "Other", targets: ["old"] },
    ],
  };
  const { numbers, refresh } = sessionNumbers();
  refresh([current], []);
  const rows = sessionEntries(current, profile, numbers);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatch(/&lt;task&gt;<\/span>.* #1<\/span>.*Active/);
  expect(rows[1]).toMatch(/&lt;task&gt;<\/span>.* #2<\/span>.*Idle for 7 min/);
});

it("groups Ask first and keeps each row tied to its original registration", () => {
  const ask = { ...agent, id: "ask", ask: true, name: "Codex CLI in Ask" };
  const groups = (agents: Agent[]) =>
    list(agents)
      .split('<div class="bunch">')
      .slice(1)
      .map((group) => group.match(/data-agent="\d+"|Connect an agent/g));
  expect(groups([agent, ask])).toEqual([
    ['data-agent="1"'],
    ['data-agent="0"', "Connect an agent"],
  ]);
  expect(groups([ask])).toEqual([['data-agent="0"'], ["Connect an agent"]]);
  expect(groups([agent])).toEqual([['data-agent="0"', "Connect an agent"]]);
  expect(groups([])).toEqual([["Connect an agent"]]);
});

it("badges only known Ask registrations in the list and access identity", () => {
  const ask = { ...agent, ask: true, name: "Codex CLI in Ask" };
  const unknown = { ...ask, client: "constructor", name: "<other>" };
  for (const render of [(a: Agent) => list([a]), (a: Agent) => detail(a, [])]) {
    const html = render(ask);
    expect(html.match(/class="ct-tag"/g)).toHaveLength(1);
    expect(html).toMatch(/Codex CLI <bdi [^>]+>in Ask<\/bdi>/);
    expect(render(agent)).not.toContain("ct-tag");
    expect(render(unknown)).toContain("&lt;other&gt;");
  }
});

it("shows the session version only for external registrations", () => {
  const sessions = [{ sessionId: "s1", label: null, active: 1, seen: 1, version: "1.2.3" }];
  const ask = { ...agent, sessions, ask: true, name: "Codex CLI in Ask" };
  expect(detail(ask, [])).not.toContain("client-version");
  expect(detail({ ...agent, sessions, ask: false }, [])).toContain(
    '<span class="client-version">1.2.3</span>',
  );
});

it("lists retained access by database without adding inactive sessions to the connection", () => {
  const profile = {
    profileId: "p",
    destinationRevision: "1",
    database: "billing",
    name: "Books",
    readOnly: true,
    host: "billing.db.example.com",
    port: 5432,
    tls: "verify-full",
    user: "analyst",
    editId: "edit",
    hasPassword: true,
    caName: null,
    settings: { schemaAccess: false, recentlyResolved: 20, autoStopMinutes: 5 },
  } satisfies Profile;
  const current = {
    ...agent,
    allowed: [{ profileId: "p", destinationRevision: "1", generation: "current" }],
    inactive: [
      { profileId: "p", destinationRevision: "2", generation: "saved", database: "analytics" },
    ],
    sessions: [
      { sessionId: "s", label: null, active: 1, seen: 1, version: null, targets: ["saved"] },
    ],
  };
  const page = detail(current, [profile]);
  expect(page.match(/data-withdraw=/g)).toHaveLength(2);
  expect(page).toContain("billing");
  expect(page).toContain("analytics");
  expect(activeSessions(current, profile)).toEqual([]);
});

it("keeps a single access selectable and shows stale grants nowhere", () => {
  expect(list([agent]).match(/data-agent=/g)).toHaveLength(1);
  expect(
    detail(
      { ...agent, allowed: [{ profileId: "p", destinationRevision: "gone", generation: "old" }] },
      [],
    ),
  ).not.toContain("data-withdraw");
  expect(detail(agent, [])).toContain("No active sessions");
  expect(detail(agent, [])).toContain("Revoke access");
  expect(list([agent], false)).toContain('class="lined add-row connect" disabled');
  expect(list([agent], false)).toContain('data-agent="0"');
});
it("escapes untrusted session text and preserves unknown clients and idle labels", () => {
  const now = Date.now();
  const html = detail(
    {
      ...agent,
      client: 'report-"bot"',
      sessions: [
        { sessionId: "s1", label: "<b>Work", active: now, seen: now, version: "<script>" },
        { sessionId: "s2", label: "Other", active: now - 480000, seen: now, version: null },
      ],
    },
    [],
  );
  expect(html).toContain("Active");
  expect(html).toContain("Idle for 8 min");
  expect(html).toContain('data-harness="report-&quot;bot&quot;"');
  expect(html).not.toMatch(/<script>|<b>Work/);
  expect(html).toContain("polygon");
});
