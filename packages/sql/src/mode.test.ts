import { describe, expect, it } from "vitest";
import { classifyQuery } from "./classify";
import { ceiling, isApprovable, modeNeeds, modeRank, permits } from "./mode";

const pg = "postgresql";

describe("ceiling", () => {
  it("judges an automatic approval at Read whatever mode is armed", () => {
    for (const mode of ["read", "write", "destructive"] as const) {
      expect(ceiling(mode, true), mode).toBe("read");
      expect(permits(classifyQuery("SELECT 1", pg), ceiling(mode, true)), mode).toBe(true);
      for (const sql of ["UPDATE users SET id = 2", "DELETE FROM users", "DROP TABLE users"]) {
        expect(permits(classifyQuery(sql, pg), ceiling(mode, true)), `${mode}: ${sql}`).toBe(false);
      }
    }
  });

  it("leaves a human approval to the armed mode", () => {
    for (const mode of ["read", "write", "destructive"] as const) {
      expect(ceiling(mode, false)).toBe(mode);
    }
  });
});

describe("modeRank", () => {
  it("orders read < write < destructive", () => {
    expect(modeRank("read")).toBeLessThan(modeRank("write"));
    expect(modeRank("write")).toBeLessThan(modeRank("destructive"));
  });
});

describe("isApprovable", () => {
  it("approves a read in every mode", () => {
    for (const mode of ["read", "write", "destructive"] as const) {
      expect(isApprovable("SELECT 1", pg, mode), mode).toBe(true);
    }
  });

  it("gates a write behind write or destructive mode", () => {
    const sql = "INSERT INTO users (id) VALUES (1)";
    expect(isApprovable(sql, pg, "read")).toBe(false);
    expect(isApprovable(sql, pg, "write")).toBe(true);
    expect(isApprovable(sql, pg, "destructive")).toBe(true);
  });

  it("gates a destructive statement behind destructive mode only", () => {
    const sql = "DELETE FROM users";
    expect(isApprovable(sql, pg, "read")).toBe(false);
    expect(isApprovable(sql, pg, "write")).toBe(false);
    expect(isApprovable(sql, pg, "destructive")).toBe(true);
  });

  it("never approves a multi-statement query, even in destructive mode", () => {
    expect(isApprovable("SELECT 1; DROP TABLE t", pg, "destructive")).toBe(false);
  });

  // No class, so no mode covers it: only its own confirmation (permits, below).
  it("lets no mode approve an unparseable statement", () => {
    for (const mode of ["read", "write", "destructive"] as const) {
      expect(isApprovable("FLUSH PRIVILEGES", pg, mode), mode).toBe(false);
    }
  });

  it("never approves a multi-statement input, even in destructive mode", () => {
    expect(isApprovable("VACUUM users; DROP TABLE users", pg, "destructive")).toBe(false);
  });

  it("treats a write hidden in a read shape by its true class", () => {
    // INSERT ... SELECT needs write mode; read mode must not approve it.
    expect(isApprovable("INSERT INTO audit SELECT * FROM users", pg, "read")).toBe(false);
    expect(isApprovable("INSERT INTO audit SELECT * FROM users", pg, "write")).toBe(true);
  });
});

describe("permits", () => {
  const unread = classifyQuery("SELECT `id` FROM users", pg);

  it("runs a statement no parser read on its own confirmation only, in every mode", () => {
    expect(unread).toEqual({ class: "unknown", blocked: false });
    for (const mode of ["read", "write", "destructive"] as const) {
      expect(permits(unread, mode), mode).toBe(false);
      expect(permits(unread, mode, true), mode).toBe(true);
    }
  });

  it("never lets that confirmation stand in for a mode or a block", () => {
    expect(permits(classifyQuery("DELETE FROM users", pg), "read", true)).toBe(false);
    expect(
      permits(classifyQuery("SELECT `id` FROM users; DROP TABLE users", pg), "destructive", true),
    ).toBe(false);
  });
});

describe("modeNeeds", () => {
  const v = (sql: string) => classifyQuery(sql, pg);
  const write = v("UPDATE invoices SET status = 'void' WHERE id = 1");
  const destructive = v("DELETE FROM invoices WHERE id = 1");

  it("counts a write waiting at Read-only", () => {
    expect(modeNeeds([write], "read")).toEqual({ write: 1, destructive: 0 });
  });

  it("counts a destructive statement waiting at Read-only and at Write", () => {
    expect(modeNeeds([destructive], "read")).toEqual({ write: 0, destructive: 1 });
    expect(modeNeeds([destructive], "write")).toEqual({ write: 0, destructive: 1 });
  });

  it("counts each class on its own when both wait", () => {
    expect(modeNeeds([write, destructive, write], "read")).toEqual({ write: 2, destructive: 1 });
    expect(modeNeeds([write, destructive], "write")).toEqual({ write: 0, destructive: 1 });
  });

  it("counts nothing the armed mode already allows", () => {
    expect(modeNeeds([write], "write")).toEqual({ write: 0, destructive: 0 });
    expect(modeNeeds([write, destructive], "destructive")).toEqual({ write: 0, destructive: 0 });
  });

  it("never counts a read, an unknown or a blocked statement", () => {
    const unknown = v("SELEKT nonsense FROM");
    const blocked = v("DELETE FROM a; DELETE FROM b");
    expect(unknown.class).toBe("unknown");
    expect(blocked.blocked).toBe(true);
    expect(modeNeeds([v("SELECT 1"), unknown, blocked], "read")).toEqual({
      write: 0,
      destructive: 0,
    });
  });
});
