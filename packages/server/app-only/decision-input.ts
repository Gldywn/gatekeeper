// Only database adapters can construct this after checking the whole statement.
export type ModelSql = string & { readonly __modelSql: unique symbol };

export type InputBudget<T> = {
  maxInput: number;
  measure: (input: T) => number;
};

// Check the entire set before allowing even the first independent question.
export function fits<T>(budget: InputBudget<T>, inputs: readonly T[]): boolean {
  return (
    Number.isSafeInteger(budget.maxInput) &&
    budget.maxInput > 0 &&
    inputs.length > 0 &&
    inputs.every((input) => {
      const size = budget.measure(input);
      return Number.isSafeInteger(size) && size > 0 && size <= budget.maxInput;
    })
  );
}
