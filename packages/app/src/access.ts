import { escapeName } from "../../ui/src/html";
import { agentBadge, alertTriangleIcon, botIcon, chevronRight } from "../../ui/src/icons";
import { mention } from "../../ui/src/render/connection";
import { heading } from "./appearance";
import { opening, type Route } from "./controls";
import { tabs } from "./models";
import { confirmChange, type Profile } from "./profile";
import { identity } from "./rail";
import { revealTogether } from "./readiness";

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
const signal =
  '<svg class="signal" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path fill="var(--face-right,#4bbc8c)" d="M8.6 1.6q1.4-.8 2.8 0l5.2 3Q18 5.4 18 7v6q0 1.6-1.4 2.4l-5.2 3q-1.4.8-2.8 0l-5.2-3Q2 14.6 2 13V7q0-1.6 1.4-2.4Z"/><path fill="var(--face-left,#79deaa)" d="M2.4 5.6 10 10v8.8q-.7 0-1.4-.4l-5.2-3Q2 14.6 2 13V7q0-.8.4-1.4"/><path fill="var(--face-top,#aeefcc)" d="M2.4 5.6q.3-.6 1-1l5.2-3q1.4-.8 2.8 0l5.2 3q.7.4 1 1L10 10Z"/><path class="facet" fill="var(--reflex,#e1fff1)" d="M10 1.2 13.7 7.8 10 10 6.3 7.8Z"/><path class="glow" fill="var(--glimmer,#b3ffdb)" d="m10 10 3.7-2.2L10 18.8Z"/></svg>';
function status(active: number, extra = "") {
  const idle = minutes(active);
  const label = idle ? `Idle for ${idle} min` : "Active";
  return `<span class="activity ${extra}${idle ? " rest" : ""}" role="img" aria-label="${label}" title="${label}">${signal}${idle ? `<span>${idle} min</span>` : ""}</span>`;
}

export function list(agents: Agent[], canConnect = true) {
  const rows = agents
    .map(
      (agent, index) =>
        `<button type="button" class="lined" data-agent="${index}" data-harness="${escapeName(agent.client)}">${agentBadge(agent.client)}<b>${escapeName(agent.name)}</b>${chevronRight}</button>`,
    )
    .join("");
  return `<section class="sheet flow roster" aria-labelledby="heading">${heading("Settings")}
  <div class="flowbody">${tabs("agents")}
  <div class="bunch">${rows}<button type="button" class="lined add-row connect" ${canConnect ? "" : "disabled"}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>Connect an agent</button></div></div></section>`;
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
        `<div class="grantrow lined">${identity(p)}<button type="button" class="plain danger" data-withdraw="${i}">Revoke</button></div>`,
    )
    .join("");
  const sessions = agent.sessions
    .map(
      (s) =>
        `<div class="lined"><b>${escapeName(s.label || agent.name)}</b>${status(s.active)}</div>`,
    )
    .join("");
  return `<section class="sheet flow access" aria-labelledby="heading">${heading("Agent access", "Agents")}
 <div class="flowbody"><div class="identity">${agentBadge(agent.client)}<b>${escapeName(agent.name)}${version ? ` <span class="client-version">${escapeName(version)}</span>` : ""}
 <small>${recent === null ? "" : recent ? `${recent} min ago` : "Just now"}</small></b><button type="button" class="plain danger revoke">Revoke access…</button></div>
 <b>Allowed connections</b>${rows ? `<div class="bunch">${rows}</div>` : ""}<b>Sessions</b>${sessions ? `<div class="bunch">${sessions}</div>` : "<p>No active sessions</p>"}</div></section>`;
}

export function accesses(
  main: HTMLElement,
  profiles: Profile[],
  connect: () => void,
  close: () => void,
  service: () => void,
  models: () => void,
  permissions: () => void,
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
      find(".connect").onclick = () => exit(connect);
      main.querySelectorAll<HTMLButtonElement>("[data-agent]").forEach((button, i) => {
        button.onclick = () => {
          selected = roster.agents[i].id;
          paint(selected ? ".back" : ".close");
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
  let reading = false;
  async function refresh() {
    if (busy || reading || !live) return;
    reading = true;
    try {
      const next = await invoke("accesses");
      if (!live || busy) return;
      roster = next;
      paint(previous ? undefined : ".close");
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
      `<span class="agent-chip" data-harness="${escapeName(a.client)}">${agentBadge(a.client)}<span class="ac-name">${escapeName(a.name)}</span>${status(latest, "ac-meta")}</span>`,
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
    const html = active.join("");
    if (group.dataset.html !== html) {
      group.dataset.html = html;
      group.innerHTML = html;
    }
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
      .querySelector(".bar")!
      .insertAdjacentHTML(
        "afterend",
        `<div class="context">${alertTriangleIcon}Connection lost.<span role="timer"></span><button type="button" class="plain">Edit connection</button></div>`,
      );
    main.querySelector<HTMLButtonElement>(".context button")!.onclick = edit;
  }
  main.querySelector('[role="timer"]')!.textContent =
    lost.seconds === null ? "" : lost.seconds ? `Retrying in ${lost.seconds} s` : "Retrying…";
}
