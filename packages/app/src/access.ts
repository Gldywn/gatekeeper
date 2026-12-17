import { escapeName } from "../../plugin/src/html";
import {
  agentBadge,
  alertTriangleIcon,
  botIcon,
  chevronRight,
  gearIcon,
} from "../../plugin/src/icons";
import { opening, type Route } from "./controls";
import { confirmChange, type Profile } from "./profile";
import { revealTogether } from "./readiness";
import { heading } from "./setup";

type Session = {
  label: string | null;
  version: string | null;
  active: number;
  seen: number;
  targets?: string[];
};
export type Agent = {
  id: string;
  name: string;
  client: string;
  sessions: Session[];
  allowed: { generation: string; profileId: string; destinationRevision: string }[];
};
export type Roster = {
  routes?: Route[];
  agents: Agent[];
  lost: { id: string; seconds: number | null }[];
};
const minutes = (time: number) => Math.max(0, Math.floor((Date.now() - time) / 60000));
const status = (active: number) => (minutes(active) ? `Idle · ${minutes(active)} min` : "Active");
const done = '<button type="button" class="plain done">Done</button>';

export function list(agents: Agent[], canConnect = true) {
  const rows = agents
    .map(
      (agent, index) =>
        `<button type="button" class="lined" data-agent="${index}">${agentBadge(agent.client)}<b>${escapeName(agent.name)}</b>${chevronRight}</button>`,
    )
    .join("");
  return `<section class="sheet flow roster" aria-labelledby="heading">${heading("Settings", gearIcon)}
  <div class="flowbody"><div class="tabs"><button type="button" class="service">Service</button><button type="button" disabled aria-pressed="true">Agents</button></div>
  <div class="bunch">${rows}</div></div>
  <footer><button type="button" class="plain connect" ${canConnect ? "" : "disabled"}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>Connect an agent</button>${done}</footer></section>`;
}

function allowed(agent: Agent, profiles: Profile[]) {
  return profiles.flatMap((profile) => {
    const grant = agent.allowed.find(
      (g) =>
        g.profileId === profile.profileId && g.destinationRevision === profile.destinationRevision,
    );
    return grant ? [{ ...profile, generation: grant.generation }] : [];
  });
}
export function detail(agent: Agent, profiles: Profile[]) {
  const version = agent.sessions.find((s) => s.version)?.version;
  const recent = agent.sessions.length
    ? minutes(Math.max(...agent.sessions.map((s) => s.seen)))
    : null;
  const rows = allowed(agent, profiles)
    .map(
      (p, i) =>
        `<div class="grantrow lined"><div><b>${escapeName(p.name)}</b><code>${escapeName(`${p.host}/${p.database}`)}</code></div><button type="button" class="plain danger" data-withdraw="${i}">Revoke</button></div>`,
    )
    .join("");
  const sessions = agent.sessions
    .map(
      (s) =>
        `<div class="lined"><b>${escapeName(s.label || agent.name)}</b><small>${status(s.active)}</small></div>`,
    )
    .join("");
  return `<section class="sheet flow access" aria-labelledby="heading">${heading("Agent access")}
 <div class="flowbody"><div class="identity">${agentBadge(agent.client)}<b>${escapeName(agent.name)}${version ? ` <span class="client-version">· ${escapeName(version)}</span>` : ""}</b>
 <small>${recent === null ? "" : recent ? `${recent} min ago` : "Just now"}</small></div>
 <b>Allowed connections</b>${rows}<b>Sessions</b>${sessions ? `<div class="bunch">${sessions}</div>` : "<p>No active sessions</p>"}</div>
 <footer><button type="button" class="plain danger revoke">Revoke access…</button>${done}</footer></section>`;
}

export function accesses(
  main: HTMLElement,
  profiles: Profile[],
  connect: () => void,
  close: () => void,
  service: () => void,
) {
  let roster: Roster = { agents: [], lost: [] };
  let selected: string | undefined;
  let previous = "";
  let busy = false;
  let live = true;
  const invoke = async (action: string, id?: string) =>
    window.__TAURI__.core.invoke("shell", { action, id }) as Promise<Roster>;
  function exit(callback: () => void) {
    live = false;
    clearInterval(timer);
    callback();
  }
  const find = (selector: string) => main.querySelector<HTMLButtonElement>(selector)!;
  function paint(focus?: string) {
    const agent = roster.agents.find((a) => a.id === selected);
    if (!agent) selected = undefined;
    const content = agent ? detail(agent, profiles) : list(roster.agents, !!profiles.length);
    const identity = JSON.stringify([content, roster.agents.map((a) => a.id), agent?.allowed]);
    if (previous === identity && !focus) return;
    previous = identity;
    const index = Array.from(main.querySelectorAll("button")).indexOf(
      document.activeElement as HTMLButtonElement,
    );
    main.innerHTML = content;
    const back = () => {
      if (!agent) return exit(close);
      selected = undefined;
      paint(`[data-agent="${roster.agents.findIndex((a) => a.id === agent.id)}"]`);
    };
    find(".close").onclick = back;
    find(".done").onclick = back;
    if (agent) {
      const revoke = find(".revoke");
      revoke.onclick = () => remove(revoke, agent);
      const grants = allowed(agent, profiles);
      main.querySelectorAll<HTMLButtonElement>("[data-withdraw]").forEach((button, i) => {
        button.onclick = () => remove(button, agent, grants[i]);
      });
    } else {
      find(".service").onclick = () => exit(service);
      find(".connect").onclick = () => exit(connect);
      main.querySelectorAll<HTMLButtonElement>("[data-agent]").forEach((button, i) => {
        button.onclick = () => {
          selected = roster.agents[i].id;
          paint(".done");
        };
      });
    }
    (focus ? find(focus) : main.querySelectorAll("button")[index])?.focus();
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
        profile ? `Revoke access to ${profile.name}?` : `Revoke ${agent.name}?`,
        profile ? `${agent.name} · ${profile.host}/${profile.database}` : "",
        "Revoke",
      );
      if (!accepted || !live) return;
      await revealTogether(main, async () => {
        const next = await invoke(profile ? "withdraw" : "revoke", profile?.generation ?? agent.id);
        return () => {
          roster = next;
          if (!profile) selected = undefined;
          paint(".done");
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
  let reading = false;
  async function refresh() {
    if (busy || reading || !live) return;
    reading = true;
    try {
      const next = await invoke("accesses");
      if (!live || busy) return;
      roster = next;
      paint(previous ? undefined : ".done");
    } finally {
      reading = false;
    }
  }
  const timer = setInterval(() => void refresh().catch(() => {}), 1000);
  void refresh().catch(() => exit(close));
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

export function presence(
  main: HTMLElement,
  roster: Roster,
  profile: Profile | undefined,
  edit: () => void,
) {
  const link = document.querySelector<HTMLButtonElement>(".setup-link");
  const strip = main.querySelector<HTMLElement>(".agents-strip");
  if (!strip || !link) return;
  const active = roster.agents.flatMap((a) => {
    const sessions = activeSessions(a, profile);
    if (!sessions.length) return [];
    const latest = Math.max(...sessions.map((s) => s.active));
    return [
      `<span class="agent-chip${minutes(latest) ? "" : " active"}">${agentBadge(a.client)}<span class="ac-name">${escapeName(a.name)}</span><span class="ac-meta">${status(latest)}</span></span>`,
    ];
  });
  const label = roster.agents.length ? "Sessions" : "Agent setup";
  link.disabled = !profile && !roster.agents.length;
  if (link.textContent !== label) link.innerHTML = botIcon + label;
  if (active.length) {
    const empty = strip.querySelector<HTMLElement>(".agents-empty");
    if (empty) empty.hidden = true;
    let group = strip.querySelector<HTMLElement>(".agent-group");
    if (!group) {
      group = document.createElement("div");
      group.className = "agent-group";
      strip.append(group);
    }
    if (group.innerHTML !== active.join("")) group.innerHTML = active.join("");
  } else {
    strip.querySelector(".agent-group")?.remove();
    strip.querySelector(".agents-empty")?.removeAttribute("hidden");
  }
  const route = roster.routes?.find(
    (r) => r.id === profile?.profileId && r.revision === profile.destinationRevision,
  );
  const disconnect = main.querySelector<HTMLButtonElement>(".bar-right [data-control=disconnect]");
  if (route?.phase.state === "ready") {
    main.querySelector(".context")?.remove();
    if (disconnect?.dataset.attempt !== route.attempt) {
      disconnect?.remove();
      main
        .querySelector(".bar-right")
        ?.insertAdjacentHTML(
          "afterbegin",
          `<button type="button" class="gear" data-control="disconnect" aria-label="Disconnect" title="Disconnect" data-attempt="${escapeName(route.attempt)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 2v10M6 5a9 9 0 1 0 12 0"/></svg></button>`,
        );
    }
    return;
  }
  disconnect?.remove();
  if (profile && route) {
    main.querySelector(".context:not(.opening)")?.remove();
    const bar = opening(main.querySelector(".gk")!, route, profile, edit);
    const cancel = bar?.querySelector<HTMLButtonElement>(".stop-setup");
    if (cancel)
      cancel.onclick = () =>
        void window.__TAURI__.core.invoke("shell", {
          action: "cancelOpening",
          attempt: route.attempt,
        });
    return;
  }
  main.querySelector(".opening")?.remove();
  const lost = roster.lost.find((p) => p.id === profile?.profileId);
  if (!lost) {
    main.querySelector(".context")?.remove();
    return;
  }
  if (!main.querySelector(".context")) {
    main
      .querySelector(".gk")!
      .insertAdjacentHTML(
        "afterbegin",
        `<div class="context">${alertTriangleIcon}Connection lost.<span role="timer"></span><button type="button" class="plain">Edit connection</button></div>`,
      );
    main.querySelector<HTMLButtonElement>(".context button")!.onclick = edit;
  }
  main.querySelector('[role="timer"]')!.textContent =
    lost.seconds === null ? "" : lost.seconds ? `Retrying in ${lost.seconds} s` : "Retrying…";
}
