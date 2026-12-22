import { csvFormulaGuard, csvQuote } from "../csv";
import { mdText } from "../markdown";
import { type HistResult, resultColumns } from "../result";

// A cell rendered as plain text for CSV/Markdown: a SQL null (or a missing key) blanks
// out, booleans and numbers stringify at full precision, an object/array inlines as
// compact JSON, and a string passes through for the caller's per-format escaping.
function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function csvCell(value: unknown, numeric = false): string {
  const text = cellText(value);
  // An untrusted server can label arbitrary text numeric. Never round through Number.
  if (numeric && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) return text;
  return csvQuote(typeof value === "string" ? csvFormulaGuard(text) : text);
}

// Held rows as an RFC-4180 CSV, BOM-led and CRLF-terminated to match the audit export so
// Excel decodes it as UTF-8. Column order follows resultColumns() (shared with the grid).
export function resultCsv(result: HistResult, labels?: string[], numeric?: boolean[]): string {
  const cols = resultColumns(result);
  const header = (labels ?? cols).map((name) => csvQuote(csvFormulaGuard(name))).join(",");
  const rows = result.rows.map((row) =>
    cols.map((name, i) => csvCell(row[name], numeric?.[i])).join(","),
  );
  const body = [header, ...rows].join("\r\n");
  return `\ufeff${body}\r\n`;
}

// Held rows as a GitHub-flavoured Markdown table, columns in resultColumns() order.
export function resultMarkdown(result: HistResult, labels?: string[]): string {
  const cols = resultColumns(result);
  const header = `| ${(labels ?? cols).map(mdText).join(" | ")} |`;
  const divider = `| ${cols.map(() => "---").join(" | ")} |`;
  const rows = result.rows.map(
    (row) => `| ${cols.map((name) => mdText(cellText(row[name]))).join(" | ")} |`,
  );
  return `${[header, divider, ...rows].join("\n")}\n`;
}

// Held rows as an array of row objects keyed by column in resultColumns() order, native
// types preserved (nested objects, numbers, booleans); a missing/undefined cell is null.
export function resultJson(result: HistResult): string {
  const cols = resultColumns(result);
  const rows = result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const name of cols) {
      const v = row[name];
      obj[name] = v === undefined ? null : v;
    }
    return obj;
  });
  return `${JSON.stringify(rows, null, 2)}\n`;
}
