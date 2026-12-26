import { describe, expect, it } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { type Schema, sanitizeSchema } from "./schema.js";
import { type ConnectionInfo, type SchemaFilter, schemaPayload } from "./schema-payload.js";

const conn: ConnectionInfo = {
  connectionName: "prod",
  databaseType: "postgresql",
  databaseName: "ledger",
  schema: "public",
  readOnly: false,
  mode: "read",
  capturedAt: 5,
};

describe("sanitizeSchema", () => {
  it("keeps a structural skeleton and coerces loose fields", () => {
    const { tables } = sanitizeSchema({
      tables: [
        {
          schema: "public",
          name: "users",
          columns: [
            { name: "id", type: "int4", primaryKey: true },
            { name: "email", type: "text" },
          ],
          foreignKeys: [{ column: "company_id", refTable: "public.companies", refColumn: "id" }],
        },
      ],
    });
    expect(tables[0].columns).toEqual([
      { name: "id", type: "int4", primaryKey: true },
      { name: "email", type: "text", primaryKey: false },
    ]);
    expect(tables[0].foreignKeys[0].refTable).toBe("public.companies");
  });

  it("survives malformed tables", () => {
    const empty = { schema: null, name: "", columns: [], foreignKeys: [] };
    expect(sanitizeSchema({ tables: [null, 7, { columns: "nope" }] }).tables).toEqual([
      empty,
      empty,
      empty,
    ]);
  });

  it("keeps only whole enum labels and marks gaps on the list alone", () => {
    const values = Array.from({ length: 100 }, (_, i) => String(i));
    const columns = [
      { enum: { values } },
      { enum: { values: [...values, "extra"] } },
      { enum: { values: ["", false, {}, "x".repeat(513), " paid "] } },
      { enum: { values: "invalid" } },
      { enum: { values: [], incomplete: true } },
    ];
    const schema = sanitizeSchema({ tables: [{ columns }], complete: true });
    expect(schema.complete).toBe(true);
    expect(schema.tables[0].incomplete).toBeUndefined();
    expect(schema.tables[0].columns.map((c) => c.enum)).toEqual([
      { values },
      { values, incomplete: true },
      { values: ["", " paid "], incomplete: true },
      undefined,
      { values: [], incomplete: true },
    ]);
  });

  it("lists the values of one CHECK like enum labels, and never its text", async () => {
    expect(await loadPgParser()).toBe(true);
    const check = (values: string[]) =>
      `CHECK ((c = ANY (ARRAY[${values.map((v) => `'${v}'::text`).join(", ")}])))`;
    const many = Array.from({ length: 101 }, (_, i) => String(i));
    const short = check(["new", "paid"]);
    const range = "CHECK ((c > 0))";
    const checks = [
      { checks: [range, short, 7] },
      { checks: [check(many)] },
      { checks: [check(["a", "x".repeat(513)])] },
      { checks: [short, check(["paid", "sent"])] },
      { checks: [range] },
      { checks: "invalid" },
      { checks: [short], enum: { values: ["label"] } },
    ];
    const schema = sanitizeSchema({ tables: [{ columns: checks }], complete: true });
    expect(schema.complete).toBe(true);
    expect(schema.tables[0].columns.map((c) => c.enum)).toEqual([
      { values: ["new", "paid"] },
      { values: many.slice(0, 100), incomplete: true },
      { values: ["a"], incomplete: true },
      undefined,
      undefined,
      undefined,
      { values: ["label"] },
    ]);
    expect(JSON.stringify(schema)).not.toMatch(/check/i);
  });

  it("reads the host's silence about completeness as unknown", () => {
    expect(sanitizeSchema({ tables: [] }).complete).toBeNull();
    expect(sanitizeSchema({ tables: [], complete: true }).complete).toBe(true);
  });

  it("marks a table the host could not read or a cap cut, and the snapshot with it", () => {
    const wide = Array.from({ length: 1001 }, (_, i) => ({ name: `c${i}`, type: "int4" }));
    const snap = sanitizeSchema({
      complete: true,
      tables: [
        { schema: "public", name: "unread", columns: [], incomplete: true },
        { schema: "public", name: "wide", columns: wide },
        { schema: "public", name: "ok", columns: [{ name: "id", type: "int4" }] },
      ],
    });
    expect(snap.tables.map((t) => t.incomplete)).toEqual([true, true, undefined]);
    expect(snap.tables[1].columns).toHaveLength(1000);
    expect(snap.complete).toBe(false);
  });

  it("reports a snapshot cut at the table cap as incomplete", () => {
    const tables = Array.from({ length: 5001 }, (_, i) => ({ name: `t${i}`, columns: [] }));
    expect(sanitizeSchema({ complete: true, tables }).complete).toBe(false);
  });

  it("marks a table whose key list a cap cut, or whose name or type a length cap clipped", () => {
    const fks = Array.from({ length: 1001 }, () => ({
      column: "a",
      refTable: "b",
      refColumn: "c",
    }));
    const long = "x".repeat(513);
    const snap = sanitizeSchema({
      complete: true,
      tables: [
        { name: "keys", columns: [], foreignKeys: fks },
        { name: "typed", columns: [{ name: "status", type: `enum(${long})` }] },
        { name: long, columns: [] },
        { schema: long, name: "ok", columns: [] },
      ],
    });
    expect(snap.tables.map((t) => t.incomplete)).toEqual([true, true, true, true]);
    expect(snap.complete).toBe(false);
  });
});

describe("schemaPayload", () => {
  // Agents read this text. A name, an order or a value that changes here changes their contract.
  it("answers with exactly this text", () => {
    const schema = sanitizeSchema({
      complete: false,
      tables: [
        {
          schema: "public",
          name: "invoices",
          columns: [
            { name: "id", type: "integer", primaryKey: true, automatic: true },
            { name: "client_id", type: "integer", required: true },
          ],
          foreignKeys: [{ column: "client_id", refTable: "public.clients", refColumn: "id" }],
          incomplete: true,
        },
        { schema: "audit", name: "log" },
      ],
    });
    expect(JSON.stringify(schemaPayload(schema, conn, { tables: ["invoices", "ghost"] }))).toBe(
      '{"available":true,"connectionName":"prod","databaseType":"postgresql","databaseName":"ledger",' +
        '"defaultSchema":"public","capturedAt":5,"collectedAt":5,"complete":false,"tableCount":2,' +
        '"excludedSchemas":["pg_catalog","information_schema"],"matched":1,"mode":"detail","returned":1,' +
        '"hint":"1 requested table name(s) match no table in this snapshot, which may be incomplete. ' +
        'Names are exact and unqualified, so pass the schema separately.","tables":[{"schema":"public",' +
        '"name":"invoices","columns":[{"name":"id","type":"integer","primaryKey":true,"automatic":true},' +
        '{"name":"client_id","type":"integer","primaryKey":false,"required":true}],"foreignKeys":' +
        '[{"column":"client_id","refTable":"public.clients","refColumn":"id"}],"incomplete":true}]}',
    );
  });

  type Served = {
    mode: string;
    matched: number;
    returned: number;
    hint?: string;
    tables: { schema: string | null; name: string; columnCount?: number; incomplete?: true }[];
  };
  const table = (schema: string, name: string, columns = 1) => ({
    schema,
    name,
    columns: Array.from({ length: columns }, (_, i) => ({
      name: `column_${i}`,
      type: "character varying",
      primaryKey: false,
    })),
    foreignKeys: [],
  });
  const many: Schema = {
    complete: true,
    tables: [table("public", "users"), table("audit", "users"), table("public", "orders")],
  };
  const big: Schema = {
    complete: true,
    tables: Array.from({ length: 200 }, (_, i) => table("public", `table_${i}`, 20)),
  };
  const served = (schema: Schema, filter: SchemaFilter = {}) =>
    schemaPayload(schema, conn, filter) as Served;
  const names = (res: Served) => res.tables.map((t) => `${t.schema}.${t.name}`);

  it("matches table names exactly, across schemas unless one is given", () => {
    expect(names(served(many, { tables: ["users"] }))).toEqual(["public.users", "audit.users"]);
    expect(names(served(many, { schema: "audit", tables: ["users"] }))).toEqual(["audit.users"]);
    expect(names(served(many, { schema: "audit" }))).toEqual(["audit.users"]);
    expect(served(many, { tables: ["Users"] })).toMatchObject({ matched: 0, returned: 0 });
  });

  it("counts requested names it cannot find, hedged when the snapshot may be incomplete", () => {
    expect(served(many, { tables: ["users", "ghost"] }).hint).toContain(
      "1 requested table name(s) match no table in this snapshot.",
    );
    expect(served({ ...many, complete: null }, { tables: ["ghost"] }).hint).toContain(
      "may be incomplete",
    );
    expect(served(many, { tables: ["public.users"] }).hint).toContain("unqualified");
  });

  it("switches to an index of names and column counts when the whole schema does not fit", () => {
    const flagged = {
      ...big,
      tables: [{ ...big.tables[0], incomplete: true as const }, ...big.tables.slice(1)],
    };
    const res = served(flagged);
    expect(res).toMatchObject({ mode: "index", matched: 200, returned: 200 });
    expect(res.tables[0]).toEqual({
      schema: "public",
      name: "table_0",
      columnCount: 20,
      incomplete: true,
    });
    expect(res.hint).toContain("Call get_schema with tables");
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(40_000);
  });

  it("cuts an index that is itself too large on whole entries, and says so", () => {
    const huge = {
      ...big,
      tables: Array.from({ length: 3000 }, (_, i) => table("public", `a_long_table_name_${i}`)),
    };
    const res = served(huge);
    expect(res.mode).toBe("index");
    expect(res.returned).toBeGreaterThan(0);
    expect(res.returned).toBeLessThan(3000);
    expect(res.hint).toContain(`Only ${res.returned} of 3000 tables are listed`);
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(40_000);
  });

  it("keeps the same index and detailed tables when enum labels compete for space", () => {
    const tables = Array.from({ length: 300 }, (_, i) => table("public", `orders_${i}`, 20));
    for (const t of tables)
      t.columns[0] = { name: "status", type: "shop.state", primaryKey: false };
    const plain = { complete: true, tables };
    const state = { values: ["pending", "paid", "shipped", "cancelled", "refunded", "void"] };
    const labeled = sanitizeSchema({
      complete: true,
      tables: tables.map((t) => ({
        ...t,
        columns: t.columns.map((c, i) => (i ? c : { ...c, enum: state })),
      })),
    });
    expect(served(labeled)).toEqual(served(plain));
    expect(served(labeled)).toMatchObject({ mode: "index", returned: 300 });
    const filter = { tables: tables.slice(0, 100).map((t) => t.name) };
    const detail = served(labeled, filter);
    expect(names(detail)).toEqual(names(served(plain, filter)));
    expect(detail.hint).toContain("enum list(s) did not fit");
    expect(detail.tables[0]).toMatchObject({
      columns: expect.arrayContaining([expect.objectContaining({ enum: state })]),
    });
    expect(JSON.stringify(detail).length).toBeLessThanOrEqual(40_000);
    expect(served(labeled, { tables: ["orders_26"] }).tables[0]).toMatchObject({
      columns: expect.arrayContaining([expect.objectContaining({ enum: state })]),
    });
  });

  it("returns requested tables in detail up to the budget and counts the rest", () => {
    const filter = { tables: big.tables.slice(0, 100).map((t) => t.name) };
    const flagged = sanitizeSchema({
      complete: true,
      tables: big.tables.map((t) => ({
        ...t,
        columns: t.columns.map((c, i) => ({ ...c, required: i % 2 === 1, automatic: i === 0 })),
      })),
    });
    const baseline = sanitizeSchema({ ...big, complete: true });
    expect(served(flagged)).toEqual(served(baseline));
    const res = served(flagged, filter);
    expect([served(baseline, filter).returned, res.returned]).toEqual([27, 24]);
    expect(res.mode).toBe("detail");
    expect(res.returned).toBeGreaterThan(0);
    expect(res.returned).toBeLessThan(100);
    expect(res.hint).toContain(`${100 - res.returned} matched table(s) did not fit`);
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(40_000);
  });

  it("reports a table too wide for one response instead of truncating its columns", () => {
    const wide = { complete: true, tables: [table("public", "events", 1000)] };
    const res = served(wide, { tables: ["events"] });
    expect(res).toMatchObject({ mode: "detail", matched: 1, returned: 0, tables: [] });
    expect(res.hint).toContain("too large for get_schema");
  });

  it("keeps smaller requested tables when an earlier one does not fit", () => {
    const mixed = {
      complete: true,
      tables: [table("public", "events", 1000), table("public", "users")],
    };
    const res = served(mixed, { tables: ["events", "users"] });
    expect(names(res)).toEqual(["public.users"]);
    expect(res.hint).toContain("1 matched table(s) did not fit");
  });

  it("counts a name found only outside the requested schema as missing, once", () => {
    const res = served(many, { schema: "audit", tables: ["orders", "orders"] });
    expect(res).toMatchObject({ matched: 0, returned: 0 });
    expect(res.hint).toContain(
      "1 requested table name(s) match no table in the requested schema in this snapshot.",
    );
  });

  it("says so when the requested schema matches nothing, instead of an empty silent answer", () => {
    const res = served(many, { schema: "Public" });
    expect(res).toMatchObject({ matched: 0, returned: 0 });
    expect(res.hint).toContain("The requested schema matches no schema in this snapshot.");
  });

  it("points at the schema filter when one name matches in more schemas than fit", () => {
    const tenants = {
      complete: true,
      tables: Array.from({ length: 300 }, (_, i) => table(`tenant_${i}`, "users", 20)),
    };
    const res = served(tenants, { tables: ["users"] });
    expect(res.returned).toBeLessThan(300);
    expect(res.hint).toContain("narrow with schema when one name matches in several schemas");
  });
});
