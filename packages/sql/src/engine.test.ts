import { describe, expect, it } from "vitest";
import { engineFor } from "./engine";
import { pgEngine } from "./pg/engine";

describe("engineFor", () => {
  // A host registers only the engines it ships: no other grammar may stand in for a missing one.
  it("refuses an engine its host did not register", () => {
    expect(engineFor("postgresql")).toBe(pgEngine);
    expect(() => engineFor("mysql")).toThrow('No SQL engine registered for "mysql"');
  });

  // Only a real PostgreSQL connection gets PostgreSQL's own grammar.
  it("reads no engine that merely looks like PostgreSQL with its grammar", () => {
    for (const type of ["redshift", "duckdb", "oracle", "cockroach", ""]) {
      expect(() => engineFor(type), type).toThrow("No SQL engine registered");
    }
  });
});
