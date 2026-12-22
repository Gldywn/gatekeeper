import { describe, expect, it } from "vitest";
import {
  connectionScopeKey,
  SCOPE_SEP,
  sanitizeConnection,
  scopeFieldsValid,
} from "./connection.js";

describe("connectionScopeKey", () => {
  it("joins name, engine, and database into one debuggable, non-hashed key", () => {
    const key = connectionScopeKey({
      connectionName: "gatekeeper_test",
      databaseType: "postgresql",
      databaseName: "app",
    });
    // Plain and readable: every part survives, joined by the unit separator.
    expect(key).toBe(`gatekeeper_test${SCOPE_SEP}postgresql${SCOPE_SEP}app`);
    expect(key.split(SCOPE_SEP)).toEqual(["gatekeeper_test", "postgresql", "app"]);
  });

  it("distinguishes a shared display name across engines or databases", () => {
    const pg = connectionScopeKey({
      connectionName: "gatekeeper_test",
      databaseType: "postgresql",
      databaseName: "gatekeeper_test",
    });
    const my = connectionScopeKey({
      connectionName: "gatekeeper_test",
      databaseType: "mysql",
      databaseName: "gatekeeper_test",
    });
    const otherDb = connectionScopeKey({
      connectionName: "gatekeeper_test",
      databaseType: "postgresql",
      databaseName: "analytics",
    });
    expect(pg).not.toBe(my);
    expect(pg).not.toBe(otherDb);
  });

  it("adds a host kind and a profile as two more segments, only when one is set", () => {
    const base = { connectionName: "prod", databaseType: "postgresql", databaseName: "app" };
    expect(connectionScopeKey({ ...base, hostKind: undefined })).toBe(
      "prod\u001fpostgresql\u001fapp",
    );
    expect(connectionScopeKey({ ...base, hostKind: "test-host" })).toBe(
      "prod\u001fpostgresql\u001fapp\u001ftest-host\u001f",
    );
    expect(connectionScopeKey({ ...base, profileId: "p-1" })).toBe(
      "prod\u001fpostgresql\u001fapp\u001f\u001fp-1",
    );
  });

  it("refuses a scope field that would not round-trip, and keeps a valid one", () => {
    expect(scopeFieldsValid({ hostKind: "my-host", profileId: "team/main" })).toBe(true);
    for (const bad of [
      { hostKind: "" },
      { hostKind: "Upper" },
      { hostKind: "-lead" },
      { hostKind: "x".repeat(33) },
      { profileId: "" },
      { profileId: "with space" },
      { profileId: `a${SCOPE_SEP}b` },
      { profileId: "x".repeat(129) },
      { hostKind: 7 },
    ]) {
      expect(scopeFieldsValid(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(
      sanitizeConnection({ connectionName: "a", hostKind: "test-host", profileId: "p" }, 1),
    ).toMatchObject({ hostKind: "test-host", profileId: "p" });
    expect(sanitizeConnection({ connectionName: "a" }, 1)).not.toHaveProperty("hostKind");
  });

  it("percent-encodes to a header-safe value that round-trips", () => {
    const key = connectionScopeKey({
      connectionName: "prod",
      databaseType: "postgresql",
      databaseName: "app",
    });
    const header = encodeURIComponent(key);
    // The separator is a control char that Node rejects raw in a header; encoded, every
    // character is printable ASCII, and it decodes back to the exact key.
    expect([...header].every((c) => c.charCodeAt(0) >= 0x20)).toBe(true);
    expect(decodeURIComponent(header)).toBe(key);
  });
});

describe("connection snapshot", () => {
  it("captures only the whitelisted fields with a timestamp", () => {
    expect(
      sanitizeConnection(
        {
          connectionName: "prod",
          databaseType: "postgresql",
          databaseName: "app",
          schema: "public",
          readOnly: true,
          // an unexpected field (e.g. a credential) must be dropped
          password: "secret",
        },
        1000,
      ),
    ).toEqual({
      connectionName: "prod",
      databaseType: "postgresql",
      databaseName: "app",
      schema: "public",
      readOnly: true,
      mode: "read",
      capturedAt: 1000,
    });
  });

  it("captures the armed access mode, defaulting to read", () => {
    expect(sanitizeConnection({ databaseName: "app", mode: "destructive" }, 1000).mode).toBe(
      "destructive",
    );
    expect(sanitizeConnection({ databaseName: "app", mode: "bogus" }, 1000).mode).toBe("read");
  });

  it("coerces missing or wrong-typed fields safely", () => {
    expect(sanitizeConnection({ databaseType: 123, readOnly: "yes" }, 5)).toEqual({
      connectionName: "",
      databaseType: "",
      databaseName: "",
      schema: null,
      readOnly: false,
      mode: "read",
      capturedAt: 5,
    });
  });
});
