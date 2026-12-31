import {
  type Change,
  type Column,
  key,
  permissions,
  type Rules,
  type Target,
} from "../../service/src/marks";
import { escapeName } from "../../ui/src/html";
import { keyIcon } from "../../ui/src/icons";
import { dataMarks } from "../../ui/src/render/findings";
import { sqlBody } from "../../ui/src/render/queue";
import type { Card } from "../../ui/src/types";
import { failure, lateSpinner } from "./appearance";
import {
  destination,
  flyout,
  invoke,
  labels,
  type PermissionFinding,
  qualified,
  quote,
  type ReviewColumn,
  symbol,
} from "./permissions";
import type { Profile } from "./profile";

const adjust =
  '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M2 5.5h2.5m5 0H18M2 14.5h8.5m5 0H18"/><circle cx="7" cy="5.5" r="2.5"/><circle cx="13" cy="14.5" r="2.5"/></svg>';
type Edit = Change & Column;
const data = ["personal_data", "client_data"] as const;
type Receipt = Edit & { prior: boolean; tableDefault: boolean };
type State = { changes: Receipt[]; revision: string | null; busy: boolean; refresh?: () => void };
const edits = new Map<string, State>();
const NO_COLUMN = "No column to adjust.";
const address = ({ schema, table, column }: Column) =>
  escapeName([schema, table, column].map(quote).join("."));

export function forgetClosed(references: Set<string>) {
  for (const reference of edits.keys()) if (!references.has(reference)) edits.delete(reference);
}

export const corrected = (reference: string) => {
  const state = edits.get(reference);
  return !!state && (state.busy || state.changes.length > 0);
};

export function undoValue(stack: Receipt[], edit: Receipt) {
  const same = stack.filter((c) => key(c, c.property) === key(edit, edit.property));
  const remaining = same.filter((c) => c !== edit);
  return remaining.at(-1)?.value ?? same[0].prior;
}

// An unrelated edit advances the connection revision too. Only retain Undo
// while both the last edit and its inheritance baseline still match.
export function currentReceipts(receipts: Receipt[], rules: Rules) {
  const read = permissions(rules.marks);
  const latest = new Map(receipts.map((c) => [key(c, c.property), c]));
  return receipts.filter((c) => {
    const target = key(c, c.property);
    return (
      read(c, c.property) === latest.get(target)!.value &&
      read({ schema: c.schema, table: c.table }, c.property) === c.tableDefault
    );
  });
}

type DataMark = (typeof data)[number];
export type Adjustment = { name: string; marks: DataMark[]; column?: ReviewColumn };

// One line per name the card flags, with the column a change would apply to. A result can borrow
// a column's name, so a name alone never picks one. A Permissions setting and an earlier change
// bring in their own column, whatever the names say.
export function adjustments(
  { columns = [], hits }: PermissionFinding,
  schema: Card["schema"],
  { marks = [], changes = [] }: { marks?: Change[]; changes?: Change[] } = {},
) {
  const found: Adjustment[] = [];
  const add = (mark: DataMark, names: string[] = []) => {
    // Without the columns of the tables or of the read, a name could still have one. The driver
    // sends an empty list when it cannot bind them.
    const all = schema?.sources;
    if (!all || (all.length && !columns.length)) return;
    for (const name of names) {
      const sources = all.filter((s) => s.name === name);
      const own = columns.filter(
        (c) =>
          !c.indirect &&
          sources.some(
            (s) =>
              s.column === c.column && s.table === c.table && (s.schema ?? c.schema) === c.schema,
          ),
      );
      for (const column of own.length ? own : [undefined])
        found.push({ name, marks: [mark], column });
    }
  };
  add("personal_data", schema?.pii);
  add("client_data", schema?.client);
  // A table setting stands for its columns, except those set apart.
  const apart = new Set(marks.filter((m) => m.column && !m.value).map((m) => key(m, m.property)));
  for (const column of columns) {
    const at = (t: Target) => t.schema === column.schema && t.table === column.table;
    const set = data.filter((property) =>
      hits.some(
        (h) =>
          h.property === property &&
          at(h) &&
          (h.column ? h.column === column.column : !apart.has(key(column, property))),
      ),
    );
    const named = found.filter((a) => a.column === column);
    for (const a of named) a.marks = [...new Set([...a.marks, ...set])];
    if (named.length) continue;
    const reasons = data.filter(
      (p) =>
        set.includes(p) ||
        changes.some((c) => c.property === p && at(c) && c.column === column.column),
    );
    if (reasons.length) found.push({ name: column.column, marks: reasons, column });
  }
  return found;
}

export function corrections(
  legend: HTMLElement,
  card: Card,
  profile: Profile,
  check: PermissionFinding,
  reference: string,
) {
  const state: State = edits.get(reference) ?? { changes: [], busy: false, revision: null };
  edits.set(reference, state);
  const { columns = [], refreshing = false } = check;
  const editable = adjustments(check, card.schema, state).some((a) => a.column);
  const counts = new Map<string, number>();
  for (const c of columns) {
    const name = c.column.toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const nameOf = (c: Column) =>
    counts.get(c.column.toLowerCase()) === 1
      ? `<code>${escapeName(c.column)}</code>`
      : qualified(c);
  legend.insertAdjacentHTML(
    "beforeend",
    `<span class="feedback inline"><button class="correct" aria-label="Adjust column marks">${adjust}Adjust</button></span><span class="receipts" aria-live="polite"></span>${failure}`,
  );
  const button = legend.querySelector<HTMLButtonElement>(".correct")!;
  button.disabled = refreshing;
  // Each change is checked in the database before it is saved.
  function working() {
    button.disabled = state.busy || refreshing;
    button.innerHTML = `${state.busy ? lateSpinner : adjust}Adjust`;
  }
  const receipts = legend.querySelector<HTMLElement>(".receipts")!;
  const error = legend.querySelector<HTMLElement>(".failure")!;
  const menu = flyout(
    button,
    "Column permissions",
    `<div class="memory-head"><div class="memory-title">${keyIcon}Column permissions</div>${editable ? "<p>Changes take effect immediately.</p>" : ""}</div><div class="choices"></div>`,
    populate,
  );
  const choices = menu.querySelector<HTMLElement>(".choices")!;
  // SQL colouring uses names only. Never transfer an edit to a namesake in a join.
  function highlight() {
    const marks = {
      ...card.schema,
      tables: card.schema?.tables ?? [],
      complete: card.schema?.complete ?? false,
      pii: new Set(card.schema?.pii),
      client: new Set(card.schema?.client),
    };
    for (const c of state.changes) {
      if (counts.get(c.column.toLowerCase()) !== 1) continue;
      const group = c.property === "personal_data" ? marks.pii : marks.client;
      if (c.value) group.add(c.column);
      else
        for (const name of group)
          if (name.toLowerCase() === c.column.toLowerCase()) group.delete(name);
    }
    const code = legend.closest(".card")!.querySelector<HTMLElement>(".sql-body")!;
    code.innerHTML = sqlBody(card.sql, false, "postgresql", {
      ...marks,
      pii: [...marks.pii],
      client: [...marks.client],
    });
  }
  function render() {
    working();
    receipts.innerHTML = state.changes
      .map((c) => {
        const name = nameOf(c);
        return `<span class="receipt"><span>${symbol(c)}${name}<span>${labels[c.property]} turned ${c.value ? "on" : "off"}</span></span><button aria-label="Undo change to ${labels[c.property]} for ${escapeName(c.column)}" ${state.busy ? "disabled" : ""}>Undo</button></span>`;
      })
      .join("");
    receipts.querySelectorAll("button").forEach((undo, i) => {
      undo.onclick = () => void save(state.changes[i], true);
    });
    highlight();
  }
  async function save(change: Receipt, undo = false) {
    if (state.busy) return;
    if (menu.open) menu.close();
    error.hidden = true;
    state.busy = true;
    working();
    try {
      if (undo) {
        reconcile(await invoke<Rules>({ kind: "rules", ...destination(profile) }));
        if (!state.changes.includes(change)) return;
      }
      const value = undo ? undoValue(state.changes, change) : change.value;
      const last = [...state.changes]
        .reverse()
        .find((c) => key(c, c.property) === key(change, change.property));
      if (!undo || last?.value !== value) {
        const result = await invoke<Rules>({
          kind: "correct",
          reference,
          ...destination(profile),
          revision: state.revision,
          changes: [
            {
              schema: change.schema,
              table: change.table,
              column: change.column,
              property: change.property,
              value,
            },
          ],
        });
        state.revision = result.revision;
      }
      if (undo) state.changes = state.changes.filter((c) => c !== change);
      else state.changes.push(change);
    } catch {
      error.hidden = false;
    } finally {
      state.busy = false;
      state.refresh?.();
      if (button.isConnected)
        (undo
          ? button
          : (receipts.querySelector<HTMLButtonElement>(".receipt:last-child button") ?? button)
        ).focus({ preventScroll: true });
    }
  }
  state.refresh = render;
  if (state.changes.length || state.busy) render();
  function reconcile(rules: Rules) {
    if (state.revision !== rules.revision) {
      state.changes = currentReceipts(state.changes, rules);
      state.revision = rules.revision;
    }
  }
  function populate() {
    choices.replaceChildren();
    void invoke<Rules>({ kind: "rules", ...destination(profile) })
      .then((rules) => {
        if (!menu.open || !menu.isConnected) return;
        const before = state.changes.length;
        reconcile(rules);
        if (before !== state.changes.length) render();
        const read = permissions(rules.marks);
        const options: Receipt[] = [];
        const list = adjustments(check, card.schema, { ...state, marks: rules.marks });
        choices.innerHTML = list
          .map(({ name, marks, column }) => {
            const title = `${escapeName(name)}, ${marks.map((m) => labels[m]).join(", ")}`;
            const icons = marks
              .map((m) => `<span class="${dataMarks[m].tone}">${dataMarks[m].icon}</span>`)
              .join("");
            const line = (applies: string, actions = "") =>
              `<section class="flagged" aria-label="${title}"><div class="flagged-name">${icons}<code>${escapeName(name)}</code></div><div class="applies">${applies}</div>${actions}</section>`;
            if (!column) return line(NO_COLUMN);
            const actions = (column.indirect ?? data).map((property) => {
              const value = !read(column, property);
              const original = state.changes.find(
                (edit) => key(edit, edit.property) === key(column, property),
              );
              const change = {
                ...column,
                property,
                value,
                prior: original?.prior ?? !value,
                tableDefault: read({ schema: column.schema, table: column.table }, property),
              };
              options.push(change);
              const label = (value ? "Contains " : "Not ") + labels[property].toLowerCase();
              return `<button aria-label="${label} (${escapeName(name)}, ${address(column)})">${symbol(change)}${label}</button>`;
            });
            return line(
              `<span>Applies to</span> ${qualified(column)}`,
              `<div class="options">${actions.join("")}</div>`,
            );
          })
          .join("");
        // The settings may have changed since the card was drawn.
        if (!list.length) choices.innerHTML = `<p class="flagged">${NO_COLUMN}</p>`;
        choices.querySelectorAll("button").forEach((choice, i) => {
          choice.onclick = () => void save(options[i]);
        });
        // Names with no column can come first and push the first action out of view.
        choices.querySelector("button")?.focus();
      })
      .catch(() => {
        choices.textContent = "Unavailable";
      });
  }
  return {
    busy: () => state.busy,
    release: () => {
      if (menu.open) menu.close();
      state.refresh = undefined;
    },
  };
}
