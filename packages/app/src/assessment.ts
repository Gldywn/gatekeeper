import { checkLoad, type Facts, planLoad, relKey } from "../../plugin/src/sql/load";
import { analyzeOutput, outputSchema, textSchema } from "../../plugin/src/sql/output";
import type { Settings } from "./settings";

export type TableFacts = {
  name: string;
  schema: string | null;
  columns: string[] | null;
  rows: number | null;
  rls: boolean;
  kind: "view" | "foreign" | null;
  indexes: { unique: boolean; columns: (string | null)[] }[] | null;
};

export function assessment(
  sql: string,
  tables: TableFacts[] | null | undefined,
  settings: Settings,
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
  const traced = textSchema(sql, engine);
  const schema =
    !traced || !facts.size
      ? traced
      : outputSchema(
          traced.tables,
          analyzeOutput(
            sql,
            engine,
            (ref) => facts.get(relKey({ schema: ref.schema, table: ref.name }))?.columns ?? null,
          ),
        );
  if (schema) {
    if (!settings.piiFlagging) schema.pii = [];
    if (!settings.clientFlagging) schema.client = [];
  }
  const complete = plan.relations.every((r) => facts.has(relKey(r)));
  const loadResult = checkLoad(
    plan,
    complete ? facts : tables === undefined ? "pending" : "unavailable",
  );
  return { schema, loadResult };
}
