// Unit separator: header-safe (0x1F ≤ 0xFF, so fetch accepts it in a header value,
// unlike the glyph U+241F) and won't occur inside a name, engine, or database.
export const SCOPE_SEP = "\u001f";

// Name + engine + database, plain and never hashed, so same-named connections never share state.
// A host kind or profile adds two segments; without them a key keeps the bytes stored before.
// Kept byte-identical to server/src/connection.ts.
export function connectionScopeKey(c: {
  connectionName: string;
  databaseType: string;
  databaseName: string;
  hostKind?: string;
  profileId?: string;
}): string {
  const host = c.hostKind || c.profileId ? [c.hostKind ?? "", c.profileId ?? ""] : [];
  return [c.connectionName, c.databaseType, c.databaseName, ...host].join(SCOPE_SEP);
}
