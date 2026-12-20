export const LEASE_MS = 30_000;
export const MAX_WAIT_MS = 25_000;
export const POLL_MS = 250;
export const PROPOSAL_TTL_MS = 15 * 60_000;
// Keep an approved result long enough for the agent to fetch it, then strip it.
export const RESULT_TTL_MS = 10 * 60_000;
// Technical events and unreferenced inactive sessions expire. Decided requests
// and their referenced session metadata remain in the local Audit Trail.
export const RETENTION_MS = 24 * 60 * 60_000;
export const MAX_PENDING_PER_SESSION = 32;
export const SWEEP_INTERVAL_MS = 5_000;
// The service refreshes each connected session's row at most this often, so an
// idle but connected agent keeps a fresh last_seen (presence).
export const SESSION_HEARTBEAT_MS = 10_000;
// Drop a session from the roster once it has been idle (no query) this long,
// even if its process still heartbeats; it reappears on its next action. Keeps
// the roster to who is actually around rather than yesterday's dead tabs.
export const ROSTER_IDLE_TTL_MS = 30 * 60_000;
// One desktop alert per window, claimed atomically in the shared database. A burst
// of proposals, from one agent or several processes, is one banner, not N.
export const NOTIFY_COOLDOWN_MS = 10_000;
export const BROKER_HOST = "127.0.0.1";
