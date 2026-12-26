import { plainPg } from "../../sql/src/pg/output.js";
import { scanPg } from "../../sql/src/pg/parse.js";

// Only database adapters can construct this after checking the whole statement.
export type ModelSql = string & { readonly __modelSql: unique symbol };

// Only names already visible in the masked copy can cross the same boundary again.
export function plainInput(sql: ModelSql): ModelSql | null {
  const plain = plainPg(sql);
  if (!plain) return null;
  const names = (text: string) => {
    const tokens = scanPg(text);
    if (!tokens) throw Error();
    return tokens.flatMap(({ t, v }) => {
      if (t === "name") return [v.slice(1, -1).replaceAll('""', '"')];
      if (t === "word" && !/^\$\d+$/.test(v)) return [v.replace(/[A-Z]/g, (c) => c.toLowerCase())];
      return [];
    });
  };
  const allowed = new Set(["select", "from", ...names(sql)]);
  if (!names(plain).every((name) => allowed.has(name))) throw Error();
  return plain as ModelSql;
}

export type InputBudget<T> = {
  maxInput: number;
  measure: (input: T, signal: AbortSignal) => number | Promise<number>;
};

// Check the entire set before allowing even the first independent question.
export async function fits<T>(
  budget: InputBudget<T>,
  inputs: readonly T[],
  signal = AbortSignal.timeout(12_000),
) {
  if (!Number.isSafeInteger(budget.maxInput) || budget.maxInput <= 0 || !inputs.length)
    return false;
  for (const input of inputs) {
    signal.throwIfAborted();
    const size = await budget.measure(input, signal);
    if (!Number.isSafeInteger(size) || size <= 0 || size > budget.maxInput) return false;
  }
  return true;
}
