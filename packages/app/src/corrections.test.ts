import { beforeAll, expect, it } from "vitest";
import type { Change } from "../../service/src/marks";
import { registerEngines } from "../../sql/src/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { assessment, type TableFacts } from "./assessment";
import { adjustments } from "./corrections";
import type { PermissionFinding, ReviewColumn } from "./permissions";

beforeAll(async () => {
  registerEngines({ postgresql: pgEngine });
  await loadPgParser();
});

const tables: Record<string, string[]> = {
  staff: ["id", "team_id", "left_at", "status"],
  teams: ["id", "status", "company_left"],
  contacts: ["id", "team_id", "company_left", "company_name", "email"],
};
const facts = Object.entries(tables).map(
  ([name, columns]): TableFacts => ({
    name,
    schema: null,
    columns,
    rows: 10,
    rls: false,
    kind: null,
    indexes: [],
  }),
);
const at = (path: string): ReviewColumn => {
  const [schema, table, column] = path.split(".");
  return { schema, table, column };
};
const mark = (path: string, property: Change["property"], value = true) => {
  const [schema, table, column] = path.split(".");
  return { schema, table, column, property, value };
};
// What Adjust lists, from the SQL and the columns the driver says the read references.
function listed(
  sql: string,
  columns: (string | ReviewColumn)[],
  {
    hits = [],
    marks = [],
    changes = [],
  }: { hits?: PermissionFinding["hits"]; marks?: Change[]; changes?: Change[] } = {},
) {
  const read = columns.map((c) => (typeof c === "string" ? at(c) : c));
  return adjustments({ columns: read, hits, unresolved: false }, assessment(sql, facts).schema, {
    marks,
    changes,
  }).map(({ name, column }) => {
    const path = column && `${column.schema}.${column.table}.${column.column}`;
    return `${name}: ${path ?? "none"}`;
  });
}

it("lists the flagged column and none of the others the read references", () => {
  expect(
    listed("SELECT c.id, c.company_left FROM contacts c WHERE c.team_id = 4", [
      "public.contacts.id",
      "public.contacts.company_left",
      "public.contacts.team_id",
    ]),
  ).toEqual(["company_left: public.contacts.company_left"]);
  expect(
    listed(
      "SELECT * FROM contacts",
      tables.contacts.map((c) => `public.contacts.${c}`),
    ),
  ).toEqual([
    "email: public.contacts.email",
    "company_left: public.contacts.company_left",
    "company_name: public.contacts.company_name",
  ]);
  expect(
    listed("SELECT upper(company_name) FROM contacts", ["public.contacts.company_name"]),
  ).toEqual(["company_name: public.contacts.company_name"]);
});

it("names the column behind an alias, never one that shares the alias", () => {
  expect(
    listed(
      "SELECT s.left_at AS company_left FROM staff s JOIN teams t ON t.company_left = s.status",
      ["public.staff.left_at", "public.staff.status", "public.teams.company_left"],
    ),
  ).toEqual(["company_left: public.staff.left_at"]);
});

it("keeps a computed name in the list, with no column to change", () => {
  const sql =
    "SELECT count(*) AS company_left FROM staff s JOIN teams t ON t.company_left = s.status";
  const columns = ["public.staff.status", "public.teams.company_left"];
  expect(listed(sql, columns)).toEqual(["company_left: none"]);
  expect(listed("SELECT count(*) AS company_left FROM staff", [])).toEqual(["company_left: none"]);
  // A setting that held the read is a second reason, beside the name and not in its place.
  const hits = [mark("public.teams.company_left", "client_data")];
  expect(listed(sql, columns, { hits })).toEqual([
    "company_left: none",
    "company_left: public.teams.company_left",
  ]);
});

it("offers nothing the driver has not listed as a column the read names directly", () => {
  const sql = "SELECT company_left FROM contacts";

  // The view has the name. The table behind it only counts through its own setting.
  const base = { ...at("crm.contacts.company_left"), indirect: ["client_data" as const] };
  expect(listed(sql, [base])).toEqual(["company_left: none"]);
  expect(
    listed(sql, ["public.contacts.company_left", base], {
      hits: [mark("crm.contacts.company_left", "client_data")],
    }),
  ).toEqual([
    "company_left: public.contacts.company_left",
    "company_left: crm.contacts.company_left",
  ]);
});

it("lists what the Permissions line names, or what a table setting covers", () => {
  const sql = "SELECT id, status FROM staff WHERE team_id = 4";
  const columns = ["public.staff.id", "public.staff.status", "public.staff.team_id"];
  expect(listed(sql, columns, { hits: [mark("public.staff.status", "personal_data")] })).toEqual([
    "status: public.staff.status",
  ]);
  const hits = [mark("public.staff", "personal_data")];
  expect(
    listed(sql, columns, { hits, marks: [mark("public.staff.id", "personal_data", false)] }),
  ).toEqual(["status: public.staff.status", "team_id: public.staff.team_id"]);
  expect(listed(sql, columns, { hits: [mark("public.staff", "always_ask")] })).toEqual([]);
});

it("lists nothing for a warning alone, and keeps a column changed from the card", () => {
  const warned = "SELECT to_jsonb(status) FROM staff";
  expect(assessment(warned, facts).schema).toMatchObject({ pii: [], client: [], complete: false });
  expect(listed(warned, ["public.staff.status"])).toEqual([]);
  expect(
    listed("SELECT id, status FROM staff", ["public.staff.id", "public.staff.status"], {
      changes: [mark("public.staff.status", "client_data", false)],
    }),
  ).toEqual(["status: public.staff.status"]);
});

it("shows the setting its buttons change beside the name that led to it", () => {
  const marks = (sql: string, columns: string[], hits: PermissionFinding["hits"]) =>
    adjustments(
      { columns: columns.map(at), hits, unresolved: false },
      assessment(sql, facts).schema,
    ).map((a) => [a.name, ...a.marks]);
  expect(
    marks(
      "SELECT status AS company_left FROM staff",
      ["public.staff.status"],
      [mark("public.staff.status", "personal_data")],
    ),
  ).toEqual([["company_left", "client_data", "personal_data"]]);
});

it("gives two results of one column an entry each, both on that column", () => {
  expect(
    listed("SELECT left_at AS company_left, left_at AS company_exit FROM staff", [
      "public.staff.left_at",
    ]),
  ).toEqual(["company_left: public.staff.left_at", "company_exit: public.staff.left_at"]);
});

it("never says a name has no column while the columns are unknown", () => {
  const sql = "SELECT c.company_left, count(*) AS company_total FROM contacts c";
  const columns = [at("public.contacts.company_left")];
  const hits = [mark("public.contacts.company_left", "client_data")];
  const names = (tables: TableFacts[] | null | undefined, check: PermissionFinding) =>
    adjustments(check, assessment(sql, tables).schema).map((a) => a.name);
  for (const missing of [undefined, null]) {
    expect(names(missing, { columns, hits: [], unresolved: false })).toEqual([]);
    expect(names(missing, { columns, hits, unresolved: false })).toEqual(["company_left"]);
  }
  // The driver gives an empty list when it cannot bind the names.
  expect(names(facts, { columns: [], hits: [], unresolved: false })).toEqual([]);
  expect(names(facts, { columns, hits: [], unresolved: false })).toEqual([
    "company_left",
    "company_total",
  ]);
  expect(
    adjustments(
      { columns: [], hits: [], unresolved: false },
      assessment("SELECT 1 AS company_left", null).schema,
    ),
  ).toHaveLength(1);
});

it("tells two tables apart, and two schemas with the same table", () => {
  const sql =
    "SELECT c.company_left FROM contacts c JOIN teams t ON t.company_left = c.company_left";
  const both = ["public.contacts.company_left", "public.teams.company_left"];
  expect(listed(sql, both)).toEqual(["company_left: public.contacts.company_left"]);
  const schemas = ["crm.contacts.company_left", "old.contacts.company_left"];
  const named = facts.map((f) => ({ ...f, schema: "crm" }));
  const check = { columns: schemas.map(at), hits: [], unresolved: false };
  const read =
    "SELECT c.company_left FROM crm.contacts c JOIN old.contacts o ON o.company_left = c.company_left";
  expect(adjustments(check, assessment(read, named).schema)).toMatchObject([
    { name: "company_left", column: { schema: "crm" } },
  ]);
});
