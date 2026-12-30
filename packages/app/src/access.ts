import { visibleControls } from "../../sql/src/sanitize";
import { escapeName } from "../../ui/src/html";
import { agentBadge, chevronRight } from "../../ui/src/icons";
import { mention, tagHtml } from "../../ui/src/render/connection";
import { sessionNameHtml } from "../../ui/src/render/inbox";
import type { SessionMeta } from "../../ui/src/types";
import { askAgents } from "./agents";
import { addBack, type Back, heading, setText } from "./appearance";
import { opening, type Route } from "./controls";
import { tabs } from "./models";
import { signal as light } from "./motion";
import { confirmChange, type Profile } from "./profile";
import { identity } from "./rail";
import { follow, latest, revealTogether } from "./readiness";
import { concernsCertificate } from "./trust";

type Session = {
  sessionId: string;
  label: string | null;
  version: string | null;
  active: number;
  seen: number;
  targets?: string[];
};
export type Agent = {
  ask?: boolean;
  id: string;
  name: string;
  client: string;
  sessions: Session[];
  allowed: { generation: string; profileId: string; destinationRevision: string }[];
  inactive?: {
    generation: string;
    profileId: string;
    destinationRevision: string;
    database: string;
  }[];
};
export type Roster = {
  routes?: Route[];
  agents: Agent[];
  lost: { id: string; seconds: number | null }[];
};
export const hasAgent = (roster: Pick<Roster, "agents">) => roster.agents.some((a) => !a.ask);

const minutes = (time: number) => Math.max(0, Math.floor((Date.now() - time) / 60000));
const signal =
  '<svg class="signal" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path fill="var(--face-right,#4bbc8c)" d="M8.6 1.6q1.4-.8 2.8 0l5.2 3Q18 5.4 18 7v6q0 1.6-1.4 2.4l-5.2 3q-1.4.8-2.8 0l-5.2-3Q2 14.6 2 13V7q0-1.6 1.4-2.4Z"/><path fill="var(--face-left,#79deaa)" d="M2.4 5.6 10 10v8.8q-.7 0-1.4-.4l-5.2-3Q2 14.6 2 13V7q0-.8.4-1.4"/><path fill="var(--face-top,#aeefcc)" d="M2.4 5.6q.3-.6 1-1l5.2-3q1.4-.8 2.8 0l5.2 3q.7.4 1 1L10 10Z"/><path class="facet" fill="var(--reflex,#e1fff1)" d="M10 1.2 13.7 7.8 10 10 6.3 7.8Z"/><path class="glow" fill="var(--glimmer,#b3ffdb)" d="m10 10 3.7-2.2L10 18.8Z"/></svg>';
function status(active: number, extra = "") {
  const idle = minutes(active);
  const label = idle ? `Idle for ${idle} min` : "Active";
  return `<span class="activity ${extra}${idle ? " rest" : ""}" role="img" aria-label="${label}" title="${label}">${signal}${idle ? `<span>${idle} min</span>` : ""}</span>`;
}

function registrationName({ ask, client, name }: Agent) {
  if (!ask || !Object.hasOwn(askAgents, client)) return escapeName(name);
  return `${escapeName(askAgents[client])} ${tagHtml({ name: "in Ask", color: "Honey" })}`;
}

export function list(agents: Agent[], canConnect = true) {
  let ask = "";
  let rows = "";
  for (const [index, agent] of agents.entries()) {
    const row = `<button type="button" class="lined" data-agent="${index}" data-harness="${escapeName(agent.client)}">${agentBadge(agent.client)}<b>${registrationName(agent)}</b>${chevronRight}</button>`;
    if (agent.ask) ask += row;
    else rows += row;
  }
  return `<section class="sheet flow roster" aria-labelledby="heading">${heading("Settings")}
  <div class="flowbody">${tabs("agents")}
  ${ask ? `<div class="bunch">${ask}</div>` : ""}
  <div class="bunch">${rows}<button type="button" class="lined add-row connect" ${canConnect ? "" : "disabled"}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>Connect an agent</button></div></div></section>`;
}

function allowed(agent: Agent, profiles: Profile[]) {
  return profiles.flatMap((profile) => {
    const grant = agent.allowed.find(
      (g) =>
        g.profileId === profile.profileId && g.destinationRevision === profile.destinationRevision,
    );
    const rows = grant ? [{ ...profile, generation: grant.generation }] : [];
    for (const saved of agent.inactive ?? [])
      if (saved.profileId === profile.profileId)
        rows.push({
          ...profile,
          generation: saved.generation,
          destinationRevision: saved.destinationRevision,
          database: saved.database,
        });
    return rows;
  });
}
export function detail(agent: Agent, profiles: Profile[], numbers = new Map<string, number>()) {
  const version = agent.ask ? null : agent.sessions.find((s) => s.version)?.version;
  const recent = agent.sessions.length
    ? minutes(Math.max(...agent.sessions.map((s) => s.seen)))
    : null;
  const rows = allowed(agent, profiles)
    .map(
      (p, i) =>
        `<div class="grantrow lined">${identity(p)}<button type="button" class="plain danger" data-withdraw="${i}">Revoke</button></div>`,
    )
    .join("");
  const sessions = agent.sessions
    .map((s) => {
      const name = s.label?.trim() || agent.name;
      return `<div class="lined">${agentBadge(agent.client, agent.name, name === agent.name)}<b>${sessionNameHtml(name, numbers.get(s.sessionId), "access-session")}</b>${status(s.active)}</div>`;
    })
    .join("");
  return `<section class="sheet flow access" aria-labelledby="heading">${heading("Agent access", { back: "Agents" })}
 <div class="flowbody" data-harness="${escapeName(agent.client)}"><div class="identity">${agentBadge(agent.client)}<b>${registrationName(agent)}${version ? ` <span class="client-version">${escapeName(version)}</span>` : ""}
 <small>${recent === null ? "" : recent ? `${recent} min ago` : "Just now"}</small></b><button type="button" class="plain danger revoke">Revoke access…</button></div>
 <b>Allowed connections</b>${rows ? `<div class="bunch">${rows}</div>` : ""}<b>Sessions</b>${sessions ? `<div class="bunch">${sessions}</div>` : "<p>No active sessions</p>"}</div></section>`;
}

export function accesses(
  main: HTMLElement,
  profiles: Profile[],
  connect: (top: number) => void,
  close: () => void,
  service: () => void,
  models: () => void,
  permissions: () => void,
  numbers: Map<string, number>,
  returnTo?: Back,
  restore?: number,
) {
  let roster: Roster = { agents: [], lost: [] };
  let selected: string | undefined;
  let previous = "";
  let top = restore ?? 0;
  let busy = false;
  let live = true;
  const invoke = async (action: string, id?: string) =>
    window.__TAURI__.core.invoke("shell", { action, id }) as Promise<Roster>;
  function exit(callback: () => void) {
    live = false;
    stop?.();
    callback();
  }
  const find = (selector: string) => main.querySelector<HTMLButtonElement>(selector)!;
  function paint(focus?: string) {
    const agent = roster.agents.find((a) => a.id === selected);
    if (!agent) selected = undefined;
    const content = agent
      ? detail(agent, profiles, numbers)
      : list(roster.agents, !!profiles.length);
    const identity = JSON.stringify([
      content,
      roster.agents.map((a) => a.id),
      agent?.allowed,
      agent?.inactive,
    ]);
    if (previous === identity && !focus) return;
    previous = identity;
    const index = Array.from(main.querySelectorAll("button")).indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const scroll = main.querySelector(".flowbody")?.scrollTop ?? 0;
    main.innerHTML = content;
    if (!agent && returnTo) addBack(main, { label: returnTo.label, go: () => exit(returnTo.go) });
    const back = () => {
      if (!agent) return exit(close);
      selected = undefined;
      paint(`[data-agent="${roster.agents.findIndex((a) => a.id === agent.id)}"]`);
    };
    find(".close").onclick = () => exit(close);
    if (agent) find(".back").onclick = back;
    if (agent) {
      const revoke = find(".revoke");
      revoke.onclick = () => remove(revoke, agent);
      const grants = allowed(agent, profiles);
      main.querySelectorAll<HTMLButtonElement>("[data-withdraw]").forEach((button, i) => {
        button.onclick = () => remove(button, agent, grants[i]);
      });
    } else {
      find(".service").onclick = () => exit(service);
      find(".models").onclick = () => exit(models);
      find(".permissions").onclick = () => exit(permissions);
      find(".connect").onclick = () => exit(() => connect(find(".flowbody").scrollTop));
      main.querySelectorAll<HTMLButtonElement>("[data-agent]").forEach((button) => {
        button.onclick = () => {
          top = find(".flowbody").scrollTop;
          selected = roster.agents[Number(button.dataset.agent)].id;
          paint(selected ? ".back" : ".close");
        };
      });
    }
    find(".flowbody").scrollTop = focus ? (agent ? 0 : top) : scroll;
    (focus ? find(focus) : main.querySelectorAll("button")[index])?.focus({ preventScroll: true });
  }
  async function remove(
    button: HTMLButtonElement,
    agent: Agent,
    profile?: Profile & { generation: string },
  ) {
    if (busy) return;
    busy = true;
    try {
      const accepted = await confirmChange(
        profile ? { html: `Revoke access to${mention(profile, "?")}` } : `Revoke ${agent.name}?`,
        profile
          ? {
              html: `${escapeName(agent.name)}\n${escapeName(profile.host)}/<code class="database">${escapeName(profile.database)}</code>`,
            }
          : "",
        "Revoke",
      );
      if (!accepted || !live) return;
      await revealTogether(main, async () => {
        const next = await invoke(profile ? "withdraw" : "revoke", profile?.generation ?? agent.id);
        return () => {
          roster = next;
          if (!profile) selected = undefined;
          paint(selected ? ".back" : ".close");
        };
      });
    } catch {
      if (live) {
        button.textContent = "Try again";
        button.onclick = () => remove(button, agent, profile);
      }
    } finally {
      busy = false;
    }
  }
  const refresh = latest(async () => {
    if (busy || !live) return;
    const next = await invoke("accesses");
    if (!live || busy) return;
    roster = next;
    paint();
  });
  let stop: (() => void) | undefined;
  void revealTogether(main, async () => {
    const next = await invoke("accesses");
    return () => {
      roster = next;
      paint(restore === undefined ? ".close" : ".connect");
      stop = follow(() => void refresh());
    };
  }).catch(close);
}

// A restart can leave the window with an empty snapshot until the host
// reclaims pending requests. Only pin numbers already shown on a request.
export function sessionNumbers() {
  const pinned = new Map<string, { number: number; expiresAt: number }>();
  const numbers = new Map<string, number>();
  function refresh(agents: Agent[], reviews: { session: SessionMeta | null; expiresAt: number }[]) {
    const groups = new Map<string, Set<string>>();
    function add(id: string, client: string | null, label: string) {
      const key = JSON.stringify([client, visibleControls(label).replace(/[ \t\r\n]+/g, " ")]);
      const group = groups.get(key) ?? new Set<string>();
      group.add(id);
      groups.set(key, group);
    }
    for (const agent of agents)
      for (const s of agent.sessions) add(s.sessionId, agent.client, s.label?.trim() || agent.name);
    const pending = new Map<string, number>();
    for (const { session: s, expiresAt } of reviews) {
      if (!s) continue;
      add(s.sessionId, s.harness, s.sessionLabel?.trim() || s.project || s.sessionId);
      pending.set(s.sessionId, Math.max(pending.get(s.sessionId) ?? 0, expiresAt));
    }
    const now = Date.now();
    for (const [id, pin] of pinned) if (pin.expiresAt <= now) pinned.delete(id);
    const showing = new Set<string>();
    for (const group of groups.values())
      if (group.size > 1) for (const id of group) showing.add(id);
    for (const id of pending.keys()) if (pinned.has(id)) showing.add(id);
    for (const id of numbers.keys()) if (!showing.has(id)) numbers.delete(id);

    const taken = new Set(numbers.values());
    for (const pin of pinned.values()) taken.add(pin.number);
    let next = 1;
    for (const id of showing) {
      const pin = pinned.get(id);
      while (taken.has(next)) next++;
      const number = pin?.number ?? numbers.get(id) ?? next++;
      numbers.set(id, number);
      const expiresAt = pending.get(id);
      if (expiresAt)
        pinned.set(id, { number, expiresAt: Math.max(pin?.expiresAt ?? 0, expiresAt) });
    }
  }
  return { numbers, refresh };
}

export function activeSessions(
  agent: Agent,
  profile?: Pick<Profile, "profileId" | "destinationRevision">,
) {
  if (!profile) return [];
  const grant = agent.allowed.find(
    (g) =>
      g.profileId === profile.profileId && g.destinationRevision === profile.destinationRevision,
  );
  return grant ? agent.sessions.filter((s) => s.targets?.includes(grant.generation)) : [];
}

export function sessionEntries(
  agent: Agent,
  profile?: Pick<Profile, "profileId" | "destinationRevision">,
  numbers = new Map<string, number>(),
) {
  return activeSessions(agent, profile).map((s) => {
    const name = s.label?.trim() || agent.name;
    return `<span class="agent-chip" data-harness="${escapeName(agent.client)}">${agentBadge(agent.client, agent.name, name === agent.name)}${sessionNameHtml(name, numbers.get(s.sessionId), "ac-name")}${status(s.active, "ac-meta")}</span>`;
  });
}

// A renamed, reordered or additional session must not look like the agent waking up.
const idle = new WeakMap<Element, Set<string>>();
function signalActivity(group: HTMLElement, agents: Agent[], profile?: Profile) {
  const before = idle.get(group);
  const resting = new Set<string>();
  let index = 0;
  for (const agent of agents) {
    const sessions = activeSessions(agent, profile);
    const awake = sessions.findIndex((s) => !minutes(s.active));
    if (sessions.length && awake < 0) resting.add(agent.id);
    if (awake >= 0 && before?.has(agent.id)) light(group.children[index + awake], "facets");
    index += sessions.length;
  }
  idle.set(group, resting);
}

export function presence(
  main: HTMLElement,
  roster: Roster,
  numbers: Map<string, number>,
  profile: Profile | undefined,
  edit: (retest?: boolean) => void,
) {
  const link = document.querySelector<HTMLButtonElement>(".setup-link");
  const strip = main.querySelector<HTMLElement>(".agents-strip");
  if (!strip || !link) return;
  const active = roster.agents.flatMap((agent) => sessionEntries(agent, profile, numbers));
  const connected = hasAgent(roster);
  if (connected && document.activeElement === link)
    document.querySelector<HTMLElement>(".app-settings")?.focus({ preventScroll: true });
  link.hidden = connected;
  link.disabled = connected || !profile;
  if (active.length) {
    const empty = strip.querySelector<HTMLElement>(".agents-empty");
    if (empty) empty.hidden = true;
    let group = strip.querySelector<HTMLElement>(".agent-group");
    if (!group) {
      group = document.createElement("div");
      group.className = "agent-group";
      group.tabIndex = 0;
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", "Agents");
      strip.append(group);
    }
    const html = active.join("");
    if (group.dataset.html !== html) {
      group.dataset.html = html;
      group.innerHTML = html;
      signalActivity(group, roster.agents, profile);
    }
  } else {
    strip.querySelector(".agent-group")?.remove();
    strip.querySelector(".agents-empty")?.removeAttribute("hidden");
    setText(
      strip.querySelector(".ae-title"),
      connected ? "No sessions on this connection" : "No agent connected",
    );
  }
  const route = roster.routes?.find(
    (r) => r.id === profile?.profileId && r.revision === profile.destinationRevision,
  );
  if (profile && route && route.phase.state !== "ready") {
    main.querySelector(".gk .context:not(.opening)")?.remove();
    const bar = opening(main.querySelector(".gk")!, route, profile, () =>
      edit(concernsCertificate(route.phase.cause)),
    );
    const cancel = bar?.querySelector<HTMLButtonElement>(".stop-setup");
    if (cancel)
      cancel.onclick = () =>
        void window.__TAURI__.core.invoke("shell", {
          action: "cancelOpening",
          attempt: route.attempt,
        });
    return;
  }
  main.querySelector(".gk .context")?.remove();
}
