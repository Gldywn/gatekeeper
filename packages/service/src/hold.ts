import { z } from "zod";

const CUSTOM_MODEL = /^[A-Za-z0-9._:@/-]{1,100}$/;

// Persist only diagnostics we own. Source names and provider/error text may contain literals.
const holdReasons = new Set([
  "Auto mode supports PostgreSQL only",
  "Query exceeds the automatic evaluation budget",
  "A parsed single read is required",
  "Unresolved SQL dependencies",
  "PostgreSQL catalog must come first in the search path",
  "Custom operators, functions or casts need manual review",
  "Sensitive input stays on this machine",
  "Sensitive source or alias",
  "Only SELECT is automatically supported",
  "Unsupported automatic SQL clause",
  "Use one explicit ordinary table for Auto mode",
  "Unresolved relation or join",
  "An explicit simple schema and table are required",
  "Sensitive or system schema",
  "Explicit source columns are required",
  "Unsupported projection",
  "Unsupported output alias",
  "Expressions, functions and JSON access need manual review",
  "Unresolved source column",
  "Unsupported LIMIT",
  "Automatic LIMIT must be between 1 and 1000",
  "Unsupported SQL representation",
  "Metadata unavailable",
  "Metadata query failed",
  "Metadata unavailable or relation unresolved",
  "Views, foreign tables, RLS and inherited relations need manual review",
  "Unresolved or unsupported source",
  "Evaluation timed out. Approve manually",
  "Invalid evaluator response or stale policy/model",
  "Evaluator uncertainty or stale policy/model",
  "Evaluator or metadata unavailable. Approve manually",
  "Evaluation cancelled or authority changed",
  "Connection or approval authority changed",
  "Execution stopped before SQL ran. Approval authority changed",
  "Schema changed. Enable Auto mode again after review",
  "Tab ownership changed",
  "Connection changed",
  "Pairing changed",
  "Auto mode disabled",
  "Auto mode disabled while evaluating",
  "Pairing lost",
  "Heavy query",
  // Reachable from the plugin's PostgreSQL analysis; fixed text, never a source name.
  "String escape semantics require manual review",
  // Sent only by plugins older than the native PostgreSQL parser, which may still be paired.
  "Mixed set operation precedence needs manual review",
  "Unresolved JSON path",
  "Named windows need manual review",
  "Unresolved cast",
  "System information needs manual review",
  "Custom function needs manual review",
  "Whole JSON or opaque output needs manual review",
  "Unresolved output type",
  "Unresolved ordering or grouping type",
  "Custom operator class needs manual review",
  "Custom cast needs manual review",
  "Function effects need manual review",
  "Unresolved function or operator",
  "Custom function or operator needs manual review",
  "Custom operator needs manual review",
  "System data needs manual review",
  "Cast target needs manual review",
  "Cast source needs manual review",
]);

export const autoHoldRecord = z
  .object({
    sent: z.boolean(),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .transform((reason) => {
        const diagnostic = reason.replace(/^Needs review:\s*/, "").split(":")[0];
        return holdReasons.has(diagnostic) ? diagnostic : "Automatic review required";
      }),
    // Why the evaluator gave no verdict, in the broker's own diagnostic terms, and the model
    // that was asked: never a provider's text. A malformed one reads as not recorded and leaves
    // the hold, and the decision it rides with, standing.
    failure: z
      .object({
        stage: z.enum(["timeout", "network", "http", "response", "input", "cancelled", "internal"]),
        status: z.number().int().min(100).max(599).optional(),
      })
      .strict()
      .optional()
      .catch(undefined),
    model: z.string().regex(CUSTOM_MODEL).optional().catch(undefined),
  })
  .strict();
