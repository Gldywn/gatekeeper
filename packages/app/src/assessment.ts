import { checkLoad, type Facts, planLoad, relKey } from "../../sql/src/load";
import { textSchema } from "../../sql/src/output";
import type { Columns } from "../../sql/src/schema";

export type TableFacts = {
  name: string;
  schema: string | null;
  columns: string[] | null;
  rows: number | null;
  rls: boolean;
  kind: "view" | "foreign" | null;
  indexes: { unique: boolean; columns: (string | null)[] }[] | null;
};

export function assessment(sql: string, tables: TableFacts[] | null | undefined) {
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
  const schema = textSchema(sql, engine, facts.size ? columns : undefined);
  const complete = plan.relations.every((r) => facts.has(relKey(r)));
  const loadResult = checkLoad(plan, complete ? facts : null);
  return { schema, loadResult };
}
