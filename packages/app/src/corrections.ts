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

// The columns behind what the card shows, with why: a name flagged in Columns, a Permissions
// setting or a change made here. Another column can have the same name, so a name never picks one.
export function flagged(
  { columns = [], hits }: PermissionFinding,
  schema: Card["schema"],
  { marks = [], changes = [] }: { marks?: Change[]; changes?: Change[] } = {},
) {
  const names = { personal_data: schema?.pii, client_data: schema?.client };
  // A table setting stands for its columns, except those set apart.
  const apart = new Set(marks.filter((m) => m.column && !m.value).map((m) => key(m, m.property)));
  return columns.flatMap((column) => {
    const at = (t: Target) => t.schema === column.schema && t.table === column.table;
    const returned =
      !column.indirect &&
      schema?.sources?.some(
        (s) => s.column === column.column && at({ ...s, schema: s.schema ?? column.schema }),
      );
    const reasons = data.filter(
      (property) =>
        (returned && names[property]?.includes(column.column)) ||
        changes.some((c) => c.property === property && c.column === column.column && at(c)) ||
        hits.some(
          (h) =>
            h.property === property &&
            at(h) &&
            (h.column ? h.column === column.column : !apart.has(key(column, property))),
        ),
    );
    return reasons.length ? [{ column, reasons }] : [];
  });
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
    `<div class="memory-title">${keyIcon}Column permissions</div><p>Changes take effect immediately.</p><div class="choices"></div>`,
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
        choices.innerHTML = flagged(check, card.schema, { ...state, marks: rules.marks })
          .map(({ column: c, reasons }) => {
            const actions = (c.indirect ?? data)
              .map((property) => {
                const value = !read(c, property);
                const original = state.changes.find(
                  (edit) => key(edit, edit.property) === key(c, property),
                );
                const change = {
                  ...c,
                  property,
                  value,
                  prior: original?.prior ?? !value,
                  tableDefault: read({ schema: c.schema, table: c.table }, property),
                };
                options.push(change);
                const label = (value ? "Contains " : "Not ") + labels[property].toLowerCase();
                const path = [c.schema, c.table, c.column].map(quote).join(".");
                return `<button aria-label="${label} (${escapeName(path)})">${symbol(change)}${label}</button>`;
              })
              .join("");
            const icons = reasons
              .map((r) => `<span class="${dataMarks[r].tone}">${dataMarks[r].icon}</span>`)
              .join("");
            return `<div class="feedback-target"><div class="flagged-name">${icons}<b>${escapeName(c.column)}</b></div>${qualified(c)}<div class="options">${actions}</div></div>`;
          })
          .join("");
        // The settings can have changed since the card was drawn.
        if (!options.length) choices.textContent = "Unavailable";
        choices.querySelectorAll("button").forEach((choice, i) => {
          choice.onclick = () => void save(options[i]);
        });
        choices.querySelector("button")?.focus({ preventScroll: true });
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
