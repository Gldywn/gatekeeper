import { z } from "zod";
import { PREVIEW_LIMIT } from "../../plugin/src/sql/load-plan.js";
import { analyzePg } from "../../plugin/src/sql/pg/inspect.js";
import { readPg } from "../../plugin/src/sql/pg/parse.js";
import { clientColumns, piiColumns } from "../../plugin/src/sql/schema.js";

const name = z.object({ String: z.object({ sval: z.string() }) });
const column = z.object({ ColumnRef: z.object({ fields: z.array(name).min(1).max(2) }) });
const source = z.object({
  RangeVar: z
    .object({
      schemaname: z.string(),
      relname: z.string(),
      alias: z.object({ aliasname: z.string() }).strict().optional(),
      inh: z.boolean().optional(),
      relpersistence: z.literal("p"),
      location: z.number(),
    })
    .strict(),
});
const equality = z.object({
  A_Expr: z
    .object({
      kind: z.literal("AEXPR_OP"),
      name: z.tuple([name.refine((x) => x.String.sval === "=")]),
      lexpr: column,
      rexpr: z.object({ A_Const: z.object({ ival: z.object({}) }) }),
      location: z.number(),
    })
    .strict(),
});
const statement = z
  .object({
    targetList: z
      .array(
        z.object({
          ResTarget: z
            .object({ val: column, name: z.string().optional(), location: z.number() })
            .strict(),
        }),
      )
      .min(1),
    fromClause: z.tuple([source]),
    whereClause: equality.optional(),
    limitCount: z
      .object({
        A_Const: z.object({
          ival: z.object({ ival: z.number().int().nonnegative().max(PREVIEW_LIMIT).optional() }),
        }),
      })
      .optional(),
    limitOption: z.enum(["LIMIT_OPTION_DEFAULT", "LIMIT_OPTION_COUNT"]),
    op: z.literal("SETOP_NONE"),
  })
  .strict();
const relation = z.object({
  schema: z.string().nullable(),
  name: z.string(),
  columns: z.array(z.string()),
});
const catalog = z.tuple([
  relation.extend({
    plain: z.literal(true),
    indexes: z
      .array(
        z.object({
          unique: z.boolean(),
          integerLookup: z.boolean().optional(),
          columns: z.array(z.string().nullable()),
        }),
      )
      .nullable(),
  }),
]);

// A misspelled literal such as status = "active" parses as a column. Keep
// unknown names local even when the person asks for manual suggestions.
export function knownPostgresNames(sql: string, facts: unknown): boolean {
  try {
    const read = analyzePg(sql);
    if (!read) return false;
    const tables = z.array(relation).parse(facts ?? []);
    if (tables.length !== read.tables.length) return false;
    const fields = new Set<string>();
    for (const { schema, name } of read.tables) {
      const source = tables.find((t) => t.schema === schema && t.name === name);
      if (!source) return false;
      for (const field of source.columns) fields.add(field);
    }
    return read.columns.every((name) => fields.has(name));
  } catch {
    return false;
  }
}

// Auto mode needs a bound on the rows returned even though the model cannot
// see LIMIT values. Only direct fields of one verified base table qualify.
// Everything else, including expressions with unknown effects, stays manual.
export function eligiblePostgres(sql: string, facts: unknown): boolean {
  try {
    const read = readPg(sql);
    if (!read || read === "ambiguous" || read.tree.stmts?.length !== 1) return false;
    const stmt = read.tree.stmts[0].stmt;
    if (!stmt || !("SelectStmt" in stmt)) return false;
    const query = statement.parse(stmt.SelectStmt);
    const table = query.fromClause[0].RangeVar;
    const [info] = catalog.parse(facts);
    if (table.schemaname !== info.schema || table.relname !== info.name) return false;
    const names: string[] = [];
    const field = (node: z.infer<typeof column>) => {
      const fields = node.ColumnRef.fields.map((f) => f.String.sval);
      const col = fields.at(-1)!;
      if (
        (fields.length === 2 && fields[0] !== (table.alias?.aliasname ?? table.relname)) ||
        !info.columns.includes(col)
      )
        throw Error();
      names.push(col);
      return col;
    };
    for (const { ResTarget } of query.targetList) {
      field(ResTarget.val);
      if (ResTarget.name) names.push(ResTarget.name);
    }
    const key = query.whereClause && field(query.whereClause.A_Expr.lexpr);
    if (piiColumns(names).length || clientColumns(names).length) return false;
    if (key)
      return (
        info.indexes?.some(
          (i) => i.unique && i.integerLookup && i.columns.length === 1 && i.columns[0] === key,
        ) === true
      );
    return query.limitCount !== undefined;
  } catch {
    return false;
  }
}
