import {
  type Answer,
  answerOf,
  answers,
  type Change,
  type Column,
  choose,
  type DataProperty,
  dataProperties,
  type Property,
  type Proposal,
  type Proposed,
  properties,
  type Recommendation,
  type Rules,
  type Target,
} from "../../service/src/marks";
import { escapeName } from "../../ui/src/html";
import { agentBadge, chevronDown, chevronRight, historyIcon, keyIcon } from "../../ui/src/icons";
import { description } from "../../ui/src/render/connection";
import { dataMarks, reviewIcon } from "../../ui/src/render/findings";
import { reviewName } from "../../ui/src/render/queue";
import {
  addBack,
  type Back,
  failure,
  foreword,
  heading,
  lateSpinner,
  setupStep,
} from "./appearance";
import { askButton, askRow, askWindow, type Connect, proposalHint } from "./ask";
import { glyph, tableGrid, tabs } from "./models";
import { connectionAction } from "./modes";
import type { Profile } from "./profile";
import { tray, vignette } from "./queue";
import { connectionContext, identity } from "./rail";
import { revealTogether } from "./readiness";

type Table = { schema: string; table: string; columns: string[] };
type Settings = Rules & { hasMemory: boolean };
type Catalog = Settings & { tables: Table[] };
type Action = () => void;
export const labels = {
  always_ask: "Always ask",
  personal_data: dataMarks.personal_data.label,
  client_data: dataMarks.client_data.label,
};
export const answerNames: Record<Answer, string> = { ask: "Ask the model", yes: "Yes", no: "No" };
// Always ask is a switch, on or off.
const answerName = (property: Property, answer: Answer) =>
  property === "always_ask" && answer === "ask" ? "No" : answerNames[answer];
const meanings = ["Standard checks", ...properties.map((p) => labels[p])];
export const standardChecks = "Auto mode can run eligible reads.";
const descriptions = [
  standardChecks,
  "Agents need your approval every time.",
  "Contains information about a person.",
  "Contains information about a company.",
];
const meaning = (i: number) => `<span class="meaning m${i}">${meanings[i]}</span>`;
const legend = `<dl class="key-guide">${descriptions.map((d, i) => `<dt>${meaning(i)}</dt><dd>${d}</dd>`).join("")}</dl>`;
const stack = (name: string, description: string) =>
  `<span class="stack"><b>${name}</b><small>${description}</small></span>`;
const mark = (icon: string) => `<span class="toolmark">${icon}</span>`;
const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
export function tableHeading(rows: number, filtered: boolean) {
  if (rows) return count(rows, "table");
  return tableGrid + (filtered ? "No matches" : "No tables found");
}
const code = (name: string) => `<code>${escapeName(name)}</code>`;
export const quote = (name: string) =>
  /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
const identifier = (name: string) => escapeName(quote(name)).replaceAll("_", "_<wbr>");
export const qualified = ({ schema, table, column }: Target) =>
  `<code>${identifier(schema)}.${column ? `${identifier(table)}.<strong>${identifier(column)}</strong>` : `<strong>${identifier(table)}</strong>`}</code>`;
export const search = (text: string) =>
  `<label class="filter">${glyph("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6")}<input type="search" aria-label="${text}" placeholder="${text}"></label>`;
const actions = (cancel: string, save: string, more = false, note = "") =>
  `${failure}<div class="commit">${note}<button class="plain">${cancel}</button>${more ? `<button class="plain reject-more" aria-label="More rejection options">${chevronDown}</button>` : ""}<button class="btn approve write">${save}</button></div>`;
export const destination = ({ profileId, destinationRevision }: Profile) => ({
  profileId,
  destinationRevision,
});
export const invoke = <T>(input: object) =>
  window.__TAURI__.core.invoke("shell", { action: "permissions", input }) as Promise<T>;
// Leaving a screen does not cancel the native probe. Share identical reads
// until they settle and skip queued requests for screens that have closed.
export function catalogReader<T>(kind: "get" | "count" | "suggest" | "schema") {
  const loading = new Map<string | AbortSignal, Promise<T | null | undefined>>();
  return async (
    profile: Profile,
    view: HTMLElement,
    options?: { targets: Change[] } | { agent: string; checkOnly: boolean },
    signal?: AbortSignal,
  ) => {
    const access = profile.window;
    if (access?.needs) return;
    const input = { kind, ...destination(profile), window: access, ...options };
    // Direct connections can disconnect and reconnect with the same revision and no route.
    const key = signal ?? JSON.stringify([profile.activation, profile.editId, input]);
    while (
      access === profile.window &&
      view.isConnected &&
      !signal?.aborted &&
      (kind !== "schema" || !view.hidden)
    ) {
      const active = loading.get(key);
      if (active) return active;
      if (loading.size < 2) {
        const request = invoke<T | null>(input)
          .then((result) => (profile.window === access ? result : undefined))
          .catch(() => undefined)
          .finally(() => loading.delete(key));
        loading.set(key, request);
        return request;
      }
      await Promise.race(loading.values());
    }
  };
}
// Slow background counts must not occupy the slots for a selected profile.
const load = catalogReader<Catalog>("get");
export const countTables = catalogReader<number>("count");
const list = () => invoke<Proposal[]>({ kind: "pending" }).catch(() => null);

export type ReviewColumn = Column & { indirect?: DataProperty[] };
export type PermissionFinding = {
  columns?: ReviewColumn[];
  unresolved: boolean;
  refreshing?: boolean;
  hits: (Target & { property: Property })[];
  // Columns a person excluded, wherever the read names them.
  excluded?: (Column & { property: DataProperty })[];
};
const propertyIcons = {
  always_ask: {
    icon: glyph("M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3M12 14v3"),
    label: labels.always_ask,
    tone: "m1",
  },
  ...dataMarks,
};

function uncertainRead(hits: PermissionFinding["hits"], count: number) {
  if (!count) return "Can’t tell which tables or columns this query reads.";
  if (hits.every((h) => h.column))
    return count === 1
      ? "Can’t tell if this query reads this column."
      : "Can’t tell which of these columns this query reads.";
  if (hits.some((h) => h.column))
    return "Can’t tell which of these tables or columns this query reads.";
  return `Can’t tell which columns this query reads from ${count === 1 ? "this table" : "these tables"}.`;
}

export function permissionFinding(check?: PermissionFinding) {
  if (!check) return "";
  const targets = new Map<string, typeof check.hits>();
  for (const hit of check.hits) {
    const key = JSON.stringify([hit.schema, hit.table, hit.column]);
    targets.set(key, [...(targets.get(key) ?? []), hit]);
  }
  const lines = Array.from(targets.values(), (hits) => {
    const icons = hits.map((hit) => reviewIcon(propertyIcons[hit.property]));
    const { schema, table, column } = hits[0];
    const name = (column ? [schema, table, column] : [schema, table]).map(quote).join(".");
    return `<span class="marked-name"><span class="review-icons">${icons.join("")}</span>${reviewName(name)}</span>`;
  });
  if (check.unresolved) lines.unshift(uncertainRead(check.hits, targets.size));
  const icon = check.refreshing ? '<span class="spin" aria-hidden="true"></span>' : keyIcon;
  return lines.length || check.refreshing
    ? `<div class="cs-auto fn" aria-busy="${!!check.refreshing}"><span class="source">${icon}Permissions</span><span class="finding settings-found">${lines.join("")}</span></div>`
    : "";
}

export function symbol({ property, value }: Change) {
  const index = properties.indexOf(property);
  const sign = `<circle cx="18.5" cy="18.5" r="6.2" fill="${value ? "#6de5a4" : "#ff646d"}" stroke="var(--ground,#27282f)" stroke-width="1.75"/><path d="M15.5 18.5h6${value ? "M18.5 15.5v6" : ""}" stroke="#17181c" stroke-width="2.1"/>`;
  return `<span class="change-symbol m${index + 1}" aria-hidden="true">${propertyIcons[property].icon.replace("0 0 24 24", "0 0 26 26").replace("</svg>", `${sign}</svg>`)}</span>`;
}
// A data mark that goes off leaves the column to the model. Only the person can say No.
const outcome = (c: Change) =>
  c.property === "always_ask"
    ? `${c.value ? "Turn on" : "Turn off"} ${labels.always_ask}`
    : `${labels[c.property]}: ${answerName(c.property, answerOf(c))}`;
const direction = (c: Change, verb = true) =>
  `<span class="proposal-mark m${properties.indexOf(c.property) + 1}">${symbol(c)}${verb ? outcome(c) : labels[c.property]}</span>`;
const badge = (p: Proposal) =>
  p.remember
    ? `<span class="toolmark remember">${historyIcon}</span>`
    : `<span class="toolmark agent">${agentBadge(p.harness)}</span>`;

export function flyout(
  anchor: HTMLButtonElement,
  title: string,
  content: string,
  onOpen?: () => void,
) {
  const panel = document.createElement("dialog");
  panel.className = "memory-menu";
  panel.setAttribute("aria-label", title);
  panel.innerHTML = content;
  anchor.after(panel);
  anchor.setAttribute("aria-haspopup", "dialog");
  anchor.setAttribute("aria-expanded", "false");
  function position() {
    const box = anchor.getBoundingClientRect();
    const split = anchor.matches(".reject-more, .approve-more");
    const width = split ? 288 : 440;
    const below = split
      ? (!anchor.matches(".approve-more") || innerWidth > 600) && innerHeight - box.bottom > 110
      : box.top < 245;
    const left = split
      ? anchor.previousElementSibling!.getBoundingClientRect().left
      : box.right - width + 6;
    panel.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, left))}px`;
    panel.style.top = below ? `${box.bottom + 7}px` : "auto";
    panel.style.bottom = below ? "auto" : `${innerHeight - box.top + 7}px`;
    panel.style.maxHeight = `${(below ? innerHeight - box.bottom : box.top) - 18}px`;
  }
  anchor.onclick = () => {
    position();
    anchor.setAttribute("aria-expanded", "true");
    panel.showModal();
    window.addEventListener("resize", position);
    onOpen?.();
  };
  panel.onclick = (event) => {
    if (event.target === panel) panel.close();
  };
  panel.onclose = () => {
    anchor.setAttribute("aria-expanded", "false");
    window.removeEventListener("resize", position);
  };
  return panel;
}
const tableKey = ({ schema, table }: Target) => JSON.stringify([schema, table]);

export function byTable<T extends Change>(changes: T[]) {
  const tables = new Map<string, T[]>();
  for (const change of changes) {
    const key = tableKey(change);
    const rows = tables.get(key) ?? [];
    rows.push(change);
    tables.set(key, rows);
  }
  return tables;
}

export function ruleSummary(changes: Change[]) {
  const columns = new Set(changes.flatMap((c) => (c.column ? [c.column] : [])));
  const whole = changes.some((c) => !c.column);
  const scope =
    !whole && columns.size === 1
      ? code([...columns][0])
      : columns.size
        ? count(columns.size, "column")
        : "";
  const flags = properties
    .map((p, i) =>
      changes.some((c) => c.property === p && c.value && (!whole || !c.column))
        ? meaning(i + 1)
        : "",
    )
    .join("");
  return whole ? flags + scope : scope + flags;
}
const quoteMark =
  '<svg aria-hidden="true" viewBox="0 0 32 24" fill="currentColor"><path id="quote-mark" d="M14 1.5C6 3.5 1 9 1 16.3c0 4 2.8 6.7 6.7 6.7a6.4 6.4 0 0 0 .1-12.8c1.2-2.6 3.8-4.8 7.3-6.1z"/><use href="#quote-mark" x="16"/></svg>';
// The agent's words stay verbatim and escaped. Only a `span` on one line becomes code,
// so nothing the agent writes turns into markup.
export const quoted = (reason: string) =>
  escapeName(reason).replace(/`([^`\n]+)`/g, "<code>$1</code>");
const shift = (c: Proposed) =>
  `<span class="shift">${answerName(c.property, c.from)}${glyph("M4 12h16m-6-6 6 6-6 6")}<b>${answerName(c.property, answerOf(c))}</b></span>`;
export function batch(p: Proposal) {
  if (p.remember) {
    const c = p.changes[0],
      name = code(c.column);
    const reason = c.value
      ? `You rejected 3 reads of ${name}. This column has no marks.`
      : `You approved 3 reads held because ${name} was marked as ${labels[c.property].toLowerCase()}.`;
    return `<div class="bunch review"><div class="resource">${badge(p)}${stack("Remember mode", "1 change")}</div><p>${reason}</p><div class="delta">${qualified(c)}<div class="diff">${direction(c, false)}${shift(c)}</div></div>${actions("Reject proposal", "Accept change", true)}</div>`;
  }
  const tables = [...byTable(p.changes).values()];
  const n = p.changes.length;
  const rows = tables
    .map(
      (changes) =>
        `<div class="delta">${qualified({ ...changes[0], column: undefined })}${changes
          .sort((a, b) => Number(a.value) - Number(b.value))
          .map(
            (c) =>
              `<div class="diff">${c.column ? `<code>${identifier(c.column)}</code>` : '<span class="whole">Whole table</span>'}<span>${labels[c.property]}</span>${shift(c)}</div>`,
          )
          .join("")}</div>`,
    )
    .join("");
  return `<div class="bunch review"><div class="resource">${badge(p)}${stack(escapeName(p.agent), `${count(n, "change")} across ${count(tables.length, "table")}`)}</div><figure class="agent-quote">${quoteMark}<figcaption>Your agent says</figcaption><blockquote><p>${quoted(p.reason)}</p></blockquote></figure>${rows}${actions("Reject proposal", n === 1 ? "Accept change" : `Accept all ${n} changes`)}</div>`;
}

function retryTables(label: HTMLElement, retry: Action) {
  label.role = "alert";
  label.textContent = "Tables and columns did not load.";
  const button = document.createElement("button");
  button.className = "plain retry";
  button.textContent = "Retry";
  button.onclick = retry;
  return button;
}

export function invalidTargets(
  catalog: Catalog,
  revision: Rules["revision"],
  targets: Target[],
  proposal: boolean,
) {
  const stale = proposal ? "This proposal is out of date." : "Unavailable";
  if (revision !== catalog.revision) return stale;
  for (const target of targets) {
    const table = catalog.tables.find(
      (t) => t.schema === target.schema && t.table === target.table,
    );
    if (!table) return stale;
    if (target.column && !table.columns.includes(target.column))
      return "This column is no longer available.";
  }
}

export function savedRules(marks: Change[]) {
  const targets = new Map(
    marks.map((mark) => [JSON.stringify([mark.schema, mark.table, mark.column]), mark]),
  );
  const read = answers(marks);
  return [...targets.values()]
    .map((target) => {
      const summary = properties
        .map((p, i) => {
          const answer = read(target, p);
          return answer === "yes" ? meaning(i + 1) : answer === "no" ? exception(p, answer) : "";
        })
        .join("");
      return `<div class="lined database-table">${tableGrid}${qualified({ ...target, column: undefined })}<small>${target.column ? code(target.column) : ""}${summary || meaning(0)}</small></div>`;
    })
    .join("");
}

export function permissionSettings(
  main: HTMLElement,
  profiles: Profile[],
  service: Action,
  agents: Action,
  models: Action,
  close: Action,
  connect: Connect,
  current?: Profile,
  returnTo?: Back,
  direct = false,
  next?: Action,
) {
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    main.querySelector<T>(selector)!;
  let sync: Action | undefined;
  function sheet(style: string, title: string, content: string, back?: Action) {
    sync = undefined;
    main.innerHTML = `<section class="sheet flow catalog ${style}" aria-labelledby="heading">${title}<div class="flowbody">${content}</div></section>`;
    find(".catalog").addEventListener("accesses", () => sync?.());
    find(".close").onclick = close;
    if (back) find(".back").onclick = back;
    if (next) setupStep(main, 2, next);
    find(back ? ".back" : ".close").focus();
  }
  function protect(
    profile: Profile,
    revision: Rules["revision"],
    changes: () => Change[],
    checked?: Profile["window"],
  ) {
    const button = find(".commit .approve");
    const commit = button.parentElement!;
    const forward = next && find("footer .keep");
    const proposal = !!find(".proposal-detail");
    let last = "";
    function update() {
      if (!button.isConnected) return;
      const targets = changes();
      const access = profile.window;
      // Changing a mark leaves the table or column being checked intact.
      const key = JSON.stringify([!!targets.length, access]);
      if (key === last) return;
      last = key;
      const message = document.createElement("span");
      message.className = "connection-note";
      for (const el of commit.querySelectorAll(".connection-note, .connect, .retry")) el.remove();
      const disable = (disabled: boolean) => {
        button.disabled = disabled;
        if (forward) forward.disabled = disabled;
      };
      button.hidden = false;
      button.disabled = !targets.length;
      if (forward) forward.disabled = false;
      if (!targets.length || (checked && checked === access)) return;
      disable(true);
      commit.prepend(message);
      if (!access || access.needs) {
        button.hidden = true;
        commit.append(
          connectionAction(
            profile,
            message,
            proposal ? "Connect to accept these changes." : "Connect to save changes.",
          ),
        );
        return;
      }
      message.innerHTML = lateSpinner;
      void load(profile, button, { targets }).then((catalog) => {
        if (!message.isConnected || profile.window !== access) return;
        if (!catalog) {
          button.hidden = true;
          commit.append(
            retryTables(message, () => {
              last = "";
              update();
            }),
          );
          return;
        }
        const reason = invalidTargets(catalog, revision, targets, proposal);
        if (reason) {
          message.role = "alert";
          message.textContent = reason;
          return;
        }
        checked = access;
        message.remove();
        disable(false);
      });
    }
    sync = update;
    update();
    return update;
  }
  function commit(cancel: Action, save: () => Promise<Action>) {
    find(".commit .plain").onclick = cancel;
    const button = find(".commit .btn");
    const run = async (after?: Action) => {
      if (button.disabled || !button.isConnected) return;
      try {
        if (await revealTogether(main, save)) after?.();
      } catch {
        if (!button.isConnected || button.disabled) return;
        find("[role=alert]").hidden = false;
        button.focus();
      }
    };
    button.onclick = () => void run();
    return run;
  }
  const lookup = (p: Proposal) =>
    profiles.find(
      (row) => row.profileId === p.profileId && row.destinationRevision === p.destinationRevision,
    );
  let pendingScroll = 0;
  let selectedProposal: string | undefined;
  function detail(p: Proposal, profile: Profile) {
    pendingScroll = find(".flowbody").scrollTop;
    selectedProposal = p.id;
    sheet(
      "proposal-detail",
      heading("Pending changes", {
        context: connectionContext(profile),
        back: "Pending changes",
        mark: mark(tray),
      }),
      batch(p),
      pending,
    );
    const decide = async (approve: boolean, mute?: boolean) => {
      await invoke({
        kind: approve ? "accept" : "reject",
        ...destination(profile),
        id: p.id,
        mute,
        ...(approve ? { revision: p.revision, window: profile.window } : {}),
      });
      return pending;
    };
    const reject = (mute?: boolean) => {
      void revealTogether(main, () => decide(false, mute)).catch(() => {
        find("[role=alert]").hidden = false;
      });
    };
    commit(
      () => reject(),
      () => decide(true),
    );
    protect(profile, p.revision, () => p.changes);
    if (p.remember) {
      const panel = flyout(
        find(".reject-more"),
        "More rejection options",
        "<button>Reject proposal</button><button>Reject and mute this recommendation</button>",
      );
      panel.classList.add("reject-menu");
      panel.querySelectorAll("button").forEach((button, i) => {
        button.onclick = () => {
          panel.close();
          reject(i === 1);
        };
      });
    }
  }
  function pending() {
    void revealTogether(main, async () => {
      const rows = await list();
      return () => {
        const items = rows
          ?.map((p, i) => {
            const profile = lookup(p);
            if (!profile) return "";
            return `<button class="lined suggestion" data-index="${i}"><span class="proposal"><span class="rec-source">${identity(profile)}<span>${p.remember ? "Remember mode" : escapeName(p.agent)}</span>${badge(p)}</span>${p.remember ? `<span class="target">${qualified(p.changes[0])}</span><span class="why">${direction(p.changes[0])}</span>` : `<span class="target">${count(byTable(p.changes).size, "table")}</span>`}<span class="review-link">Review ${count(p.changes.length, "change")}${chevronRight}</span></span></button>`;
          })
          .join("");
        sheet(
          "suggestions",
          heading("Pending changes", {
            context: "All databases",
            back: "Permissions",
            mark: mark(tray),
          }),
          items
            ? `<div class="bunch">${items}</div>`
            : `<p>${rows ? "No pending changes" : "Unavailable"}</p>`,
          overview,
        );
        main.querySelectorAll<HTMLButtonElement>(".suggestion").forEach((button) => {
          const p = rows![Number(button.dataset.index)];
          button.onclick = () => detail(p, lookup(p)!);
          if (p.id === selectedProposal) button.focus({ preventScroll: true });
        });
        find(".flowbody").scrollTop = pendingScroll;
      };
    });
  }
  const totals = new Map<Profile, number | null>();
  let overviewTop = 0;
  let selectedProfile: Profile | undefined;
  function overview() {
    const link = (icon: string, name: string, desc: string) =>
      `<button class="lined">${mark(icon)}${stack(name, desc)}<span class="count"></span>${chevronRight}</button>`;
    sheet(
      "permissions",
      heading("Settings"),
      `${tabs("permissions")}${foreword("Choose which reads <strong>Auto mode</strong> can approve and which data Gatekeeper should <strong>flag as sensitive</strong>.")}<div class="bunch mailbox">${link(tray, "Pending changes", "Review recommendations across databases")}</div><section><h2>${tableGrid}Tables and columns${profiles.length ? askButton : ""}</h2><div class="bunch">${profiles.map((p) => `<button class="lined">${identity(p)}<span class="count">${lateSpinner}</span>${chevronRight}</button>`).join("")}</div></section>`,
    );
    if (returnTo) addBack(main, returnTo);
    find(".service").onclick = service;
    find(".agents").onclick = agents;
    find(".models").onclick = models;
    const ask = (profile: Profile) =>
      askWindow(find(".ask-button"), {
        kind: "permissions",
        profile,
        choices: profiles,
        // Counts and polling stop while setup covers this screen, so it is rebuilt on return.
        connect: (chosen, reopen) =>
          connect(chosen, () => {
            overview();
            reopen(find(".ask-button"));
          }),
      });
    const button = main.querySelector<HTMLButtonElement>(".ask-button");
    if (button)
      button.onclick = () => ask((current && profiles.find((p) => p === current)) || profiles[0]);
    const mailbox = find(".mailbox button");
    mailbox.onclick = () => {
      overviewTop = find(".flowbody").scrollTop;
      selectedProfile = undefined;
      pending();
    };
    async function refresh() {
      const items = await list();
      if (!mailbox.isConnected) return;
      mailbox.querySelector(".count")!.textContent = items ? String(items.length) : "Unavailable";
      setTimeout(() => {
        if (mailbox.isConnected) void refresh();
      }, 2000);
    }
    void refresh();
    const buttons = main.querySelectorAll<HTMLButtonElement>(".flowbody section .bunch button");
    buttons.forEach((button, i) => {
      button.onclick = () => {
        selectedProfile = profiles[i];
        overviewTop = find(".flowbody").scrollTop;
        open(profiles[i], overview);
      };
    });
    find(".flowbody").scrollTop = overviewTop;
    (selectedProfile ? buttons[profiles.indexOf(selectedProfile)] : mailbox).focus({
      preventScroll: true,
    });
    const seen = new Map<Profile, Profile["window"]>();
    sync = () => {
      if (!mailbox.isConnected) return;
      buttons.forEach((button, i) => {
        const profile = profiles[i];
        const access = profile.window;
        if (!access || seen.get(profile) === access) return;
        seen.set(profile, access);
        const label = button.querySelector(".count")!;
        const known = totals.get(profile);
        if (typeof known === "number") label.textContent = count(known, "table");
        else if (access.needs === "connect" || access.needs === "closing")
          label.textContent = "Disconnected";
        else if (access.needs === "edit" || access.needs === "retry" || known === null)
          label.textContent = "Unavailable";
        else {
          label.innerHTML = lateSpinner;
          if (!access.needs)
            void countTables(profile, mailbox).then((n) => {
              if (!mailbox.isConnected || profile.window !== access) return;
              if (n !== undefined) totals.set(profile, n);
              label.textContent = typeof n === "number" ? count(n, "table") : "Unavailable";
            });
        }
      });
    };
    sync();
  }
  function memory(profile: Profile, back: (hasMemory: boolean) => void) {
    void revealTogether(main, async () => {
      const rows = await invoke<Recommendation[]>({
        kind: "memory",
        ...destination(profile),
      }).catch(() => null);
      return () => {
        if (rows?.length === 0) return back(false);
        let remaining = rows?.length ?? 0;
        const group = (title: string, muted: boolean) => {
          const items = rows?.flatMap((r, i) => (r.count < 0 === muted ? [i] : [])) ?? [];
          if (!items.length) return "";
          return `<section><h2>${title}</h2><div class="bunch">${items.map((i) => `<div class="memory-item" data-index="${i}"></div>`).join("")}</div></section>`;
        };
        sheet(
          "memories",
          heading("Remember mode", {
            back: escapeName(description(profile)),
            mark: mark(historyIcon),
            context: connectionContext(profile),
          }),
          rows
            ? group("Possible recommendations", false) + group("Muted recommendations", true)
            : "<p>Unavailable</p>",
          () => back(!rows || remaining > 0),
        );
        main.querySelectorAll<HTMLElement>(".memory-item[data-index]").forEach((el) => {
          const { id, change, count } = rows![Number(el.dataset.index)];
          const muted = count < 0;
          const progress = muted
            ? ""
            : `<span class="sample-size">${count} of 3 ${change.value ? "rejections" : "approvals"}</span>`;
          function render(undo: boolean) {
            el.innerHTML = `${undo ? `<span>${muted ? "Resumed" : "Forgotten"}</span>` : stack(qualified(change), direction(change) + progress)}${failure}<button>${undo ? "Undo" : muted ? "Resume" : "Forget"}</button>`;
            const button = el.querySelector("button")!;
            button.onclick = async () => {
              button.disabled = true;
              try {
                await revealTogether(main, async () => {
                  await invoke({
                    kind: undo ? "undo" : muted ? "resume" : "forget",
                    ...destination(profile),
                    id,
                  });
                  return () => {
                    remaining += undo ? 1 : -1;
                    render(!undo);
                    el.querySelector("button")!.focus();
                  };
                });
              } catch {
                button.disabled = false;
                el.querySelector<HTMLElement>(".failure")!.hidden = false;
              }
            };
          }
          render(false);
        });
      };
    });
  }
  function local(profile: Profile, top: string, rules: Settings, back: Action, retry: Action) {
    const rows = savedRules(rules.marks);
    const memoryLink = rules.hasMemory
      ? `<button class="memory-link">${historyIcon}Remember mode${chevronRight}</button>`
      : "";
    const content =
      rows || memoryLink
        ? `<section class="table-list saved"><div class="catalog-action"><span></span></div><h2><span>Saved rules</span>${memoryLink}</h2><div class="bunch">${rows}</div></section>`
        : `<div class="catalog-action empty pane-empty">${vignette(tableGrid)}<span class="pe-title"></span></div>`;
    sheet("tables", top, (next ? "" : askRow(proposalHint)) + content + legend, back);
    const ask = find(".ask-row");
    if (ask) ask.onclick = () => askWindow(ask, { kind: "permissions", profile, connect });
    const action = find<HTMLElement>(".catalog-action");
    const label = action.querySelector<HTMLElement>(":scope > span:last-child")!;
    const access = profile.window;
    action.append(
      !access || access.needs
        ? connectionAction(profile, label, "Connect to load tables and columns.")
        : retryTables(label, retry),
    );
    const memoryButton = find(".memory-link");
    if (memoryButton) memoryButton.onclick = () => memory(profile, retry);
    sync = () => {
      if (action.isConnected && access !== profile.window) retry();
    };
  }
  function open(profile: Profile, back: Action, label = "Permissions") {
    const top = heading(identity(profile), {
      back: label,
      mark: "",
    });
    sheet("tables", top, "", back);
    const body = find<HTMLElement>(".flowbody");
    const retry = () => open(profile, back, label);
    const access = profile.window;
    sync = () => {
      if (body.isConnected && access !== profile.window) retry();
    };
    void revealTogether(body, async () => {
      const catalog = access && (await load(profile, body));
      const rules =
        catalog ||
        (await invoke<Settings>({ kind: "rules", ...destination(profile) }).catch(() => null));
      return () => {
        if (profile.window !== access) return retry();
        if (!rules) return sheet("tables", top, "<p>Unavailable</p>", back);
        if (!catalog) return local(profile, top, rules, back, retry);
        totals.set(profile, catalog.tables.length);
        let read = answers(catalog.marks);
        let marks = byTable(catalog.marks);
        const ordered = [...catalog.tables].sort(
          (a, b) => a.schema.localeCompare(b.schema) || a.table.localeCompare(b.table),
        );
        const schemas = [...new Set(ordered.map((t) => t.schema))];
        function tables() {
          const filter =
            schemas.length > 1
              ? `<select class="plain" aria-label="All schemas"><option value="">All schemas</option>${schemas.map((s, i) => `<option value="${i}">${escapeName(s)}</option>`).join("")}</select>`
              : "";
          sheet(
            "tables",
            top,
            `${next ? "" : askRow(proposalHint)}<div class="tools">${search("Search tables or columns")}${filter}</div><section class="table-list"><h2><span></span><label><input type="checkbox">With rules</label></h2><div class="bunch"></div></section>${legend}`,
            back,
          );
          const ask = find(".ask-row");
          if (ask) ask.onclick = () => askWindow(ask, { kind: "permissions", profile, connect });
          const input = find<HTMLInputElement>("input");
          const select = find<HTMLSelectElement>("select");
          const group = find<HTMLElement>(".table-list .bunch");
          const toggle = find<HTMLInputElement>(".table-list input");
          const heading = find<HTMLElement>(".table-list h2");
          toggle.parentElement!.hidden = !ordered.length;
          function update(restore = 0) {
            const query = input.value;
            const schema = select?.value ? schemas[Number(select.value)] : "";
            const needle = query.toLowerCase();
            const rows = ordered.filter(
              (t) =>
                (!toggle.checked || marks.has(tableKey(t))) &&
                (!schema || schema === t.schema) &&
                (!needle ||
                  `${t.schema}.${t.table}`.toLowerCase().includes(needle) ||
                  t.columns.some((s) => s.toLowerCase().includes(needle))),
            );
            heading.firstElementChild!.innerHTML = tableHeading(
              rows.length,
              !!query || !!schema || toggle.checked,
            );
            heading.querySelector(".memory-link")?.remove();
            if (!query && !schema && catalog!.hasMemory) {
              heading.insertAdjacentHTML(
                "beforeend",
                `<button class="memory-link">${historyIcon}Remember mode${chevronRight}</button>`,
              );
              const button = find(".memory-link");
              button.onclick = () => {
                const page = main.firstElementChild!;
                const scroll = group.scrollTop;
                memory(profile, (hasMemory) => {
                  catalog!.hasMemory = hasMemory;
                  if (!hasMemory) button.remove();
                  main.replaceChildren(page);
                  group.scrollTop = scroll;
                  (hasMemory ? button : input).focus({ preventScroll: true });
                });
              };
            }
            group.hidden = !rows.length;
            group.replaceChildren();
            function append(limit = 100) {
              const start = group.childElementCount;
              if (start >= rows.length) return;
              group.insertAdjacentHTML(
                "beforeend",
                rows
                  .slice(start, start + limit)
                  .map(
                    (t, i) =>
                      `<button class="lined database-table" data-index="${start + i}">${tableGrid}${qualified(t)}<small>${ruleSummary(marks.get(tableKey(t)) ?? [])}</small>${chevronRight}</button>`,
                  )
                  .join(""),
              );
              const last = group.lastElementChild!;
              last.addEventListener(
                "focus",
                () => {
                  if (last === group.lastElementChild) append();
                },
                { once: true },
              );
            }
            append(Math.max(100, restore + 1));
            group.scrollTop = 0;
            group.onscroll = () => {
              if (group.scrollHeight - group.scrollTop - group.clientHeight < 360) append();
            };
            group.onclick = (event) => {
              const button = (event.target as Element).closest<HTMLButtonElement>(
                ".database-table",
              );
              if (!button) return;
              const index = Number(button.dataset.index);
              const table = rows[index];
              const page = main.firstElementChild!;
              const scroll = group.scrollTop;
              const previous = marks;
              columns(table, () => {
                main.replaceChildren(page);
                if (previous !== marks) update(index);
                group.scrollTop = scroll;
                const current = group.children[index] ?? group.lastElementChild ?? toggle;
                (current as HTMLElement).focus({ preventScroll: true });
              });
            };
          }
          input.oninput = () => update();
          toggle.onchange = () => update();
          if (select) select.onchange = () => update();
          update();
        }
        function summary(t: Target) {
          const on = properties.map((p, i) => (read(t, p) === "yes" ? meaning(i + 1) : ""));
          return `<span class="meanings">${on.join("") || meaning(0)}</span>`;
        }
        function columns(table: Table, back: Action) {
          sheet(
            "columns",
            heading(qualified(table), {
              back: escapeName(description(profile)),
              mark: mark(tableGrid),
              context: connectionContext(profile),
            }),
            `<div class="bunch"></div><div class="column-grid">${search("Search columns")}<div class="bunch"></div></div>`,
            back,
          );
          const input = find<HTMLInputElement>("input");
          const base: Target = { table: table.table, schema: table.schema };
          let active: Target | undefined;
          const row = (target: Target) => {
            const open = active?.column === target.column && !!active;
            const column = target.column;
            const inherited =
              properties
                .filter((p) => read(target, p) !== read(base, p))
                .map((p) => exception(p, read(target, p)))
                .join(", ") || "Same as table";
            const description = column
              ? open
                ? "Only this column"
                : inherited
              : open
                ? table.columns.length === 1
                  ? "1 column"
                  : `All ${count(table.columns.length, "column")}`
                : summary(base);
            return `<button class="lined adjust" aria-expanded="${open}">${stack(column ? code(column) : "Table settings", description)}${chevronDown}</button>${open ? editor(target, read) : ""}`;
          };
          function render(focus?: Target, draft?: boolean[]) {
            const visible = table.columns
              .filter((c) => c.toLowerCase().includes(input.value.toLowerCase()))
              .map((column) => ({ ...base, column }));
            if (active?.column && !visible.some((c) => c.column === active?.column))
              active = undefined;
            find(".bunch").innerHTML = row(base);
            find(".column-grid .bunch").innerHTML =
              visible.map(row).join("") || '<p class="lined">No matching columns</p>';
            const targets = [base, ...visible];
            main.querySelectorAll<HTMLButtonElement>(".adjust").forEach((button, i) => {
              const target = targets[i];
              if (focus && target.column === focus.column) button.focus({ preventScroll: true });
              button.onclick = () => {
                active = button.ariaExpanded === "true" ? undefined : target;
                render(target);
                if (active) find(".draft").scrollIntoView({ block: "nearest" });
              };
            });
            sync = undefined;
            const forward = next && find("footer .keep");
            if (forward) {
              forward.disabled = false;
              forward.textContent = "Continue";
              forward.onclick = next;
              delete forward.dataset.gesture;
            }
            const target = active;
            if (!target) return;
            const form = find<HTMLElement>(".draft");
            const inputs = Array.from(form.querySelectorAll("input"));
            if (draft)
              inputs.forEach((input, i) => {
                input.checked = draft[i];
              });
            const collapse = () => {
              active = undefined;
              render(target);
            };
            const changes = () =>
              inputs
                .filter((input) => input.type === "checkbox" || input.checked)
                .map((input) => {
                  const answer = input.type === "checkbox" && !input.checked ? "ask" : input.value;
                  return choose(target, input.dataset.property as Property, answer as Answer);
                })
                .filter((c) => read(c, c.property) !== answerOf(c));
            const persist = commit(collapse, async () => {
              const draft = changes();
              if (draft.length) {
                const rules = await invoke<Settings>({
                  kind: "save",
                  ...destination(profile),
                  window: profile.window,
                  revision: catalog!.revision,
                  changes: draft,
                });
                catalog!.revision = rules.revision;
                catalog!.hasMemory = rules.hasMemory;
                read = answers(rules.marks);
                marks = byTable(rules.marks);
              }
              return collapse;
            });
            const check = protect(profile, catalog!.revision, changes, access);
            const update = () => {
              const dirty = changes().length > 0;
              form.querySelector<HTMLElement>(".changes")!.hidden = !dirty;
              if (target.column) explain(form, target, read);
              check();
              if (!forward) return;
              forward.dataset.gesture = dirty ? "save" : "continue";
              forward.textContent = dirty ? "Save and continue" : "Continue";
              forward.onclick = dirty ? () => void persist(next) : next;
            };
            form.onchange = update;
            update();
          }
          input.oninput = () => {
            const draft = Array.from(
              main.querySelectorAll<HTMLInputElement>(".draft input"),
              (c) => c.checked,
            );
            render(undefined, draft);
          };
          render();
        }
        tables();
      };
    });
  }
  if (direct && current && returnTo) open(current, returnTo.go, returnTo.label);
  else overview();
}

// How one setting of a column differs from its table.
const exception = (property: Property, answer: Answer) =>
  property === "always_ask"
    ? `${labels.always_ask} ${answer === "yes" ? "on" : "off"}`
    : `${labels[property]} (${answerNames[answer]})`;

const effects: Record<Answer, (property: DataProperty) => string> = {
  ask: () => "Standard checks apply.",
  yes: () => "Your approval is required.",
  no: (property) =>
    `Skip this column for ${labels[property].toLowerCase()} only. Other checks still apply.`,
};

let groups = 0;
// One question about one column. Permissions and Adjust ask it the same way.
export function dataRule(column: string, property: DataProperty, answer: Answer) {
  const name = `data-rule-${++groups}`;
  const { icon, label, tone } = dataMarks[property];
  const options = (["ask", "yes", "no"] as const)
    .map(
      (value) =>
        `<label><input type="radio" name="${name}" value="${value}" data-property="${property}" ${value === answer ? "checked" : ""}>${answerNames[value]}${value === "yes" ? "<small hidden>Same as table</small>" : ""}</label>`,
    )
    .join("");
  return `<div class="data-rule" data-property="${property}"><div class="ask-line"><span class="subject"><span class="${tone}">${icon}</span><b>${label}</b></span><div class="answers" role="radiogroup" aria-label="Does ${escapeName(column)} contain ${label.toLowerCase()}?" aria-describedby="${name}">${options}</div></div><div class="answer-note"><span class="effect" id="${name}" aria-live="polite"></span><span class="origin"></span></div></div>`;
}

export const question = '<div class="question">Does this column contain…</div>';

export function showAnswer(rule: HTMLElement, answer: Answer, tableOn: boolean) {
  const part = (selector: string) => rule.querySelector<HTMLElement>(selector)!;
  rule.querySelector<HTMLInputElement>(`[value="${answer}"]`)!.checked = true;
  part("label small").hidden = !tableOn;
  const effect = effects[answer](rule.dataset.property as DataProperty);
  // Writing the same words again would have them read aloud again.
  if (part(".effect").textContent !== effect) part(".effect").textContent = effect;
  const origin = answer === "ask" ? "Default" : "Column rule";
  part(".origin").textContent = !tableOn ? origin : answer === "yes" ? "" : "Table exception";
}

// Says what the choices on screen mean, saved or not.
function explain(form: HTMLElement, target: Target, read: ReturnType<typeof answers>) {
  const onTable = (p: Property) => read({ ...target, column: undefined }, p) === "yes";
  for (const rule of form.querySelectorAll<HTMLElement>(".data-rule")) {
    const answer = rule.querySelector<HTMLInputElement>("input:checked")!.value as Answer;
    showAnswer(rule, answer, onTable(rule.dataset.property as DataProperty));
  }
  const always = "Agents need your approval every time.";
  const { checked } = form.querySelector<HTMLInputElement>(".rule-row input")!;
  form.querySelector(".rule-row small")!.textContent = !onTable("always_ask")
    ? always
    : checked
      ? `Same as table. ${always}`
      : "Off for this column. Other checks still apply.";
}

function editor(target: Target, read: ReturnType<typeof answers>) {
  const { column } = target;
  const toggle = (p: Property, name: string, description = "") =>
    `<label class="rule-row">${propertyIcons[p].icon}${stack(name, description)}<input type="checkbox" value="yes" data-property="${p}" ${read(target, p) === "yes" ? "checked" : ""}></label>`;
  const always = "Always ask for approval";
  const rows = column
    ? `${toggle("always_ask", always)}${question}${dataProperties.map((p) => dataRule(column, p, read(target, p))).join("")}`
    : [
        toggle(
          "always_ask",
          always,
          "Pause your agents for approval on every read. You can exclude individual columns.",
        ),
        ...dataProperties.map((p) =>
          toggle(
            p,
            labels[p],
            `Mark all columns as ${labels[p].toLowerCase()}. You can exclude individual columns.`,
          ),
        ),
      ].join("");
  return `<div class="draft">${rows}${actions("Cancel", "Save", false, '<span class="changes" hidden>Unsaved changes</span>')}</div>`;
}
