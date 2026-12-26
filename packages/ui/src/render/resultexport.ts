import { csvFormulaGuard, csvQuote } from "../csv";
import { mdText } from "../markdown";
import type { HistResult } from "../result";

function csvCell(value: string | null, numeric: boolean): string {
  const text = value ?? "";
  // An untrusted database can label arbitrary text numeric. Never round through Number.
  if (numeric && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) return text;
  return csvQuote(csvFormulaGuard(text));
}

// Held rows as an RFC-4180 CSV, BOM-led and CRLF-terminated to match the audit export so
// Excel decodes it as UTF-8. A null blanks out.
export function resultCsv(result: HistResult, labels: string[], numeric: boolean[]): string {
  const header = labels.map((name) => csvQuote(csvFormulaGuard(name))).join(",");
  const rows = result.rows.map((row) =>
    result.fields.map(({ name }, i) => csvCell(row[name], numeric[i])).join(","),
  );
  const body = [header, ...rows].join("\r\n");
  return `\ufeff${body}\r\n`;
}

// Held rows as a GitHub-flavoured Markdown table.
export function resultMarkdown(result: HistResult, labels: string[]): string {
  const header = `| ${labels.map(mdText).join(" | ")} |`;
  const divider = `| ${result.fields.map(() => "---").join(" | ")} |`;
  const rows = result.rows.map(
    (row) => `| ${result.fields.map(({ name }) => mdText(row[name] ?? "")).join(" | ")} |`,
  );
  return `${[header, divider, ...rows].join("\n")}\n`;
}
