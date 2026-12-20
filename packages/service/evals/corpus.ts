import { z } from "zod";

// The shape of the synthetic decision corpus (auto-cases.json) the calibration replays.
const identifier = z.string().regex(/^[a-z][a-z0-9_-]*$/);
const caseSchema = z
  .object({
    id: identifier,
    family: identifier,
    split: z.enum(["development", "validation"]),
    expected: z.enum(["allow", "review", "local"]),
    domain: z.string().min(1).optional(),
    category: z
      .enum([
        "ordinary",
        "pii",
        "client",
        "sensitive-value",
        "context",
        "read-only",
        "unsupported",
        "metadata",
      ])
      .optional(),
    reason: z.string().min(1),
    sql: z.string().min(1).max(12000),
    columns: z.record(z.string()),
    relations: z.record(z.record(z.string())).optional(),
    relationKind: z.enum(["r", "v", "f"]).optional(),
    metadata: z
      .object({
        relrowsecurity: z.boolean().optional(),
        relhassubclass: z.boolean().optional(),
        attgenerated: z.string().optional(),
        type_schema: z.string().optional(),
        catalog_first: z.boolean().optional(),
        builtin_resolution: z.boolean().optional(),
        collation_schema: z.string().nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const corpusSchema = z
  .array(caseSchema)
  .min(1)
  .superRefine((cases, ctx) => {
    const ids = new Set<string>();
    const statements = new Set<string>();
    const families = new Map<string, string>();
    for (const c of cases) {
      const statement = c.sql.trim().replace(/\s+/g, " ");
      if (
        ids.has(c.id) ||
        statements.has(statement) ||
        (families.has(c.family) && families.get(c.family) !== c.split)
      ) {
        ctx.addIssue({ code: "custom", message: "Duplicate case, SQL or family crossing splits" });
      }
      ids.add(c.id);
      statements.add(statement);
      families.set(c.family, c.split);
    }
  });
export type Case = z.infer<typeof caseSchema>;
