import type { AccessMode, ConnectionSnapshot } from "@gatekeeper/shared";

// Local alias so existing ConnectionMode call sites resolve; re-export the served snapshot
// (with capturedAt) as the single source of truth for this module's consumers.
export type ConnectionMode = AccessMode;
export type { ConnectionSnapshot };

// Unit separator: header-safe (0x1F ≤ 0xFF, unlike the glyph U+241F a browser
// fetch rejects) and won't occur inside a name, engine, or database.
export const SCOPE_SEP = "\u001f";

const HOST_KIND = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROFILE_ID = /^[\x21-\x7e]{1,128}$/;

// Name + engine + database, plain and never hashed, so same-named connections never share state.
// A host kind or profile adds two segments; without them a key keeps the bytes stored before.
// Kept byte-identical to packages/plugin/src/net/scope.ts.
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

// Refused rather than dropped: the host would claim under five segments while the server
// stamps three, an empty queue with no error.
export function scopeFieldsValid(input: Record<string, unknown>): boolean {
  const { hostKind, profileId } = input;
  return (
    (hostKind === undefined || (typeof hostKind === "string" && HOST_KIND.test(hostKind))) &&
    (profileId === undefined || (typeof profileId === "string" && PROFILE_ID.test(profileId)))
  );
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function mode(value: unknown): ConnectionMode {
  return value === "write" || value === "destructive" ? value : "read";
}

// The non-sensitive connection context the plugin shares with the agent. It
// never carries host, user, or credentials, and is informational only: any
// holder of the broker token can set it, so it must not drive authorization.
export function sanitizeConnection(
  input: Record<string, unknown>,
  capturedAt: number,
): ConnectionSnapshot {
  return {
    connectionName: str(input.connectionName),
    databaseType: str(input.databaseType),
    databaseName: str(input.databaseName),
    schema: input.schema == null ? null : str(input.schema),
    readOnly: input.readOnly === true,
    mode: mode(input.mode),
    ...(str(input.hostKind) ? { hostKind: str(input.hostKind) } : {}),
    ...(str(input.profileId) ? { profileId: str(input.profileId) } : {}),
    capturedAt,
  };
}
