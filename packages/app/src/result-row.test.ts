import { expect, it } from "vitest";
import { prettyJson, rowFields, rowTarget } from "./result-row";
import { positional } from "./results";

it("follows sorted rows and reordered columns even with duplicate labels", () => {
  const fields = [
    { name: "tag", typeOid: 25 },
    { name: "tag", typeOid: 114 },
  ];
  const { rows } = positional({
    fields,
    rows: [
      ["b", "2"],
      ["a", "1"],
    ],
    truncated: false,
    rowCount: 2,
  });
  const sorted = [rows[1], rows[0]];
  const target = rowTarget(sorted, rows[0], -1, 10)!;
  expect(rowFields(fields, ["c1", "c0"], target.row)).toMatchObject([
    { name: "tag", value: "1", typeOid: 114 },
    { name: "tag", value: "a", typeOid: 25 },
  ]);
});

it("keeps NULL, empty text, literal NULL and binary text distinct", () => {
  const values = [null, "", "NULL", "\\x00ff"];
  const fields = values.map((_, i) => ({ name: "v", typeOid: i === 3 ? 17 : 25 }));
  const { rows } = positional({ fields, rows: [values], truncated: false, rowCount: 1 });
  const cells = rowFields(fields, Object.keys(rows[0]), rows[0]);
  expect(cells.map((cell) => cell.label)).toEqual(["NULL", "Empty string", undefined, undefined]);
  expect(cells.map((cell) => cell.value)).toEqual(values);
});

it("moves across page boundaries in either direction without wrapping", () => {
  const order = Array.from({ length: 51 }, (_, i) => 51 - i);
  expect(rowTarget(order, 0, 1, 50)).toBeUndefined();
  expect(rowTarget(order, 51, -1, 50)).toBeUndefined();
  expect(rowTarget(order, 2, 1, 50)).toEqual({ row: 1, page: 2 });
  expect(rowTarget(order, 1, -1, 50)).toEqual({ row: 2, page: 1 });
  expect(rowTarget(order, 1, 1, 50)).toBeUndefined();
  expect(rowTarget(order, 1, 0, 25)).toEqual({ row: 1, page: 3 });
  expect(rowTarget(order.reverse(), 1, 0, 25)).toEqual({ row: 1, page: 1 });
});

it("indents JSON without reordering, dropping duplicate keys or rounding numbers", () => {
  const raw = '{"2":9007199254740993,"1":[true,null,{}],"2":1.20e+50}';
  for (const oid of [114, 3802]) {
    expect(
      prettyJson(raw, oid)
        ?.replace(/<[^>]*>/g, "")
        .replaceAll("&quot;", '"'),
    ).toBe(
      '{\n  "2": 9007199254740993,\n  "1": [\n    true,\n    null,\n    {}\n  ],\n  "2": 1.20e+50\n}',
    );
    expect(prettyJson('["<a>","\\"\\n}"]', oid)).toContain("&lt;a&gt;");
  }
});

it("uses the original text for non-JSON, malformed or excessively nested values", () => {
  expect(prettyJson("{}", 25)).toBeUndefined();
  expect(prettyJson('{"a":', 114)).toBeUndefined();
  expect(prettyJson("[".repeat(100) + "]".repeat(100), 3802)).toBeUndefined();
});
