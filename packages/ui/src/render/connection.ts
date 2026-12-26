import { escapeName } from "../html";
import { dbCylinderIcon } from "../icons";
import type { ConnectionName } from "../types";

const lock =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" aria-hidden="true"><rect x="3" y="6.5" width="10" height="7" rx="1.9"/><path d="M5 6.5V4.9a3 3 0 0 1 6 0v1.6"/></svg>';
export const connectionColor = (p: ConnectionName) => p.tag?.color ?? "Graphite";
export const description = (p: ConnectionName) =>
  [p.name, p.tag?.name, p.readOnly ? "Read-only connection" : ""].filter(Boolean).join(", ");
export const tagHtml = (t: ConnectionName["tag"]) =>
  t ? `<bdi class="ct-tag" data-color="${escapeName(t.color)}">${escapeName(t.name)}</bdi>` : "";
export const connectionTitle = (p: ConnectionName) =>
  p.tag ? `<bdi class="ct-name">${escapeName(p.name)}</bdi>${tagHtml(p.tag)}` : escapeName(p.name);
export const connectionLock = (mini = false) =>
  `<i class="${mini ? "ct-mini-lock" : "ct-lock"}" aria-hidden="true">${lock}</i>`;

export function connectionName(
  profile: ConnectionName,
  detail?: string | { address: string },
  literal?: string,
) {
  const { name, label, tag, readOnly } = profile;
  const full = detail !== undefined;
  const letters = (full || tag) && label ? label : (Array.from(name.trim().toUpperCase())[0] ?? "");
  const mark = `<span class="mini-cell" aria-hidden="true"><svg viewBox="0 0 36 40"><path d="M15 1.8q3-1.6 6 0l11 6.1q3 1.7 3 5.2v13.8q0 3.5-3 5.2l-11 6.1q-3 1.6-6 0l-11-6.1q-3-1.7-3-5.2V13.1q0-3.5 3-5.2Z"/></svg><gk-initials data-label="${escapeName(letters)}"></gk-initials></span>`;
  const text = literal === undefined ? connectionTitle(profile) : escapeName(literal);
  const database = typeof detail === "string";
  const value = escapeName(database ? detail : (detail?.address ?? ""));
  const content = full
    ? `<span class="name-text"><b class="chip-name${tag ? " ct-pair" : ""}"${tag || readOnly ? "" : ` title="${text}"`}>${text}</b><span class="technical"${database ? ' aria-label="Database"' : ""}>${database ? dbCylinderIcon : ""}<code title="${value}">${value}</code></span></span>`
    : text;
  return `<span class="${full ? "destination" : "mention"}" data-color="${escapeName(connectionColor(profile))}"${literal === undefined && (tag || readOnly) ? ` aria-label="${escapeName(description(profile))}${full ? `, ${value}` : ""}"` : ""}>${mark}${content}${readOnly ? connectionLock(true) : ""}</span>`;
}

// Keep actual spaces for selection and speech. The gap before a question mark is visual only.
export function mention(
  profile: ConnectionName,
  end: "" | " " | "?" | "." | "," = "",
  quoted = false,
  literal?: string,
) {
  const token = connectionName(profile, undefined, literal);
  const name = quoted ? `"${token}"` : token;
  const punctuation = end === "?" ? '<span class="question-mark">?</span>' : end === " " ? "" : end;
  return ` <span class="mention-unit">${name}${punctuation}</span>${end === " " ? " " : ""}`;
}
