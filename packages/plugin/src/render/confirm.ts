import { escapeHtml, escapeName, withSqlKeywords } from "../html";
import { alertTriangleIcon, chevronDown } from "../icons";
import { takeOver } from "../modal";
import { boxState, overflowCue } from "../overflow-cue";
import { engineFor } from "../sql/engine";
import type { SchemaContext } from "../sql/schema";
import { autoIcon } from "./auto";
import { sensitiveLegend, sqlBlockHtml } from "./queue";

// The tone tints only the heading and the confirm button; the modal border stays
// neutral (no coloured top accent), so blue/amber/red reads as intent, not chrome. A statement
// no parser read takes a tone of its own, neutral like its badge: no class colour would be true.
export type ConfirmTone = "write" | "destructive" | "unknown";

export interface ConfirmChallenge {
  label: string;
  // The confirm button unlocks only once the typed value equals this exactly.
  expected: string;
  placeholder: string;
}

export interface ConfirmSpec {
  tone: ConfirmTone;
  heading: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  // Optional statement to recall verbatim above the actions, so the human re-reads
  // exactly what will run before confirming.
  sql?: string;
  // The card's annotation, so the statement reads here exactly as it does on the card:
  // same formatting, same keyword colours, same PII and client marks and legend.
  schema?: SchemaContext;
  // The connection's engine, whose scanner lays the statement out as on the card.
  databaseType?: string;
  // Shown as written, not reflowed: a statement no parser read.
  verbatim?: boolean;
  challenge?: ConfirmChallenge;
  // The request a run confirm asks about: it closes once that request stops waiting.
  requestId?: string;
  // What the statement does, on which table and database (trusted HTML), and the tables it
  // reads and writes: shown instead of the body, before the SQL.
  facts?: { sentence: string; matrix: string };
  // What confirming does to Auto mode, one fact on its own line under the body.
  autoNotice?: string;
  onConfirm: () => void;
  // Called on cancel, backdrop, or Escape, so a caller can revert an optimistic
  // toggle (e.g. a checkbox the user flipped before confirming).
  onCancel?: () => void;
}

// A blank challenge target (no connection captured yet) can never be matched, so the
// confirm stays locked: typing must be non-empty and exact.
function challengeMet(value: string, expected: string): boolean {
  // Trimmed alike, so a name the host reports with surrounding spaces can still be typed.
  const target = expected.trim();
  return target.length > 0 && value.trim() === target;
}

export function confirmHtml(spec: ConfirmSpec): string {
  const locked = spec.challenge ? " disabled" : "";
  const challenge = spec.challenge
    ? `<label class="confirm-challenge">
            <span class="confirm-challenge-label">${escapeHtml(spec.challenge.label)}</span>
            <input class="confirm-input" type="text" data-confirm-input autocomplete="off" spellcheck="false" placeholder="${escapeHtml(spec.challenge.placeholder)}" aria-label="${escapeHtml(spec.challenge.label)}" />
          </label>`
    : "";
  // The same SQL block as the queue card, down to the corner frame and the copy button:
  // the last thing a human reads before a write must not be a different rendering of it.
  const block = spec.sql
    ? sqlBlockHtml(spec.sql, Boolean(spec.verbatim), spec.databaseType, spec.schema, {
        pre: `sql confirm-sql${spec.verbatim ? " verbatim" : ""}`,
      })
    : "";
  // Only a parsed statement's box is capped; the frame carries its overflow cue (overflow-cue.ts).
  const capped = Boolean(block) && !spec.verbatim;
  const sql = capped
    ? `<div class="sql-frame" data-sql-frame>${block}<span class="sql-more" aria-hidden="true">${chevronDown}More below</span></div>`
    : block;
  // Why Run waits, beside it, so its release moves no button. Shown by ConfirmModal.hold.
  const held = capped
    ? `<p class="nb-msg confirm-gate" id="confirmGate" hidden>${alertTriangleIcon}<span>Scroll to the end of the statement to run it.</span></p>`
    : "";
  // And the same legend, so an output the card could not trace is not cleared here.
  const marks = spec.sql && spec.schema ? sensitiveLegend(spec.schema, "confirm") : "";
  const legend = marks ? `<div class="cs-legend confirm-legend">${marks}</div>` : "";
  return `
      <div class="detail-card confirm-card ${spec.tone}${spec.sql ? " with-sql" : ""}" role="dialog" aria-modal="true" aria-labelledby="confirmTitle"${spec.verbatim ? ' tabindex="-1"' : ""}>
        <h2 class="confirm-title ${spec.tone}" id="confirmTitle">${escapeHtml(spec.heading)}</h2>
        <p class="confirm-text">${spec.facts ? spec.facts.sentence : withSqlKeywords(spec.body)}</p>
        ${spec.facts?.matrix ? `<div class="confirm-mx">${spec.facts.matrix}</div>` : ""}
        ${spec.autoNotice ? `<p class="confirm-auto">${autoIcon}<span>${escapeHtml(spec.autoNotice)}</span></p>` : ""}
        ${legend}${sql}
        ${challenge}
        <div class="confirm-actions">${held}
          <span class="confirm-buttons">
            <button class="confirm-cancel" type="button" data-confirm-cancel>${escapeHtml(spec.cancelLabel ?? "Cancel")}</button>
            <button class="confirm-go ${spec.tone}" type="button" data-confirm-go${locked}>${escapeHtml(spec.confirmLabel)}</button>
          </span>
        </div>
      </div>`;
}

// The shared #confirm overlay (arm write, arm destructive).
// Events delegate off the persistent root: the overlay node is rebuilt on re-pair.
export class ConfirmModal {
  private readonly root: HTMLElement;
  private spec: ConfirmSpec | null = null;
  private release: (() => void) | undefined;
  private uncue: (() => void) | undefined;
  private held = false;

  constructor(root: HTMLElement) {
    this.root = root;
    root.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const panel = target.closest<HTMLElement>("#confirm");
      if (!panel || !this.spec) {
        return;
      }
      if (target.closest("[data-confirm-go]")) {
        this.confirm();
        return;
      }
      // Backdrop click (the overlay itself) or the cancel button dismisses.
      if (target === panel || target.closest("[data-confirm-cancel]")) {
        this.cancel();
      }
    });
    root.addEventListener("input", (e) => {
      if (!this.spec?.challenge) {
        return;
      }
      const input = (e.target as HTMLElement).closest<HTMLInputElement>("[data-confirm-input]");
      if (!input) {
        return;
      }
      const go = this.panel()?.querySelector<HTMLButtonElement>("[data-confirm-go]");
      if (go) {
        go.disabled = this.held || !challengeMet(input.value, this.spec.challenge.expected);
      }
    });
    root.addEventListener("keydown", (e) => {
      // An input method's Enter commits its text; it is not the person confirming.
      if (e.isComposing) return;
      // A held Enter repeats: the press that picked a mode must not also click the confirm it
      // opened on.
      if (e.key === "Enter" && e.repeat && this.spec) {
        e.preventDefault();
        return;
      }
      if (e.key === "Enter" && (e.target as HTMLElement).closest("[data-confirm-input]")) {
        e.preventDefault();
        this.confirm();
      }
    });
  }

  get isOpen(): boolean {
    return this.spec !== null;
  }

  open(spec: ConfirmSpec): void {
    const panel = this.panel();
    // Never swapped under the person reading it: an approval whose checks end while another
    // confirm is open leaves its card waiting, so the next Run click cannot run a statement that
    // replaced the one on screen.
    if (!panel || this.spec) {
      return;
    }
    this.spec = spec;
    this.release ??= takeOver(panel);
    panel.innerHTML = confirmHtml(spec);
    panel.hidden = false;
    // Measured once shown: a hidden box has no height to overflow.
    const box = panel.querySelector<HTMLElement>("[data-sql-frame] > pre");
    const frame = box?.parentElement;
    if (box && frame) {
      // Run waits until the end of an overflowing statement has been in view once (operator
      // decision). A box with no size yet waits too, until the cue can measure it.
      if (!spec.challenge && (boxState(box)?.pending ?? true)) this.hold(panel, true);
      this.uncue = overflowCue(frame, box, () => this.hold(panel, false));
    }
    // While Run waits, the reading starts in the box, where the arrows and End scroll at once; a
    // box not measured yet is no tab stop, so the focus goes where a fitting statement's does.
    if (this.held && box?.tabIndex === 0) {
      box.focus();
      return;
    }
    // A run confirm opens on Cancel: Enter pressed twice from Approve must not run the write.
    // A statement no parser read opens on the dialog, at its top: focusing a button under a long
    // statement would scroll its start out of view before anyone read it.
    if (spec.verbatim) {
      panel.scrollTop = 0;
      panel.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
      return;
    }
    const focusTarget = spec.challenge
      ? panel.querySelector<HTMLElement>("[data-confirm-input]")
      : panel.querySelector<HTMLElement>(
          spec.requestId ? "[data-confirm-cancel]" : "[data-confirm-go]",
        );
    focusTarget?.focus();
  }

  // Dismiss without confirming. Returns whether it was open, so the app's Escape
  // chain can consume the key before tearing down anything beneath the modal.
  cancel(): boolean {
    const spec = this.spec;
    if (!spec) {
      return false;
    }
    this.teardown();
    spec.onCancel?.();
    return true;
  }

  // Expired, withdrawn or taken back by the broker underneath: nothing is left to confirm.
  dismissFor(requestId: string): void {
    if (this.spec?.requestId === requestId) this.cancel();
  }

  private confirm(): void {
    const spec = this.spec;
    if (!spec || this.held) {
      return;
    }
    if (spec.challenge) {
      const input = this.panel()?.querySelector<HTMLInputElement>("[data-confirm-input]");
      if (!challengeMet(input?.value ?? "", spec.challenge.expected)) {
        return;
      }
    }
    this.teardown();
    spec.onConfirm();
  }

  // The note says why Run waits, to the eye beside it and to a reader on Run and the box.
  private hold(panel: HTMLElement, on: boolean): void {
    if (on === this.held) return;
    this.held = on;
    const go = panel.querySelector<HTMLButtonElement>("[data-confirm-go]");
    const note = panel.querySelector<HTMLElement>("#confirmGate");
    if (go) go.disabled = on;
    // Released, the note keeps its room, so no button moves however the row wrapped.
    if (note) {
      note.hidden = false;
      note.style.visibility = on ? "" : "hidden";
    }
    for (const el of [go, panel.querySelector<HTMLElement>("[data-sql-frame] > pre")]) {
      if (on) el?.setAttribute("aria-describedby", "confirmGate");
      else el?.removeAttribute("aria-describedby");
    }
  }

  private teardown(): void {
    this.spec = null;
    this.held = false;
    this.uncue?.();
    this.uncue = undefined;
    const panel = this.panel();
    if (panel) {
      panel.hidden = true;
      panel.innerHTML = "";
    }
    this.release?.();
    this.release = undefined;
  }

  private panel(): HTMLElement | null {
    return this.root.querySelector<HTMLElement>("#confirm");
  }
}

const RUN_VERBS: Record<string, string> = {
  INSERT: "adds rows to",
  UPSERT: "adds or changes rows of",
  UPDATE: "changes rows of",
  DELETE: "removes rows from",
  DROP: "drops",
  TRUNCATE: "empties",
};

// An upsert's INSERT may change an existing row instead of adding one. Read on the engine's own
// cut, one token at a time, so no comment, value, quoted name or punctuation can hide, fake or
// join the clause's words. With no cut to trust, an INSERT may add or change rows. A name may hold
// a line separator: hence the s flag.
const UPSERT = /(?:^| )on conflict (?:.* )?do update(?: |$)|(?:^| )on duplicate key update(?: |$)/s;
const words = (sql: string, databaseType: string) =>
  engineFor(databaseType)
    .lex(sql)
    ?.filter((t) => t.t !== "ws" && t.t !== "comment")
    .map((t) => (t.t === "word" ? t.v.toLowerCase() : "\0"))
    .join(" ");

// What the statement does, to which table, on which database, before its SQL. With no single
// operation the parse can vouch for, it names the database only.
export function runSentence(
  sql: string,
  op: string | undefined,
  tables: string[],
  database: string,
  destructive: boolean,
  databaseType = "postgresql",
): string {
  const said = op === "INSERT" ? words(sql, databaseType) : "";
  const key = said === undefined || (said && UPSERT.test(said)) ? "UPSERT" : op;
  const verb = key && tables.length ? RUN_VERBS[key] : undefined;
  const names = tables.map((t) => `<code class="name">${escapeName(t)}</code>`).join(", ");
  return verb
    ? `It ${verb} ${names} on ${database}, once, when you confirm.`
    : `It ${destructive ? "runs" : "changes data"} on ${database}, once, when you confirm.`;
}
