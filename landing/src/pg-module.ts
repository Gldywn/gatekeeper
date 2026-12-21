import type { Statement } from "./demo-sql";

// The window calls the same parser entry points as on the desktop. An unrecorded
// statement must follow the app's normal unreadable-SQL path.
export const wasmBytes = undefined;
let statements: Map<string, Statement>;

export function loadModule() {
  statements = new Map(JSON.parse(document.getElementById("demo-sql")!.textContent!));
}

export function parseSync(sql: string) {
  const tree = statements.get(sql)?.tree;
  if (!tree) throw Error("Unknown demo SQL");
  return tree;
}

export function scanSync(sql: string) {
  const tokens = statements.get(sql)?.tokens;
  if (!tokens) throw Error("Unknown demo SQL");
  return { tokens };
}
