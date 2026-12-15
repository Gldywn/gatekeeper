import { createHash } from "node:crypto";
import { logAudit } from "../src/store/audit.js";
import {
  notifyDecision,
  OPEN_STATES,
  queueTransaction,
  type StoreContext,
} from "../src/store/db.js";
import { submit } from "../src/store/requests.js";
import { type GatekeeperRequest, StoreError } from "../src/store/types.js";

type Destination = { profileId: string; destinationRevision: string };
export type Profile = Destination & { name: string };

export function migrateTargets({ db }: StoreContext) {
  // Attribution must survive both session EOF and deletion of the registration.
  db.exec(`CREATE TABLE IF NOT EXISTS request_targets (
    request_id TEXT PRIMARY KEY REFERENCES requests(id),
    registration_id TEXT NOT NULL,
    target TEXT NOT NULL,
    profile_id TEXT,
    destination_revision TEXT,
    CHECK ((profile_id IS NULL) = (destination_revision IS NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_open_session ON requests(session_id, id)
    WHERE state IN ${OPEN_STATES};
  CREATE INDEX IF NOT EXISTS idx_session_decisions ON requests(session_id, decided_at)
    WHERE decided_at IS NOT NULL`);
}

export function pollSession(ctx: StoreContext, sessionId: string) {
  // Only open tickets count toward backpressure. Bound recent decisions separately
  // so even 2,000 fully escaped characters per intent fit the relay's 32 MiB frame.
  const limit = 200;
  const list = "SELECT id AS requestId, intent, state FROM requests WHERE session_id = ?";
  const open = ctx.db
    .prepare(`${list} AND state IN ${OPEN_STATES} ORDER BY created_at`)
    .all(sessionId);
  const recent = ctx.db
    .prepare(`${list} AND decided_at > ?
    ORDER BY decided_at DESC, rowid DESC LIMIT ?`)
    .all(sessionId, ctx.now() - ctx.resultTtl, limit + 1);
  return {
    results: open.concat(recent.slice(0, limit)),
    pending: open.length,
    ...(recent.length > limit && { truncated: true }),
  };
}

export function profileScope({ profileId, destinationRevision }: Destination) {
  return createHash("sha256")
    .update(JSON.stringify([profileId, destinationRevision]))
    .digest("hex");
}

function waiting(scope: string | null) {
  return `waiting:${scope ?? ""}`;
}

// Only the native peer fixture can release a match. No agent or control command
// can grant access. A late reply cannot move a cancelled or expired ticket.
export function decideTarget(
  ctx: StoreContext,
  id: string,
  registrationId: string,
  destination: Destination | null,
  allow: boolean,
) {
  const scope = destination && profileScope(destination);
  if (allow && !scope) return false;
  return queueTransaction(ctx, () => {
    const now = ctx.now();
    const result = ctx.db
      .prepare(`UPDATE requests
      SET connection = @connection, state = @state, decided_at = @decided, result_json = @result
      WHERE id = @id AND state = 'pending' AND expires_at > @now AND connection = @waiting
        AND EXISTS (SELECT 1 FROM request_targets WHERE request_id = @id
          AND registration_id = @registrationId AND profile_id IS @profileId
          AND destination_revision IS @revision)`)
      .run({
        id,
        now,
        registrationId,
        waiting: waiting(scope),
        profileId: destination?.profileId ?? null,
        revision: destination?.destinationRevision ?? null,
        connection: allow ? scope : waiting(scope),
        state: allow ? "pending" : "rejected",
        decided: allow ? null : now,
        result: allow ? null : JSON.stringify({ reason: "Database unavailable." }),
      });
    if (!result.changes) return false;
    if (!allow) {
      logAudit(ctx, {
        requestId: id,
        event: "rejected",
        fromState: "pending",
        toState: "rejected",
      });
      notifyDecision(ctx);
    }
    return true;
  });
}

function checkReplay(
  ctx: StoreContext,
  request: GatekeeperRequest,
  registrationId: string,
  target: string,
) {
  // Verify the original binding without consulting today's directory.
  const binding = ctx.db
    .prepare(`SELECT profile_id AS profileId, destination_revision AS destinationRevision
    FROM request_targets WHERE request_id = ? AND registration_id = ? AND target = ?`)
    .get(request.id, registrationId, target) as Destination | undefined;
  const scope = binding?.profileId ? profileScope(binding) : null;
  if (
    !binding ||
    (request.connection !== waiting(scope) && !(scope && request.connection === scope))
  )
    throw new StoreError("IDEMPOTENCY_MISMATCH", "Target mismatch.");
}

export function submitTargeted(
  ctx: StoreContext,
  registrationId: string,
  profiles: readonly Profile[],
  input: Parameters<typeof submit>[1] & { target: string },
) {
  return queueTransaction(ctx, () => {
    const { request, created } = submit(ctx, input);
    if (!created) {
      checkReplay(ctx, request, registrationId, input.target);
      return request;
    }

    const matches = profiles.filter((profile) => profile.name === input.target);
    const match = matches.length === 1 ? matches[0] : null;
    const scope = waiting(match && profileScope(match));
    const stamped = ctx.db
      .prepare("UPDATE requests SET connection = ? WHERE id = ?")
      .run(scope, request.id);
    const bound = ctx.db
      .prepare(`INSERT INTO request_targets
      (request_id, registration_id, target, profile_id, destination_revision) VALUES (?, ?, ?, ?, ?)`)
      .run(
        request.id,
        registrationId,
        input.target,
        match?.profileId ?? null,
        match?.destinationRevision ?? null,
      );
    if (!stamped.changes || !bound.changes) throw new Error();
    if (!match && !decideTarget(ctx, request.id, registrationId, null, false)) throw new Error();
    // Every new submission returns the reservation, even when already declined.
    return { ...request, connection: scope };
  });
}
