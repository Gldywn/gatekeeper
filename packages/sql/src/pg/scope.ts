import { Incomplete } from "../load-plan.js";

export type Node = Record<string, unknown>;

export function node(value: unknown): value is Node {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// A wrapped node, { Kind: body }, as its kind and body.
export function only(value: unknown): [string, Node] | null {
  if (!node(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && node(value[keys[0]]) ? [keys[0], value[keys[0]] as Node] : null;
}

export function strings(value: unknown): string[] {
  return list(value).flatMap((item) =>
    node(item) && node(item.String) && typeof item.String.sval === "string"
      ? [item.String.sval]
      : [],
  );
}

// Without RECURSIVE a body sees only earlier names. With it every body sees them all.
export function withScope<T>(
  clause: unknown,
  outer: Map<string, T>,
  placeholder: T,
  visit: (cte: Node, scope: Map<string, T>, recursive: boolean) => T,
) {
  if (!node(clause)) return outer;
  const scope = new Map(outer);
  const items = list(clause.ctes).map((item) => {
    const cte = node(item) && node(item.CommonTableExpr) ? item.CommonTableExpr : null;
    if (!cte || typeof cte.ctename !== "string") throw new Incomplete();
    return { name: cte.ctename, cte };
  });
  const recursive = clause.recursive === true;
  if (recursive) for (const { name } of items) scope.set(name, placeholder);
  for (const { name, cte } of items) scope.set(name, visit(cte, scope, recursive));
  return scope;
}
