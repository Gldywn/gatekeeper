export const LEASE_MS = 30_000;
export const MAX_WAIT_MS = 25_000;
// A wait ends on a signal. This bounds one whose signal never came.
export const WAIT_STEP_MS = 2_000;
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
// even if it is still connected; it reappears on its next action. Keeps
// the roster to who is actually around rather than yesterday's idle sessions.
export const ROSTER_IDLE_TTL_MS = 30 * 60_000;
// One desktop alert per window: a burst of proposals, from one agent or several, is
// one banner, not N.
export const NOTIFY_COOLDOWN_MS = 10_000;
// Ask. The host gives the service two seconds to leave, so an agent that ignores the end of its
// input is killed before that.
export const ASK_STOP_MS = 1_000;
export const ASK_START_MS = 20_000;
// How long a call waits for the agent to say which tools it has.
export const ASK_LIST_MS = 5_000;
export const ASK_IDLE_MS = 5 * 60_000;
export const ASK_MAX_AGENTS = 4;
export const ASK_MAX_QUERIES = 20;
export const ASK_MAX_REPLY = 256 * 1024;
// Characters of one result, and of the earlier exchanges given to a new agent process.
export const ASK_MAX_TEXT = 40_000;
