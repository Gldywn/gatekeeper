import { escapeName } from "../html";
import { dbCylinderIcon } from "../icons";
import type { ConnectionName } from "../types";

export function connectionName(
  { name, settings, label }: ConnectionName,
  detail?: string | { address: string },
) {
  const full = detail !== undefined;
  const letters = full && label ? label : (Array.from(name.trim().toUpperCase())[0] ?? "");
  const mark = `<span class="mini-cell" aria-hidden="true"><svg viewBox="0 0 36 40"><path d="M15 1.8q3-1.6 6 0l11 6.1q3 1.7 3 5.2v13.8q0 3.5-3 5.2l-11 6.1q-3 1.6-6 0l-11-6.1q-3-1.7-3-5.2V13.1q0-3.5 3-5.2Z"/></svg><span data-label="${escapeName(letters)}"></span></span>`;
  const text = escapeName(name);
  const database = typeof detail === "string";
  const value = escapeName(database ? detail : (detail?.address ?? ""));
  const content = full
    ? `<span class="name-text"><b class="chip-name" title="${text}">${text}</b><span class="technical"${database ? ' aria-label="Database"' : ""}>${database ? dbCylinderIcon : ""}<code title="${value}">${value}</code></span></span>`
    : text;
  return `<span class="${full ? "destination" : "mention"}" data-color="${escapeName(settings?.color ?? "Graphite")}">${mark}${content}</span>`;
}

// Keep actual spaces for selection and speech. The gap before a question mark is visual only.
const gap = '<span class="word-gap"> </span>';
export function mention(
  profile: ConnectionName,
  end: "" | " " | "?" | "." | "," = "",
  quoted = false,
) {
  const token = connectionName(profile);
  const name = quoted ? `"${token}"` : token;
  const punctuation = end === "?" ? '<span class="question-mark">?</span>' : end === " " ? "" : end;
  return `${gap}<span class="mention-unit">${name}${punctuation}</span>${end === " " ? gap : ""}`;
}
