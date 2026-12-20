import type { AccessMode } from "@gatekeeper/shared";

// A parsed statement's class is the access mode it needs. One no parser could read is
// "unknown": no mode covers it, only a human's one-off confirmation.
export type RiskClass = AccessMode | "unknown";

export interface RiskVerdict {
  // Highest risk the statement carries, or unknown when no parser read it.
  class: RiskClass;
  // Multi-statement or empty: nothing may approve it.
  blocked: boolean;
}

const RANK: Record<AccessMode, number> = { read: 0, write: 1, destructive: 2 };

export function rank(c: AccessMode): number {
  return RANK[c];
}

// The comments every engine closes at the same place: `--` plus whitespace, up to LF, CRLF or
// the end (SQLite runs past a lone CR), and a non-executable /* */ with no nested opener.
const LEADING_COMMENTS =
  /^(?:\s+|--(?=[ \t\r\n]|$)[^\r\n]*(?:\r?\n|$)|\/\*(?!M?!)(?:(?!\/\*)[\s\S])*?\*\/)*/;

// No class, but blocked when empty or holding a `;` before its end. Strings are unknown here, so
// only leading comments go: a '--' inside a string would otherwise swallow the SQL after it.
export function unread(sql: string): RiskVerdict {
  const single = sql
    .slice(LEADING_COMMENTS.exec(sql)?.[0].length ?? 0)
    .trim()
    .replace(/;\s*$/, "");
  return { class: "unknown", blocked: single.length === 0 || single.includes(";") };
}
