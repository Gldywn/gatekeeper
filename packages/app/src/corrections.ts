import {
  type Answer,
  answers,
  type Change,
  type Column,
  choose,
  type DataProperty,
  dataProperties,
  key,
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
  answerNames,
  dataRule,
  destination,
  flyout,
  invoke,
  labels,
  type PermissionFinding,
  qualified,
  question,
  quote,
  showAnswer,
} from "./permissions";
import type { Profile } from "./profile";

const adjust =
  '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M2 5.5h2.5m5 0H18M2 14.5h8.5m5 0H18"/><circle cx="7" cy="5.5" r="2.5"/><circle cx="13" cy="14.5" r="2.5"/></svg>';
// One question about one column, with the answers that Undo can bring back, oldest first.
export type Edit = {
  column: Column;
  property: DataProperty;
  answer: Answer;
  past: Answer[];
  tableOn: boolean;
};
type State = {
  // The answers still to save, by question. No answer means Undo. Arrow keys cross Yes on the way
  // to No, so only the last one counts while another is being saved.
  wanted: Map<string, { edit: Edit; answer?: Answer }>;
  edits: Map<string, Edit>;
  revision: string | null;
  saving?: { edit: Edit; answer?: Answer };
  refresh?: () => void;
};
const states = new Map<string, State>();
const idOf = ({ column, property }: Pick<Edit, "column" | "property">) => key(column, property);

export function forgetClosed(references: Set<string>) {
  for (const reference of states.keys()) if (!references.has(reference)) states.delete(reference);
}

export const corrected = (reference: string) => {
  const state = states.get(reference);
  return !!state && (!!state.saving || state.edits.size > 0);
};

// An unrelated edit advances the connection revision too. Only retain Undo
// while both the last answer and its table's mark still match.
export function currentEdits(edits: Iterable<Edit>, rules: Rules) {
  const read = answers(rules.marks);
  return [...edits].filter(
    ({ column, property, answer, tableOn }) =>
      read(column, property) === answer &&
      (read({ ...column, column: undefined }, property) === "yes") === tableOn,
  );
}

// The columns behind what the card shows, with why: a name flagged in Columns, a Permissions
// setting or a change made here. Another column can have the same name, so a name never picks one.
export function flagged(
  { columns = [], hits, excluded = [] }: PermissionFinding,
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
    const reasons = dataProperties.filter(
      (property) =>
        (returned &&
          names[property]?.includes(column.column) &&
          !excluded.some((e) => e.property === property && e.column === column.column && at(e))) ||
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
  const state: State = states.get(reference) ?? {
    edits: new Map(),
    wanted: new Map(),
    revision: null,
  };
  states.set(reference, state);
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
  const undoLabel = ({ column, property }: Edit) =>
    `Undo change to ${labels[property]} for ${escapeName(column.column)}`;
  legend.insertAdjacentHTML(
    "beforeend",
    `<span class="feedback inline"><button class="correct" aria-label="Adjust column marks">${adjust}Adjust</button></span><span class="receipts" aria-live="polite"></span>${failure}`,
  );
  const button = legend.querySelector<HTMLButtonElement>(".correct")!;
  button.disabled = refreshing;
  // Each change is checked in the database before it is saved.
  function working() {
    button.disabled = !!state.saving || refreshing;
    button.innerHTML = `${state.saving ? lateSpinner : adjust}Adjust`;
  }
  const receipts = legend.querySelector<HTMLElement>(".receipts")!;
  const menu = flyout(
    button,
    "Column permissions",
    `<div class="memory-title">${keyIcon}Column permissions</div><p>Changes take effect immediately.</p>${failure}<div class="choices"></div>`,
    () => populate(),
  );
  const choices = menu.querySelector<HTMLElement>(".choices")!;
  const rows = new Map<string, { edit: Edit; rule: HTMLElement; undo: HTMLButtonElement }>();
  const errors = [menu, legend].map(
    (place) => Array.from(place.querySelectorAll<HTMLElement>(".failure")).at(-1)!,
  );
  menu.addEventListener("close", render);
  // SQL colouring uses names only. Never transfer an edit to a namesake in a join.
  function highlight() {
    const marks = {
      ...card.schema,
      tables: card.schema?.tables ?? [],
      complete: card.schema?.complete ?? false,
      pii: new Set(card.schema?.pii),
      client: new Set(card.schema?.client),
    };
    for (const { column, property, answer } of state.edits.values()) {
      if (answer === "ask" || counts.get(column.column.toLowerCase()) !== 1) continue;
      const group = property === "personal_data" ? marks.pii : marks.client;
      if (answer === "yes") group.add(column.column);
      else
        for (const name of group)
          if (name.toLowerCase() === column.column.toLowerCase()) group.delete(name);
    }
    const code = legend.closest(".card")!.querySelector<HTMLElement>(".sql-body")!;
    code.innerHTML = sqlBody(card.sql, false, "postgresql", {
      ...marks,
      pii: [...marks.pii],
      client: [...marks.client],
    });
  }
  function render() {
    if (!legend.isConnected) return;
    working();
    for (const [id, { edit, rule, undo }] of rows) {
      const next = state.wanted.get(id) ?? (state.saving?.edit === edit ? state.saving : undefined);
      showAnswer(rule, next?.answer ?? edit.answer, edit.tableOn);
      undo.hidden = !edit.past.length;
    }
    // The open menu already says it, beside each question.
    const edits = menu.open ? [] : [...state.edits.values()];
    receipts.innerHTML = edits
      .map((edit) => {
        const { icon, tone } = dataMarks[edit.property];
        return `<span class="receipt"><span><span class="change-symbol ${tone}" aria-hidden="true">${icon}</span>${nameOf(edit.column)}<span>${labels[edit.property]} set to ${answerNames[edit.answer]}</span></span><button aria-label="${undoLabel(edit)}" ${state.saving ? "disabled" : ""}>Undo</button></span>`;
      })
      .join("");
    receipts.querySelectorAll("button").forEach((undo, i) => {
      undo.onclick = () => void save(edits[i]);
    });
    highlight();
  }
  // Without an answer, brings the previous one back.
  async function save(edit: Edit, answer?: Answer) {
    state.wanted.set(idOf(edit), { edit, answer });
    if (state.saving) return;
    for (const error of errors) error.hidden = true;
    let last = "";
    try {
      for (;;) {
        const [next] = state.wanted;
        if (!next) break;
        const [id, wanted] = next;
        last = id;
        state.wanted.delete(id);
        state.saving = wanted;
        working();
        const { edit, answer } = wanted;
        if (!answer) {
          reconcile(await invoke<Rules>({ kind: "rules", ...destination(profile) }));
          if (!state.edits.has(id)) {
            // Someone changed it elsewhere, so there is nothing left to bring back.
            if (menu.open) populate(id);
            continue;
          }
        }
        const value = answer ?? edit.past.at(-1)!;
        if (value === edit.answer) continue;
        const result = await invoke<Rules>({
          kind: "correct",
          reference,
          ...destination(profile),
          revision: state.revision,
          changes: [choose(edit.column, edit.property, value)],
        });
        state.revision = result.revision;
        edit.past = answer ? [...edit.past, edit.answer] : edit.past.slice(0, -1);
        edit.answer = value;
        if (edit.past.length) state.edits.set(id, edit);
        else state.edits.delete(id);
        state.refresh?.();
      }
    } catch {
      state.wanted.clear();
      errors[menu.open ? 0 : 1].hidden = false;
      // The settings may have moved under the menu. Show what they are now.
      if (menu.open) populate(last);
    } finally {
      state.saving = undefined;
      state.refresh?.();
      if (!menu.open && button.isConnected) button.focus({ preventScroll: true });
    }
  }
  state.refresh = render;
  if (state.edits.size || state.saving) render();
  function reconcile(rules: Rules) {
    if (state.revision !== rules.revision) {
      const kept = currentEdits(state.edits.values(), rules);
      state.edits = new Map(kept.map((edit) => [idOf(edit), edit]));
      state.revision = rules.revision;
    }
  }
  function populate(current = "") {
    choices.replaceChildren();
    rows.clear();
    void invoke<Rules>({ kind: "rules", ...destination(profile) })
      .then((rules) => {
        if (!menu.open || !menu.isConnected) return;
        reconcile(rules);
        const read = answers(rules.marks);
        const changes = [...state.edits.values()].map((e) =>
          choose(e.column, e.property, e.answer),
        );
        const listed = flagged(check, card.schema, { changes, marks: rules.marks });
        choices.innerHTML = listed
          .map(({ column: c, reasons }) => {
            const rules = (c.indirect ?? dataProperties)
              .map((property) => dataRule(c.column, property, read(c, property)))
              .join("");
            const icons = reasons
              .map((r) => `<span class="${dataMarks[r].tone}">${dataMarks[r].icon}</span>`)
              .join("");
            const path = [c.schema, c.table].map(quote).join(".");
            return `<div class="feedback-target"><div class="flagged-name">${icons}<b>${escapeName(c.column)}</b></div><code>${escapeName(path)}</code>${question}${rules}</div>`;
          })
          .join("");
        // The settings can have changed since the card was drawn.
        if (!listed.length) choices.textContent = "Unavailable";
        const questions = listed.flatMap(({ column: { indirect, ...column } }) =>
          (indirect ?? dataProperties).map((property) => ({ column, property })),
        );
        choices.querySelectorAll<HTMLElement>(".data-rule").forEach((rule, i) => {
          const { column, property } = questions[i];
          const id = idOf(questions[i]);
          const edit = state.edits.get(id) ?? {
            column,
            property,
            answer: read(column, property),
            past: [],
            tableOn: read({ ...column, column: undefined }, property) === "yes",
          };
          const undo = document.createElement("button");
          undo.className = "undo";
          undo.type = "button";
          undo.textContent = "Undo";
          undo.setAttribute("aria-label", undoLabel(edit));
          undo.onclick = () => {
            void save(edit);
            rule.querySelector<HTMLInputElement>("input:checked")!.focus({ preventScroll: true });
          };
          rule.querySelector(".answer-note")!.append(undo);
          rule.onchange = (event) =>
            void save(edit, (event.target as HTMLInputElement).value as Answer);
          rows.set(id, { edit, rule, undo });
        });
        render();
        const first = rows.get(current)?.rule ?? choices;
        first.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true });
      })
      .catch(() => {
        choices.textContent = "Unavailable";
      });
  }
  return {
    busy: () => !!state.saving,
    release: () => {
      if (menu.open) menu.close();
      state.refresh = undefined;
    },
  };
}
