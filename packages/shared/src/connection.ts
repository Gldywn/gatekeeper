// Match the complete string. Parentheses are also legal in a saved name.
export function connectionLabel(name: string, tag?: string | null, readOnly?: boolean) {
  const suffix = [tag, readOnly !== false && "read-only"].filter(Boolean);
  return suffix.length ? `${name} (${suffix.join(", ")})` : name;
}
