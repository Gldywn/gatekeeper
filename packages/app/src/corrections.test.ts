import { beforeAll, expect, it } from "vitest";
import type { Change, DataProperty } from "../../service/src/marks";
import { registerEngines } from "../../sql/src/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { assessment, type TableFacts } from "./assessment";
import { flagged } from "./corrections";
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
    known = facts,
  }: {
    hits?: PermissionFinding["hits"];
    marks?: Change[];
    changes?: Change[];
    known?: TableFacts[] | null;
  } = {},
) {
  const read = columns.map((c) => (typeof c === "string" ? at(c) : c));
  const { schema } = assessment(sql, known);
  return flagged({ columns: read, hits, unresolved: false }, schema, { marks, changes }).map(
    ({ column: c, reasons }) => `${c.schema}.${c.table}.${c.column}: ${reasons.join(", ")}`,
  );
}

it("lists the flagged columns and none of the others the read references", () => {
  const columns = tables.contacts.map((c) => `public.contacts.${c}`);
  const company = "public.contacts.company_left: client_data";
  expect(listed("SELECT id, company_left FROM contacts WHERE team_id = 4", columns)).toEqual([
    company,
  ]);
  expect(listed("SELECT * FROM contacts", columns)).toEqual([
    company,
    "public.contacts.company_name: client_data",
    "public.contacts.email: personal_data",
  ]);
  expect(listed("SELECT company_left AS status FROM contacts", columns)).toEqual([company]);
  expect(listed("SELECT upper(company_name) AS x FROM contacts", columns)).toEqual([
    "public.contacts.company_name: client_data",
  ]);
});

it("never takes an alias or a namesake for the column", () => {
  const columns = ["public.staff.left_at", "public.staff.status", "public.teams.company_left"];
  const join = "FROM staff s JOIN teams t ON t.company_left = s.status";
  expect(listed(`SELECT s.left_at AS company_left ${join}`, columns)).toEqual([]);
  expect(listed(`SELECT count(*) AS company_left ${join}`, columns)).toEqual([]);
  // The computed name is flagged, and the real column is only in the filter.
  expect(
    listed(
      "SELECT company_name, count(*) AS company_left FROM contacts WHERE company_left IS NOT NULL GROUP BY 1",
      ["public.contacts.company_name", "public.contacts.company_left"],
    ),
  ).toEqual(["public.contacts.company_name: client_data"]);
  const both = ["public.contacts.company_left", "public.teams.company_left"];
  expect(
    listed("SELECT c.company_left FROM contacts c JOIN teams t USING (id, company_left)", both),
  ).toEqual(["public.contacts.company_left: client_data"]);
  expect(
    listed(
      "SELECT c.company_left FROM crm.contacts c JOIN old.contacts o ON o.company_left = c.company_left",
      ["crm.contacts.company_left", "old.contacts.company_left"],
      { known: facts.map((f) => ({ ...f, schema: "crm" })) },
    ),
  ).toEqual(["crm.contacts.company_left: client_data"]);
});

it("lists nothing while the columns are unknown, except for a setting", () => {
  const sql = "SELECT company_left FROM contacts";
  const columns = ["public.contacts.company_left"];
  const hits = [mark("public.contacts.company_left", "client_data")];
  expect(listed(sql, columns, { known: null })).toEqual([]);
  expect(listed(sql, columns, { known: null, hits })).toEqual([
    "public.contacts.company_left: client_data",
  ]);
  expect(listed(sql, [])).toEqual([]);
});

it("lists a table behind a view only for its own setting", () => {
  const base = { ...at("crm.contacts.company_left"), indirect: ["client_data" as const] };
  const columns = ["public.contacts.company_left", base];
  const own = "public.contacts.company_left: client_data";
  expect(listed("SELECT company_left FROM contacts", columns)).toEqual([own]);
  expect(
    listed("SELECT company_left FROM contacts", columns, {
      hits: [mark("crm.contacts.company_left", "client_data")],
    }),
  ).toEqual([own, "crm.contacts.company_left: client_data"]);
});

it("lists what the Permissions line names, or what a table setting covers", () => {
  const sql = "SELECT id, status FROM staff WHERE team_id = 4";
  const columns = ["public.staff.id", "public.staff.status", "public.staff.team_id"];
  expect(listed(sql, columns, { hits: [mark("public.staff.status", "personal_data")] })).toEqual([
    "public.staff.status: personal_data",
  ]);
  const hits = [mark("public.staff", "personal_data")];
  expect(
    listed(sql, columns, { hits, marks: [mark("public.staff.id", "personal_data", false)] }),
  ).toEqual(["public.staff.status: personal_data", "public.staff.team_id: personal_data"]);
  expect(listed(sql, columns, { hits: [mark("public.staff", "always_ask")] })).toEqual([]);
});

it("keeps a setting or a change on its own table", () => {
  const sql = "SELECT s.status, t.status FROM staff s JOIN teams t USING (id)";
  const columns = ["public.staff.status", "public.teams.status"];
  const own = [mark("public.teams.status", "client_data")];
  expect(listed(sql, columns, { hits: own })).toEqual(["public.teams.status: client_data"]);
  expect(listed(sql, columns, { changes: own })).toEqual(["public.teams.status: client_data"]);
});

it("gives every reason a column is there for", () => {
  expect(
    listed("SELECT company_left FROM contacts", ["public.contacts.company_left"], {
      hits: [mark("public.contacts.company_left", "personal_data")],
    }),
  ).toEqual(["public.contacts.company_left: personal_data, client_data"]);
});

it("lists nothing for a warning alone, and keeps a column changed from the card", () => {
  const warned = "SELECT to_jsonb(status) FROM staff";
  expect(assessment(warned, facts).schema).toMatchObject({ pii: [], client: [], complete: false });
  expect(listed(warned, ["public.staff.status"])).toEqual([]);
  expect(
    listed("SELECT id, status FROM staff", ["public.staff.id", "public.staff.status"], {
      changes: [mark("public.staff.status", "client_data", false)],
    }),
  ).toEqual(["public.staff.status: client_data"]);
});

it("drops a name from the alert only when all it stands for is an excluded column", () => {
  const left = {
    ...at("public.contacts.company_left"),
    property: "client_data" as DataProperty,
  };
  const own = facts.map((f) => ({ ...f, schema: "public" }));
  const alert = (sql: string, excluded = [left], known: TableFacts[] | null = facts) => {
    const check = { hits: [], unresolved: false, excluded };
    const { schema } = assessment(sql, known, check as PermissionFinding);
    return [...(schema?.pii ?? []), ...(schema?.client ?? [])];
  };
  expect(alert("SELECT company_left FROM contacts")).toEqual([]);
  expect(alert("SELECT company_left AS x, upper(company_left) FROM contacts")).toEqual([]);
  expect(alert("SELECT company_left FROM public.contacts", [left], own)).toEqual([]);
  expect(alert("SELECT company_left, company_name, email FROM contacts")).toEqual([
    "email",
    "company_name",
  ]);
  // The other kind of data is another choice.
  expect(
    alert("SELECT company_left FROM contacts", [{ ...left, property: "personal_data" }]),
  ).toEqual(["company_left"]);
  // Another table, a computed value or a JSON key with the same name keeps the alert.
  for (const sql of [
    "SELECT company_left FROM teams",
    "SELECT company_left FROM crm.contacts",
    "SELECT c.company_left, t.company_left FROM contacts c JOIN teams t ON true",
    "SELECT company_left, count(*) AS company_left FROM contacts GROUP BY 1",
    "SELECT company_left, status->>'company_left' FROM contacts JOIN staff ON true",
    "SELECT coalesce(company_left, status) FROM contacts JOIN staff ON true",
    "SELECT company_left FROM contacts JOIN teams USING (company_left)",
  ])
    expect(alert(sql), sql).toEqual(["company_left"]);
  // Without the columns of the tables nothing is sure.
  expect(alert("SELECT * FROM contacts, teams", [left], null)).toEqual([]);
  expect(alert("SELECT * FROM contacts, teams")).toContain("company_left");
});

it("lists the namesake that is still open, not the column a person excluded", () => {
  const no = { ...at("public.contacts.company_left"), property: "client_data" as const };
  const { schema } = assessment(
    "SELECT c.company_left, t.company_left FROM contacts c JOIN teams t ON true",
    facts,
  );
  const columns = [at("public.contacts.company_left"), at("public.teams.company_left")];
  const found = flagged({ columns, hits: [], unresolved: false, excluded: [no] }, schema);
  expect(found.map((f) => f.column.table)).toEqual(["teams"]);
});
