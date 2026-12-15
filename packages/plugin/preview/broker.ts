import type { ActivityEntry, Proposal } from "@gatekeeper/shared";
import { protectedKeys, ResultArchive } from "../src/archive";
import type { HostStorage } from "../src/host/contract";
import { activity, keptResults, PAIRING_CODE, proposals, roster, scenario } from "./fixtures";

// The broker the plugin polls, answered in memory. Installed before the app boots; a request to
// any other origin, or to a route this table does not know, fails loudly and never reaches the
// network, so the preview cannot touch the operator's broker on port 9999.

const BROKER = "http://localhost:9999";
const IDENTITY = encodeURIComponent(
  JSON.stringify({ version: "0.3.1", dev: { branch: "preview" } }),
);
// Smaller than the server's 200 by default, so a few weeks of fixtures exercise paging and its tail.
const PAGE = scenario.page;

const offered = proposals();
const feed: ActivityEntry[] = activity();
const claimed = new Map<string, Proposal>();
// Sealed rows by request id: what the plugin posted with a decision, or today's seeded rows
// sealed on first read under the plugin's own key, which the fake host storage shares.
const sealed = new Map<string, string>();
const seeded = keptResults();
let archive: ResultArchive;
// As the real broker keeps it: a heavy flag posted with /executing survives a /result without one.
const heavy = new Set<string>();
let attempts = 0;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Gatekeeper-Server": IDENTITY },
  });
const empty = (status = 204) =>
  new Response(null, { status, headers: { "X-Gatekeeper-Server": IDENTITY } });

async function route(url: URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const path = url.pathname;
  if (method === "GET" && path === "/pending") {
    const next = offered.shift();
    if (!next) return empty();
    claimed.set(next.id, next);
    return json(next);
  }
  if (method === "GET" && path === "/inflight") return json({ inflight: [] });
  if (method === "GET" && path === "/sessions") {
    const sessions = roster().map((s) => ({
      ...s,
      pendingCount: [...claimed.values()].filter((p) => p.sessionId === s.sessionId).length,
    }));
    return json({ sessions });
  }
  if (method === "GET" && path === "/activity") {
    // The server's order and cursor: newest first by (decidedAt, id), strictly older than the
    // last entry the plugin holds, so ties on a timestamp are never skipped.
    const before = url.searchParams.get("before");
    const beforeId = url.searchParams.get("beforeId") ?? "";
    const at = (e: ActivityEntry) => e.decidedAt ?? e.createdAt;
    const sorted = [...feed].sort((a, b) => at(b) - at(a) || (a.id < b.id ? 1 : -1));
    const older = before
      ? sorted.filter(
          (e) => at(e) < Number(before) || (at(e) === Number(before) && e.id < beforeId),
        )
      : sorted;
    const size = Math.min(Number(url.searchParams.get("limit") ?? PAGE) || PAGE, PAGE);
    const more = scenario.legacy ? undefined : older.length > size;
    return json({ activity: older.slice(0, size), more });
  }
  const kept = /^\/results\/(req_[0-9a-f]+)$/.exec(path)?.[1];
  if (method === "GET" && kept) {
    const rows = seeded.get(kept);
    if (!sealed.has(kept) && rows) sealed.set(kept, await archive.seal(rows, kept));
    const payload = sealed.get(kept);
    return payload ? json({ payload }) : json({ error: "not found" }, 404);
  }
  if (method === "GET" && path === "/pair/status") return json({ ok: true });
  // The real exchange's answers, so the pairing screen (paired=0) takes PAIRING_CODE.
  if (method === "POST" && path === "/pair/exchange") {
    const code = typeof body.code === "string" ? body.code : "";
    if (!/^\d{6}$/.test(code)) return json({ error: "the pairing code is six digits" }, 400);
    return code === PAIRING_CODE
      ? json({ token: "preview-token" })
      : json({ error: "wrong code" }, 401);
  }
  // The only host here: it always holds the lease.
  if (method === "POST" && path === "/host/lease") {
    return json({ held: true, generation: 1, expiresAt: Date.now() + 30_000 });
  }
  if (method === "POST" && path === "/lease/renew") {
    return json({ leaseExpiresAt: Date.now() + 30_000 });
  }
  if (method === "POST" && path === "/executing") {
    if (body.heavy === true) heavy.add(body.id);
    attempts++;
    const attemptId = `attempt_${attempts.toString(16).padStart(12, "0")}`;
    return json({ ok: true, attemptId, leaseExpiresAt: Date.now() + 30_000 });
  }
  if (method === "POST" && path === "/execution/withdraw") {
    return json({ ok: true });
  }
  if (method === "POST" && path === "/result") {
    const p = claimed.get(body.id);
    claimed.delete(body.id);
    if (body.heavy === true) heavy.add(body.id);
    if (p) {
      const state = body.status === "approved" ? (body.error ? "failed" : "approved") : "rejected";
      if (state === "approved" && typeof body.archive === "string") sealed.set(p.id, body.archive);
      feed.unshift({
        id: p.id,
        createdAt: p.createdAt,
        decidedAt: Date.now(),
        sessionId: p.sessionId,
        harness: p.session?.harness ?? null,
        project: p.session?.project ?? null,
        sessionLabel: p.session?.sessionLabel ?? null,
        sql: p.sql,
        intent: p.intent ?? null,
        state,
        reason: body.reason ?? null,
        error: body.error ?? null,
        rowCount: body.rowCount ?? null,
        affectedRows: body.affectedRows ?? null,
        sensitivity: body.sensitivity,
        kept: sealed.has(p.id),
        ...(state === "rejected" && body.declinedBy ? { declinedBy: body.declinedBy } : {}),
        ...(state === "rejected" && body.reasonTyped === true ? { reasonTyped: true } : {}),
        ...(heavy.has(p.id) ? { heavy: true } : {}),
      });
    }
    return json({ ok: true });
  }
  if (method === "POST" && ["/connection", "/schema", "/schema/touch"].includes(path)) {
    return empty();
  }
  if (method === "POST" && path === "/evaluate/key") return json({ status: "invalid" });
  // The preview never reaches an evaluator, even when the connection check passes.
  if (method === "POST" && path === "/evaluate/check") {
    if (scenario.legacy) return empty(404);
    return json({ status: scenario.evaluator ? "valid" : "unavailable" });
  }
  if (method === "POST" && path === "/evaluate") {
    return json({ error: "Evaluation unavailable or lease lost" }, 409);
  }
  throw new Error(`[preview broker] no fixture for ${method} ${path}`);
}

// `real` is a broker the scenario named on a loopback port: its requests go through untouched.
export function installBroker(storage: HostStorage, real?: string): void {
  archive = new ResultArchive(protectedKeys(storage));
  const upAt = Date.now() + scenario.down * 1000;
  const network = window.fetch?.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      location.href,
    );
    if (real && network && url.origin === real) return network(input, init);
    if (url.origin !== BROKER) {
      throw new Error(`[preview broker] blocked ${url.href}`);
    }
    // As fetch fails on a port nothing listens on.
    if (Date.now() < upAt) throw new TypeError("Failed to fetch");
    return route(url, init);
  };
}
