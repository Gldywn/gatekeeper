import { describe, expect, it } from "vitest";
import { classifyQuery } from "./classify";
import { permits } from "./mode";

const MODES = ["read", "write", "destructive"] as const;
const allowed = (sql: string) => MODES.filter((mode) => permits(classifyQuery(sql), mode));

describe("permits", () => {
  it.each([
    ["SELECT 1", ["read", "write", "destructive"]],
    ["INSERT INTO users (id) VALUES (1)", ["write", "destructive"]],
    // A write hidden in a read shape goes by its true class.
    ["INSERT INTO audit SELECT * FROM users", ["write", "destructive"]],
    ["DELETE FROM users", ["destructive"]],
  ])("gates %s behind the mode it needs", (sql, modes) => {
    expect(allowed(sql)).toEqual(modes);
  });

  // No class, so no mode covers it: the app asks for a confirmation of that one request.
  it("lets a person confirm a statement no parser read, in every mode", () => {
    expect(classifyQuery("SELECT `id` FROM users")).toEqual({ class: "unknown", blocked: false });
    expect(allowed("SELECT `id` FROM users")).toEqual([...MODES]);
  });

  it("never permits a blocked statement, even in destructive mode", () => {
    for (const sql of [
      "SELECT 1; DROP TABLE t",
      "VACUUM users; DROP TABLE users",
      "SELECT `id` FROM users; DROP TABLE users",
    ])
      expect(allowed(sql), sql).toEqual([]);
  });
});
