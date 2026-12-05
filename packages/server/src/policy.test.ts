import { describe, expect, it } from "vitest";
import { classifyRisk, type RiskClass } from "./policy.js";

const classCases: Array<[string, RiskClass]> = [
  ["SELECT 1", "read"],
  ["select * from users", "read"],
  ["  SELECT 1  ", "read"],
  ["WITH t AS (SELECT 1) SELECT * FROM t", "read"],
  ["/* note */ SELECT 1", "read"],
  ["EXPLAIN SELECT * FROM t", "read"],
  // A common string function must not read as destructive.
  ["SELECT REPLACE(name, 'a', 'b') FROM t", "read"],
  ["INSERT INTO t VALUES (1)", "write"],
  ["UPDATE users SET x = 1", "write"],
  ["INSERT INTO audit SELECT * FROM users", "write"],
  ["DELETE FROM users", "destructive"],
  ["DROP TABLE t", "destructive"],
  ["TRUNCATE users", "destructive"],
  ["ALTER TABLE users ADD COLUMN x int", "destructive"],
  ["GRANT SELECT ON users TO bob", "destructive"],
  // A data-modifying CTE hidden under a read lead escalates.
  ["WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "destructive"],
  ["EXPLAIN ANALYZE DELETE FROM users", "destructive"],
  // An unrecognised leading keyword fails safe.
  ["VACUUM", "destructive"],
  // SELECT ... INTO creates a table or writes a file, never a plain read.
  ["SELECT * INTO stolen FROM users", "destructive"],
  ["SELECT * FROM users INTO OUTFILE '/tmp/x'", "destructive"],
  // MySQL executable comments (/*! ... */) run their body, so a modify keyword hidden
  // inside one must not be stripped down to a read; a benign optimizer hint still reads.
  ["SELECT 1 /*!40000 DROP TABLE t */", "destructive"],
  ["SELECT /*!40001 SQL_NO_CACHE */ * FROM t", "read"],
];

describe("classifyRisk", () => {
  it.each(classCases)("%s -> class=%s", (sql, expected) => {
    const r = classifyRisk(sql);
    expect(r.class).toBe(expected);
    expect(r.ok).toBe(true);
  });

  it("forwards a non-read statement (ok:true), unlike the old hard block", () => {
    for (const sql of ["DELETE FROM users", "UPDATE t SET a = 1", "-- SELECT 1\nDELETE FROM t"]) {
      expect(classifyRisk(sql).ok, sql).toBe(true);
    }
  });

  it("refuses only empty and multi-statement input", () => {
    for (const sql of ["", "   ", ";", "SELECT 1; DROP TABLE t", "SELECT 1; SELECT 2"]) {
      expect(classifyRisk(sql).ok, sql).toBe(false);
    }
  });

  // A known limit: with no `;` the text check cannot count statements, so a SQL Server batch
  // passes here and only the plugin's parser count stands between it and the human.
  it("cannot count a batch with no semicolon (known limitation)", () => {
    expect(classifyRisk("SELECT 1 DELETE FROM t").ok).toBe(true);
  });

  it("fails closed on a semicolon inside a string literal (known limitation)", () => {
    expect(classifyRisk("SELECT 'a;b'").ok).toBe(false);
  });

  // Strings are not delimited here, so a semicolon inside a comment fails closed too: removing
  // comments let a '--' or '/*' inside a string hide a second statement.
  it("fails closed on a semicolon anywhere but at the end, even inside a comment", () => {
    for (const sql of [
      "SELECT '--'; FLUSH TABLES",
      "SELECT '/*'; DROP TABLE t; SELECT '*/'",
      "SELECT 1--1; DROP TABLE t",
      "SELECT 1 -- a; b",
      "SELECT 1; -- end",
      "SELECT 1 /*M!; SET @q = 1 */",
    ]) {
      expect(classifyRisk(sql).ok, sql).toBe(false);
    }
    for (const sql of ["SELECT 1;", "/* ; UPDATE */ -- note;\nSELECT 1"]) {
      expect(classifyRisk(sql), sql).toEqual({ class: "read", ok: true });
    }
  });

  it("stamps what a string-opened or nested comment hid as destructive", () => {
    for (const sql of [
      "SELECT '/*' FROM t INTO OUTFILE '/tmp/x' -- */",
      "/* /* */ SELECT 1 */ CHECKPOINT",
      "--x\nSELECT 1",
      "WITH x AS (DELETE/**/FROM t RETURNING *) SELECT * FROM x",
      "WITH d AS (DELETE -- /*\nFROM t RETURNING *) SELECT * FROM d",
    ]) {
      expect(classifyRisk(sql), sql).toEqual({ class: "destructive", ok: true });
    }
  });

  // SECURITY: an older plugin parses a string where MySQL and SQLite run SQL after a lone CR;
  // refusing it here covers a server updated before the plugin.
  it("refuses a carriage return not followed by a line feed", () => {
    for (const sql of ["-- x\rSELECT 'a\nDROP TABLE t -- '", "-- x\rSELECT 1\nREINDEX", "\r"]) {
      expect(classifyRisk(sql).ok, sql).toBe(false);
    }
    expect(classifyRisk("-- x\r\nSELECT 1").ok).toBe(true);
  });

  // Each submission runs this; a comment-blanking scan that restarted at each unclosed `/*`
  // took over a second on 100k characters, the submission cap.
  it("classifies adversarial comment openers in linear time", () => {
    const sql = `SELECT 1 ${"/* ".repeat(33_000)}`;
    const start = performance.now();
    classifyRisk(sql);
    expect(performance.now() - start).toBeLessThan(300);
  });
});
