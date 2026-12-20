// Only database adapters can construct this after checking the whole statement.
export type ModelSql = string & { readonly __modelSql: unique symbol };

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
