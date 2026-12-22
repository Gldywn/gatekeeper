import { describe, expect, it } from "vitest";
import { csvFormulaGuard, csvQuote } from "./csv";

describe("csvFormulaGuard", () => {
  it("prefixes a leading formula trigger", () => {
    for (const v of ["=1+1", "+1", "-1", "@x", "=cmd|' /C calc'"]) {
      expect(csvFormulaGuard(v), v).toBe(`'${v}`);
    }
  });

  it("prefixes a trigger hidden behind leading whitespace, tab, or CR", () => {
    for (const v of [" =1+1", "\t=1", "\r=1", "  @x"]) {
      expect(csvFormulaGuard(v), JSON.stringify(v)).toBe(`'${v}`);
    }
  });

  it("leaves a genuine non-trigger cell alone", () => {
    for (const v of ["hello", "a=b", "SELECT 1", "café"]) {
      expect(csvFormulaGuard(v), v).toBe(v);
    }
  });

  it("neutralises every formula after a semicolon, including leading whitespace", () => {
    expect(csvFormulaGuard("x;=1+1;y; +1;\t@x;-5;z")).toBe("x;'=1+1;y;' +1;'\t@x;'-5;z");
    expect(csvFormulaGuard('x;"=1+1;y; " "+1;z')).toBe(`x;'"=1+1;y;' " "+1;z`);
    expect(csvFormulaGuard("name;plain;cost=1")).toBe("name;plain;cost=1");
  });
});

describe("csvQuote", () => {
  it("doubles quotes and wraps a field carrying a comma, quote, or newline", () => {
    expect(csvQuote('a"b')).toBe('"a""b"');
    expect(csvQuote("a,b")).toBe('"a,b"');
    expect(csvQuote("plain")).toBe("plain");
  });
});
