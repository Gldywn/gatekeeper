import { stampAuto } from "./alerts.js";
import { setConnection } from "./connection.js";
import type { StoreContext } from "./db.js";
import { sweepLeases } from "./requests.js";
import { HostRefusal } from "./types.js";

interface LeaseRow {
  host_id: string;
  name: string | null;
  generation: number;
  expires_at: number;
}

// The holder's poll writes only once this much of its lease is used, so a 1 Hz poll writes
// every 5 s. A request lease, not this deadline, keeps work in flight from being handed over.
const HEARTBEAT_SLACK_MS = 5_000;

// `settling`: no other host's tenure is in the way, only requests no host holds any more (one a
// server from before the lease claimed). Nothing to show the caller as open somewhere else.
export type LeaseGrant =
  | { held: false; settling?: true }
  | { held: true; generation: number; expiresAt: number; handedOver: boolean };

function read(ctx: StoreContext): LeaseRow | undefined {
  return ctx.db.prepare("SELECT * FROM host_lease WHERE id = 1").get() as LeaseRow | undefined;
}

/** Resume the caller's lease, hand it over when nothing is in flight, or answer standby. */
export function takeLease(
  ctx: StoreContext,
  hostId: string,
  request: { name?: string; connection?: Record<string, unknown> },
  leaseMs: number,
): LeaseGrant {
  const run = ctx.db.transaction((): LeaseGrant => {
    // One clock read, taken once BEGIN IMMEDIATE holds the write lock.
    const now = ctx.now();
    const row = read(ctx);
    if (row?.host_id === hostId) {
      const expiresAt = Math.max(row.expires_at, now + leaseMs);
      // The connection it carries is not written: the call has no generation, so a late one
      // would put back an older connection. A resuming host reports it through /connection.
      ctx.db
        .prepare("UPDATE host_lease SET expires_at = ?, name = coalesce(?, name) WHERE id = 1")
        .run(expiresAt, request.name ?? null);
      return { held: true, generation: row.generation, expiresAt, handedOver: false };
    }
    sweepLeases(ctx, now);
    if (row && row.expires_at >= now) return { held: false };
    // Whoever claimed it, a server from before the host lease included: no two hosts at once.
    const working = (holder?: string) =>
      ctx.db
        .prepare(
          `SELECT 1 FROM requests WHERE state IN ('leased', 'executing')
             AND (@holder IS NULL OR plugin_id = @holder) LIMIT 1`,
        )
        .get({ holder: holder ?? null }) !== undefined;
    if (working())
      return row && working(row.host_id) ? { held: false } : { held: false, settling: true };
    const connection = request.connection;
    if (typeof connection?.databaseType !== "string" || !connection.databaseType) {
      throw new HostRefusal("SNAPSHOT_REQUIRED");
    }
    const lease = {
      hostId,
      name: request.name ?? null,
      generation: (row?.generation ?? 0) + 1,
      expiresAt: now + leaseMs,
    };
    ctx.db
      .prepare(
        `INSERT INTO host_lease (id, host_id, name, generation, expires_at)
           VALUES (1, @hostId, @name, @generation, @expiresAt)
           ON CONFLICT (id) DO UPDATE SET host_id = @hostId, name = @name,
             generation = @generation, expires_at = @expiresAt`,
      )
      .run(lease);
    // The context follows the holder: the agent never reads one host's schema next to another's.
    ctx.db.prepare("DELETE FROM db_schema").run();
    stampAuto(ctx, null);
    setConnection(ctx, connection);
    return {
      held: true,
      generation: lease.generation,
      expiresAt: lease.expiresAt,
      handedOver: true,
    };
  });
  return run.immediate();
}

/** Run `fn` in one IMMEDIATE transaction, only for the holder of this generation of the lease. */
export function asHolder<T>(
  ctx: StoreContext,
  hostId: string,
  generation: number | null,
  fn: () => T,
  // The holder's poll alone extends the lease.
  heartbeatMs?: number,
): T {
  const run = ctx.db.transaction((): T => {
    const row = read(ctx);
    if (!row || row.host_id !== hostId || row.generation !== generation) {
      throw new HostRefusal("NOT_HOLDER");
    }
    if (heartbeatMs !== undefined) {
      const now = ctx.now();
      if (row.expires_at < now + heartbeatMs - HEARTBEAT_SLACK_MS) {
        ctx.db.prepare("UPDATE host_lease SET expires_at = ? WHERE id = 1").run(now + heartbeatMs);
      }
    }
    return fn();
  });
  return run.immediate();
}

/** The name the active host declared, while its lease or one of its request leases lives. */
export function approvalHost(ctx: StoreContext): string | null {
  const row = read(ctx);
  if (!row?.name) return null;
  const now = ctx.now();
  if (row.expires_at >= now) return row.name;
  const working = ctx.db
    .prepare(
      `SELECT 1 FROM requests WHERE plugin_id = ? AND state IN ('leased', 'executing')
         AND lease_expires_at >= ? LIMIT 1`,
    )
    .get(row.host_id, now);
  return working ? row.name : null;
}
