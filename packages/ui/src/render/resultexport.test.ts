import { describe, expect, it } from "vitest";
import type { HistResult } from "../result";
import { resultCsv, resultMarkdown } from "./resultexport";

const table = (names: string[], ...rows: (string | null)[][]): HistResult => ({
  fields: names.map((name) => ({ name })),
  rows: rows.map((cells) => Object.fromEntries(names.map((name, i) => [name, cells[i]]))),
  rowCount: rows.length,
  truncated: false,
});
const csv = (result: HistResult, numeric: boolean[] = [], labels?: string[]) =>
  resultCsv(result, labels ?? result.fields.map((f) => f.name), numeric);
const markdown = (result: HistResult) =>
  resultMarkdown(
    result,
    result.fields.map((f) => f.name),
  );

describe("render/resultexport", () => {
  it("exports CSV: BOM, RFC-4180 quoting, a null as blank, and a negative number stays -5", () => {
    const result = table(["id", "name", "note"], ["1", "Acme", "hi"], ["-5", 'a,b"c', null]);
    expect(csv(result, [true, false, false])).toBe(
      '\ufeffid,name,note\r\n1,Acme,hi\r\n-5,"a,b""c",\r\n',
    );
  });

  it("formula-guards a text cell and a label, but never a number", () => {
    const cells = (expr: string) => csv(table(["expr", "n"], [expr, "-5"]), [false, true]);
    expect(cells("=SUM(A1:A2)")).toContain("'=SUM(A1:A2),-5");
    expect(csv(table(["expr", "n"], ["x;=1+1;y", "-5"]), [false, true], ["a;@b", "n"])).toBe(
      "\uFEFFa;'@b,n\r\nx;'=1+1;y,-5\r\n",
    );
    // A type alone is no proof: text that is no number stays guarded.
    expect(csv(table(["n"], ["=1+1"]), [true])).toContain("'=1+1");
  });

  it("exports a Markdown table: pipes escaped, newlines collapsed, a null blank", () => {
    expect(markdown(table(["col", "note"], ["a|b", "line1\nline2"], ["c", null]))).toBe(
      "| col | note |\n| --- | --- |\n| a\\|b | line1 line2 |\n| c |  |\n",
    );
  });

  it("keeps a cell or a column name from changing the Markdown table", () => {
    const md = markdown(table(["a|b", "note"], ["x\\|y", "<!--\n| forged | row |"]));
    // GFM splits a row on every pipe that no backslash escapes.
    const cells = (line: string) => line.replace(/\\./g, "").split("|").length - 2;
    expect(md.split("\n").filter(Boolean).map(cells)).toEqual([2, 2, 2]);
    expect(md).not.toContain("<");
    expect(md).toContain("| x\\\\\\|y | &lt;!-- \\| forged \\| row \\| |\n");
  });

  // GFM links a bare URL from its source text, so these escapes stay in that link (SECURITY.md).
  it("emits a URL cell with the escapes any text gets", () => {
    expect(markdown(table(["url"], ["https://example.org/~alice/_next/app.js"]))).toContain(
      "| https://example.org/\\~alice/\\_next/app.js |\n",
    );
  });
});
