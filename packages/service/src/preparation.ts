import { randomUUID } from "node:crypto";
import type { StoreContext } from "./store/db.js";
import { StoreError } from "./store/types.js";

export const changed =
  "The database or access changed. Call get_connection_info and verify the database before preparing a new request. Never retry old SQL with a new reference.";

export class StaleDatabase extends Error {}

// Retain the notice across lost replies. Only a client presenting a fresh reference
// proves that it received the new context. A reference never grants access.
export function issueReference({ db }: StoreContext, session: string, generation: string) {
  const ref = db
    .prepare(`UPDATE session_targets SET reference=coalesce(reference,?)
    WHERE session_id=? AND generation=? RETURNING reference`)
    .pluck()
    .get(randomUUID(), session, generation);
  if (!ref) throw Error();
  return ref;
}

export function verifyReference(
  { db }: StoreContext,
  session: string,
  registration: string,
  target: string,
  ref: string | undefined,
  key?: string,
) {
  const bound = db
    .prepare(`SELECT g.profile_id,g.generation FROM session_targets t JOIN current_grants g USING(generation)
    JOIN targets p USING(profile_id,destination_revision)
    WHERE g.channel='relay' AND g.allowed AND g.registration_id=? AND g.label=? AND t.session_id=? AND t.reference=?`)
    .get(registration, target, session, ref ?? null) as
    | { profile_id: string; generation: string }
    | undefined;
  if (!bound) throw new StaleDatabase();
  if (
    key &&
    db
      .prepare(`SELECT 1 FROM requests r WHERE r.session_id=? AND r.idempotency_key=?
    AND NOT EXISTS (SELECT 1 FROM current_targets c JOIN preparations a USING(request_id)
      WHERE c.request_id=r.id AND c.generation=? AND a.reference=?)`)
      .get(session, key, bound.generation, ref ?? null)
  )
    throw new StoreError("IDEMPOTENCY_MISMATCH", "Target mismatch.");
  db.prepare("DELETE FROM database_notices WHERE session_id=? AND profile_id=?").run(
    session,
    bound.profile_id,
  );
}
