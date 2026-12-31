import type { DataProperty } from "../../service/src/marks";
import { checkLoad, type Facts, planLoad, relKey } from "../../sql/src/load";
import { textSchema } from "../../sql/src/output";
import type { Columns, SchemaContext } from "../../sql/src/schema";
import type { PermissionFinding } from "./permissions";

export type TableFacts = {
  name: string;
  schema: string | null;
  columns: string[] | null;
  rows: number | null;
  rls: boolean;
  kind: "view" | "foreign" | null;
  indexes: { unique: boolean; columns: (string | null)[] }[] | null;
};

// A name leaves the Columns alert only when every value it stands for comes from a column a person
// excluded from that kind of data. The driver leaves out of `excluded` a column that another table
// of the same name also has in this read.
function withoutExcluded(schema: SchemaContext, excluded: PermissionFinding["excluded"] = []) {
  const open = (names: string[], property: DataProperty) =>
    names.filter((name) => {
      const from = schema.sources?.filter((s) => s.column === name) ?? [];
      const settled = from.every((s) =>
        excluded.some(
          (e) =>
            e.property === property &&
            e.column === name &&
            e.table === s.table &&
            e.schema === (s.schema ?? e.schema),
        ),
      );
      return !(from.length && settled && schema.own?.includes(name));
    });
  return {
    ...schema,
    pii: open(schema.pii, "personal_data"),
    client: open(schema.client, "client_data"),
  };
}

export function assessment(
  sql: string,
  tables: TableFacts[] | null | undefined,
  check?: PermissionFinding,
) {
  const engine = "postgresql";
  const plan = planLoad(sql, engine);
  const facts: Facts = new Map();
  for (const table of tables ?? []) {
    const indexes = table.indexes ?? [];
    const columns = indexes.some((i) => i.columns.includes(null))
      ? null
      : indexes.map((i) => i.columns as string[]);
    facts.set(relKey({ schema: table.schema, table: table.name }), {
      columns: table.columns,
      rows: table.rows,
      rls: table.rls,
      kind: table.kind ?? undefined,
      indexed: columns && new Set(columns.flat()),
      leading: columns && new Set(columns.map((names) => names[0])),
      unique: columns?.filter((_, i) => indexes[i].unique) ?? null,
    });
  }
  const columns: Columns = (ref) =>
    facts.get(relKey({ schema: ref.schema, table: ref.name }))?.columns ?? null;
  const named = textSchema(sql, engine, facts.size ? columns : undefined);
  const schema = named && withoutExcluded(named, check?.excluded);
  const complete = plan.relations.every((r) => facts.has(relKey(r)));
  const loadResult = checkLoad(plan, complete ? facts : null);
  return { schema, loadResult };
}
