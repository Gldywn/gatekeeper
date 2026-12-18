import { escapeName } from "../../plugin/src/html";
import {
  agentBadge,
  chevronDown,
  chevronRight,
  dbCylinderIcon,
  keyIcon,
} from "../../plugin/src/icons";
import {
  type Change,
  type Property,
  type Proposal,
  permissions,
  properties,
  type Rules,
  type Target,
} from "../../server/app-only/marks";
import { heading } from "./appearance";
import { glyph, rowIcons, tableGrid, tabs } from "./models";
import type { Profile } from "./profile";
import { tray } from "./queue";
import { revealTogether } from "./readiness";

type Table = { schema: string; table: string; columns: string[] };
type Catalog = Rules & { tables: Table[] };
type Action = () => void;
const labels = {
  always_ask: "Always ask",
  personal_data: "Personal data",
  client_data: "Client data",
};
const meanings = ["Standard checks", ...properties.map((p) => labels[p])];
const descriptions = [
  "Auto mode can run eligible reads.",
  "Agents need your approval every time.",
  "Identifies a person.",
  "Contains information about a client.",
];
const meaning = (i: number) => `<span class="meaning m${i}">${meanings[i]}</span>`;
const legend = `<dl class="key-guide">${descriptions.map((d, i) => `<dt>${meaning(i)}</dt><dd>${d}</dd>`).join("")}</dl>`;
const stack = (name: string, description: string) =>
  `<span class="stack"><b>${name}</b><small>${description}</small></span>`;
const mark = (icon: string) => `<span class="toolmark">${icon}</span>`;
const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const code = (name: string) => `<code>${escapeName(name)}</code>`;
const identifier = (name: string) =>
  escapeName(/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`);
const qualified = ({ schema, table }: Target) =>
  `<code>${identifier(schema)}.<strong>${identifier(table)}</strong></code>`;
const profileTitle = (p: Profile) => `<span>${escapeName(p.name)}</span>${code(p.database)}`;
const search = (text: string) =>
  `<label class="filter">${glyph("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6")}<input type="search" aria-label="${text}" placeholder="${text}"></label>`;
const actions = (cancel: string, save: string) =>
  `<div role="alert" hidden class="warning failure">Changes couldn’t be saved. Try again.</div><div class="commit"><button class="plain">${cancel}</button><button class="btn approve write">${save}</button></div>`;
const destination = ({ profileId, destinationRevision }: Profile) => ({
  profileId,
  destinationRevision,
});
const invoke = <T>(input: object) =>
  window.__TAURI__.core.invoke("shell", { action: "permissions", input }) as Promise<T>;
// Leaving a screen does not cancel the native probe. Share identical reads
// until they settle and skip queued requests for screens that have closed.
function catalogReader<T>(kind: "get" | "count") {
  const loading = new Map<string, Promise<T | null | undefined>>();
  return async (profile: Profile, view: HTMLElement, targets?: Change[]) => {
    const input = { kind, ...destination(profile), targets };
    const key = JSON.stringify([profile.editId, input]);
    while (view.isConnected) {
      const active = loading.get(key);
      if (active) return active;
      if (loading.size < 2) {
        const request = invoke<T | null>(input)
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

export type PermissionFinding = { unresolved: boolean; hits: (Target & { property: Property })[] };
export function permissionFinding(check?: PermissionFinding) {
  if (!check) return "";
  const lines = check.hits.map(({ schema, table, column, property }) => {
    const name = `<code>${[schema, table, ...(column ? [column] : [])].map(identifier).join(".")}</code>`;
    return property === "always_ask"
      ? `Reading ${name} always requires your approval.`
      : `${labels[property]} ${name}`;
  });
  if (check.unresolved) lines.push("Review required.");
  return lines.length
    ? `<div class="cs-auto fn"><span class="source">${keyIcon}Permissions</span><span class="finding">${lines.join("<br>")}</span></div>`
    : "";
}

const badge = (p: Proposal) => `<span class="toolmark agent">${agentBadge(p.harness)}</span>`;
function groups(p: Proposal) {
  const tables = new Map<string, Change[]>();
  for (const change of p.changes) {
    const key = JSON.stringify([change.schema, change.table]);
    const rows = tables.get(key) ?? [];
    rows.push(change);
    tables.set(key, rows);
  }
  return [...tables.values()];
}
export function batch(p: Proposal) {
  const tables = groups(p);
  const n = p.changes.length;
  const rows = tables
    .map(
      (changes) =>
        `<div class="delta">${qualified(changes[0])}${changes
          .sort((a, b) => Number(a.value) - Number(b.value))
          .map(
            (c) =>
              `<div class="diff">${c.column ? `<code>${identifier(c.column)}</code>` : '<span class="whole">Whole table</span>'}<span>${labels[c.property]}</span><span class="shift">${c.value ? "No" : "Yes"}${glyph("M4 12h16m-6-6 6 6-6 6")}<b>${c.value ? "Yes" : "No"}</b></span></div>`,
          )
          .join("")}</div>`,
    )
    .join("");
  return `<div class="bunch review"><div class="resource">${badge(p)}${stack(`Your agent ${escapeName(p.agent)}`, `${count(n, "change")} across ${count(tables.length, "table")}`)}</div><p>“${escapeName(p.reason)}”</p>${rows}<p class="missing" hidden>Unavailable</p>${actions("Reject proposal", n === 1 ? "Accept change" : `Accept all ${n} changes`)}</div>`;
}

export function permissionSettings(
  main: HTMLElement,
  profiles: Profile[],
  service: Action,
  agents: Action,
  models: Action,
  close: Action,
  direct?: Profile,
  returnToSettings?: Action,
) {
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    main.querySelector<T>(selector)!;
  function sheet(style: string, title: string, content: string, back?: Action) {
    main.innerHTML = `<section class="sheet flow catalog ${style}" aria-labelledby="heading">${title}<div class="flowbody">${content}</div></section>`;
    find(".close").onclick = close;
    if (back) find(".back").onclick = back;
    find(back ? ".back" : ".close").focus();
  }
  function commit(cancel: Action, save: () => Promise<Action>) {
    find(".commit .plain").onclick = cancel;
    const button = find(".commit .btn");
    button.onclick = async () => {
      try {
        await revealTogether(main, save);
      } catch {
        find("[role=alert]").hidden = false;
        button.focus();
      }
    };
  }
  const lookup = (p: Proposal) =>
    profiles.find(
      (row) => row.profileId === p.profileId && row.destinationRevision === p.destinationRevision,
    );
  function detail(p: Proposal, profile: Profile) {
    sheet(
      "proposal-detail",
      heading(
        `Pending changes<small>${profileTitle(profile)}</small>`,
        "Pending changes",
        mark(tray),
      ),
      batch(p),
      pending,
    );
    const accept = find(".commit .btn");
    const missing = find(".missing");
    accept.disabled = true;
    missing.hidden = true;
    // Rejecting a proposal never needs a database connection.
    void load(profile, accept, p.changes).then((catalog) => {
      if (!accept.isConnected) return;
      const valid =
        catalog?.revision === p.revision &&
        p.changes.every((c) =>
          catalog.tables.some(
            (t) =>
              t.schema === c.schema &&
              t.table === c.table &&
              (!c.column || t.columns.includes(c.column)),
          ),
        );
      missing.hidden = valid;
      accept.disabled = !valid;
    });
    const decide = async (approve: boolean) => {
      await invoke({
        kind: approve ? "accept" : "reject",
        ...destination(profile),
        id: p.id,
        ...(approve ? { revision: p.revision } : {}),
      });
      return pending;
    };
    commit(
      () => {
        void revealTogether(main, () => decide(false)).catch(() => {
          find("[role=alert]").hidden = false;
        });
      },
      () => decide(true),
    );
  }
  function pending() {
    void revealTogether(main, async () => {
      const rows = await list();
      return () => {
        const items = rows
          ?.map((p, i) => {
            const profile = lookup(p);
            if (!profile) return "";
            return `<button class="lined suggestion" data-index="${i}">${badge(p)}<span class="proposal"><span class="proposer"><b>${escapeName(profile.name)}</b></span><span class="target">${count(groups(p).length, "table")}</span><span class="why">Your agent ${escapeName(p.agent)} recommends ${p.changes.length === 1 ? "this change" : "these changes"}.</span><span class="review-link">Review ${count(p.changes.length, "change")}${chevronRight}</span></span></button>`;
          })
          .join("");
        sheet(
          "suggestions",
          heading("Pending changes<small>All databases</small>", "Permissions", mark(tray)),
          items
            ? `<div class="bunch">${items}</div>`
            : `<p>${rows ? "No pending changes" : "Unavailable"}</p>`,
          overview,
        );
        main.querySelectorAll<HTMLButtonElement>(".suggestion").forEach((button) => {
          const p = rows![Number(button.dataset.index)];
          button.onclick = () => detail(p, lookup(p)!);
        });
      };
    });
  }
  const totals = new Map<Profile, number | null>();
  function overview() {
    const link = (icon: string, name: string, desc: string) =>
      `<button class="lined">${mark(icon)}${stack(name, desc)}<span class="count"></span>${chevronRight}</button>`;
    sheet(
      "permissions",
      heading("Settings"),
      `${tabs("permissions")}<p class="explain">Choose when your agents need your approval and which data Gatekeeper should flag as sensitive.</p><div class="bunch mailbox">${link(tray, "Pending changes", "Review recommendations across databases")}</div><section><h2>${tableGrid}Tables and columns</h2><div class="bunch">${profiles.map((p) => link(dbCylinderIcon, escapeName(p.name), code(p.database))).join("")}</div></section>`,
    );
    find(".service").onclick = service;
    find(".agents").onclick = agents;
    find(".models").onclick = models;
    const mailbox = find(".mailbox button");
    mailbox.onclick = pending;
    mailbox.focus();
    async function refresh() {
      const items = await list();
      if (!mailbox.isConnected) return;
      mailbox.querySelector(".count")!.textContent = items ? String(items.length) : "Unavailable";
      setTimeout(() => {
        if (mailbox.isConnected) void refresh();
      }, 2000);
    }
    void refresh();
    const buttons = main.querySelectorAll<HTMLButtonElement>(".flowbody section button");
    buttons.forEach((button, i) => {
      button.onclick = () => open(profiles[i], overview);
    });
    // Bound simultaneous logins, including when many profiles use the same server.
    let index = 0;
    async function counts() {
      while (mailbox.isConnected && index < buttons.length) {
        const i = index++;
        const profile = profiles[i];
        const n = totals.has(profile) ? totals.get(profile) : await countTables(profile, mailbox);
        // A rejected login is null. A transient failure can retry on return.
        if (n !== undefined && !totals.has(profile)) totals.set(profile, n);
        buttons[i].querySelector(".count")!.textContent =
          typeof n === "number" ? count(n, "table") : "Unavailable";
      }
    }
    void counts();
    void counts();
  }
  function open(profile: Profile, back: Action) {
    const title = (catalog?: Catalog | null) =>
      heading(
        `${escapeName(profile.name)}<small>${code(profile.database)}${catalog ? `<span class="n-tables">${count(catalog.tables.length, "table")}</span>` : ""}</small>`,
        direct ? "Settings" : "Permissions",
        mark(dbCylinderIcon),
      );
    sheet("tables", title(), "", back);
    const body = find<HTMLElement>(".flowbody");
    void revealTogether(body, async () => {
      const catalog = await load(profile, body);
      return () => {
        if (catalog) totals.set(profile, catalog.tables.length);
        const top = title(catalog);
        if (!catalog) return sheet("tables", top, "<p>Unavailable</p>", back);
        let read = permissions(catalog.marks);
        const schemas = [...new Set(catalog.tables.map((t) => t.schema))];
        function tables() {
          const filter =
            schemas.length > 1
              ? `<select class="plain" aria-label="All schemas"><option value="">All schemas</option>${schemas.map((s, i) => `<option value="${i}">${escapeName(s)}</option>`).join("")}</select>`
              : "";
          sheet(
            "tables",
            top,
            `<div class="tools">${search("Search tables or columns")}${filter}</div><section><h2></h2><div class="bunch"></div></section>${legend}`,
            back,
          );
          const input = find<HTMLInputElement>("input");
          const select = find<HTMLSelectElement>("select");
          const viewport = find<HTMLElement>(".flowbody");
          const group = find<HTMLElement>(".bunch");
          function update() {
            const query = input.value;
            const schema = select?.value ? schemas[Number(select.value)] : "";
            const needle = query.toLowerCase();
            const rows = catalog!.tables.filter(
              (t) =>
                (!schema || schema === t.schema) &&
                (!needle ||
                  `${t.schema}.${t.table}`.toLowerCase().includes(needle) ||
                  t.columns.some((s) => s.toLowerCase().includes(needle))),
            );
            find("h2").textContent =
              query || schema || !rows.length
                ? count(rows.length, query || schema ? "matching table" : "table")
                : "Table settings";
            group.hidden = !rows.length;
            group.replaceChildren();
            function append() {
              const start = group.childElementCount;
              if (start >= rows.length) return;
              group.insertAdjacentHTML(
                "beforeend",
                rows
                  .slice(start, start + 100)
                  .map(
                    (t, i) =>
                      `<button class="lined database-table" data-index="${start + i}">${tableGrid}${stack(qualified(t), summary(t))}${chevronRight}</button>`,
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
            append();
            viewport.onscroll = () => {
              if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 360)
                append();
            };
            group.onclick = (event) => {
              const button = (event.target as Element).closest<HTMLButtonElement>(
                ".database-table",
              );
              if (!button) return;
              const table = rows[Number(button.dataset.index)];
              const page = main.firstElementChild!;
              const scroll = viewport.scrollTop;
              columns(table, () => {
                button.querySelector("small")!.innerHTML = summary(table);
                main.replaceChildren(page);
                viewport.scrollTop = scroll;
                button.focus({ preventScroll: true });
              });
            };
          }
          input.oninput = update;
          if (select) select.onchange = update;
          update();
        }
        function summary(t: Target) {
          return `<span class="meanings">${meaning(read(t, "always_ask") ? 1 : 0)}${read(t, "personal_data") ? meaning(2) : ""}${read(t, "client_data") ? meaning(3) : ""}</span>`;
        }
        function columns(table: Table, back: Action) {
          sheet(
            "columns",
            heading(
              `${qualified(table)}<small>${profileTitle(profile)}</small>`,
              escapeName(profile.name),
              mark(tableGrid),
            ),
            `<div class="bunch"></div><div class="column-grid">${search("Search columns")}<div class="bunch"></div></div>`,
            back,
          );
          const input = find<HTMLInputElement>("input");
          const base: Target = { table: table.table, schema: table.schema };
          let active: Target | undefined;
          const row = (target: Target) => {
            const open = active?.column === target.column && !!active;
            const column = target.column;
            const diff = properties.filter((p) => read(target, p) !== read(base, p));
            const inherited = !diff.length
              ? "Same as table"
              : diff.every((p) => read(target, p))
                ? diff.map((p) => meaning(properties.indexOf(p) + 1)).join(" ")
                : summary(target);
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
          function render(focus?: Target) {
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
            const target = active;
            if (!target) return;
            const collapse = () => {
              active = undefined;
              render(target);
            };
            commit(collapse, async () => {
              const changes = Array.from(
                main.querySelectorAll<HTMLInputElement>(".draft input"),
                (input, i) => ({ ...target, property: properties[i], value: input.checked }),
              ).filter((c) => read(c, c.property) !== c.value);
              if (changes.length) {
                const rules = await invoke<Rules>({
                  kind: "save",
                  ...destination(profile),
                  revision: catalog!.revision,
                  changes,
                });
                catalog!.revision = rules.revision;
                read = permissions(rules.marks);
              }
              return collapse;
            });
          }
          input.oninput = () => {
            const draft = Array.from(
              main.querySelectorAll<HTMLInputElement>(".draft input"),
              (c) => c.checked,
            );
            render();
            main.querySelectorAll<HTMLInputElement>(".draft input").forEach((c, i) => {
              c.checked = draft[i];
            });
          };
          render();
        }
        tables();
      };
    });
  }
  if (direct && returnToSettings) open(direct, returnToSettings);
  else overview();
}

function editor(target: Target, read: ReturnType<typeof permissions>) {
  const descriptions = target.column
    ? [
        "Pause your agents for approval before they read this column.",
        "Mark this column as personal data.",
        "Mark this column as client data.",
      ]
    : [
        "Pause your agents for approval on every read. You can exclude individual columns.",
        "Mark all columns as personal data. You can exclude individual columns.",
        "Mark all columns as client data. You can exclude individual columns.",
      ];
  return `<div class="draft">${properties
    .map((p, i) => {
      const origin =
        target.column && read({ ...target, column: undefined }, p)
          ? '<span class="inherit">On for table</span>'
          : "";
      return `<label class="rule-row">${rowIcons[[3, 0, 1][i]]}${stack((i ? labels[p] : "Always ask for approval") + origin, descriptions[i])}<input type="checkbox" ${read(target, p) ? "checked" : ""}></label>`;
    })
    .join("")}${actions("Cancel", "Save")}</div>`;
}
