import { randomUUID } from "node:crypto";
import type { StoreContext } from "./db.js";
import { type SessionRow, toSessionMeta } from "./rows.js";
import type { SessionMeta } from "./types.js";

/** Record or refresh an agent session's identity (harness, project) for grouping. */
export function upsertSession(
  ctx: StoreContext,
  input: {
    sessionId: string;
    harness?: string | null;
    harnessVersion?: string | null;
    project?: string | null;
  },
): void {
  const now = ctx.now();
  ctx.db
    .prepare(
      `INSERT INTO sessions (session_id, harness, harness_version, project, created_at, last_seen, last_active, left_at)
         VALUES (@session_id, @harness, @harness_version, @project, @now, @now, @now, NULL)
         ON CONFLICT(session_id) DO UPDATE SET
           harness = COALESCE(excluded.harness, sessions.harness),
           harness_version = COALESCE(excluded.harness_version, sessions.harness_version),
           project = COALESCE(excluded.project, sessions.project),
           last_seen = excluded.last_seen,
           last_active = excluded.last_active,
           left_at = NULL`,
    )
    .run({
      session_id: input.sessionId,
      harness: input.harness ?? null,
      harness_version: input.harnessVersion ?? null,
      project: input.project ?? null,
      now,
    });
}

/** Presence ping: keep last_seen fresh while the agent's stream is open. */
export function heartbeatSession(ctx: StoreContext, sessionId: string): number {
  return ctx.db
    .prepare("UPDATE sessions SET last_seen = ? WHERE session_id = ?")
    .run(ctx.now(), sessionId).changes;
}

/** Record a clean disconnect so the roster shows the agent as gone at once. */
export function markSessionLeft(ctx: StoreContext, sessionId: string): void {
  ctx.db.prepare("UPDATE sessions SET left_at = ? WHERE session_id = ?").run(ctx.now(), sessionId);
}

/** An agent-set, session-level label shown in the roster (the task at hand). */
export function setSessionLabel(ctx: StoreContext, sessionId: string, label: string): void {
  const previous = getSession(ctx, sessionId)?.sessionLabel;
  if (previous === label) return;
  ctx.db
    .prepare("UPDATE sessions SET session_label = ? WHERE session_id = ?")
    .run(label, sessionId);
  // Only a rename can invalidate decisions already loaded into the window.
  if (previous) ctx.labelRevision = randomUUID();
}

export function getSession(ctx: StoreContext, sessionId: string): SessionMeta | null {
  const row = ctx.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as
    | SessionRow
    | undefined;
  return row ? toSessionMeta(row) : null;
}
