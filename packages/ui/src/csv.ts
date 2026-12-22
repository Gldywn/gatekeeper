// RFC 4180 field: double internal quotes and wrap when the value carries a comma,
// quote, or newline. Always data-preserving, so safe on every cell.
export function csvQuote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// Some spreadsheets split on semicolons and strip leading whitespace before
// interpreting formulas. Only guard text cells so a number like -5 stays numeric.
export function csvFormulaGuard(value: string): string {
  return value.replace(/(^|;)(?=["\s]*[=+\-@]|[\t\r])/g, "$1'");
}
