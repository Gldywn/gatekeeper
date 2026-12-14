import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import type { AccessMode, ActivityPage, Proposal, SessionRoster } from "@gatekeeper/shared";
import { z } from "zod";
import {
  AUTO_STAMP_MS,
  BROKER_HOST,
  brokerPort,
  LEASE_MS,
  PAIRING_ATTEMPT_BURST,
  PAIRING_ATTEMPT_REFILL_MS,
  PAIRING_CODE_TTL_MS,
  PAIRING_IDLE_MS,
  PAIRING_MAX_ATTEMPTS,
} from "./config.js";
import { connectionScopeKey, scopeFieldsValid } from "./connection.js";
import {
  AUTO_MODEL,
  AUTO_POLICY,
  AUTO_THRESHOLDS,
  approvalAttribution,
  autoHoldRecord,
  checkEvaluator,
  checkKey,
  DEFAULT_EVALUATOR,
  EvaluationError,
  type EvaluationRequest,
  type Evaluator,
  type EvaluatorChecker,
  type EvaluatorConfig,
  endpointOf,
  evaluate,
  evaluationInput,
  evaluatorConfig,
  type KeyChecker,
  recordedCutoffs,
} from "./evaluator.js";
import type { Notifier } from "./notify.js";
import { pairingPage } from "./pairing-page.js";
import { handOff, ring } from "./service.js";
import { declinedBy, sensitivityRecord } from "./store/audit.js";
import {
  type ActivityCursor,
  type GatekeeperRequest,
  HostRefusal,
  type Outcome,
  type RequestStore,
  StoreError,
} from "./store.js";
import { SERVER_IDENTITY } from "./version.js";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Gatekeeper-Connection, X-Gatekeeper-Host, X-Gatekeeper-Generation, X-Gatekeeper-Pairing",
  // The plugin runs on a secure plugin:// origin; Chromium's Private Network
  // Access gates its fetch to loopback unless the preflight grants this.
  "Access-Control-Allow-Private-Network": "true",
  // Only names the header; its value is set after the bearer check, never before.
  "Access-Control-Expose-Headers": "X-Gatekeeper-Server",
};
// The plugin reads this off its 1 Hz poll, so a new broker owner shows within a second.
const IDENTITY_HEADER = encodeURIComponent(JSON.stringify(SERVER_IDENTITY));
const MAX_BODY_BYTES = 32 * 1024 * 1024;
// The plugin seals at most 8 MiB of result (counted in UTF-8 bytes), gzipped, plus its envelope;
// the margin covers incompressible input. Its envelope is never shorter than its header and tag.
const ARCHIVE_MAX_BYTES = 9 * 1024 * 1024;
const ARCHIVE_MIN_BYTES = 45;
const ACTIVITY_PAGE = 200;
const PAIRING_BODY_BYTES = 1024;
// Requests the plugin may hand to a human in one poll. It sends 64 at most (ATTENTION_MAX in the
// plugin); the margin lets a later plugin send more to this server without any being dropped.
const MAX_ATTENTION = 256;
// The plugin polls at 1 Hz; coalesce its presence writes to this cadence.
const PRESENCE_STAMP_MS = 15_000;
// Generated once per installation by the host; not a secret, it only tells honest hosts apart.
const HOST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_NAME = /^[^\p{C}]{1,64}$/u;
const GENERATION = /^[1-9][0-9]{0,15}$/;
const REFUSAL_LOG_MS = 60_000;
// Printable ASCII only, the same rule the plugin applies before sending a key.
const apiKey = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);
// A Custom URL must arrive canonical, and only a Custom server may be asked without a key.
const usable = (evaluator: EvaluatorConfig, key?: string) =>
  endpointOf(evaluator) !== undefined && (key !== undefined || evaluator.provider === "custom");

interface Broker {
  store: RequestStore;
  allowedHosts: Set<string>;
  token: string;
  /** Last presence stamps, so a 1 Hz poll does not write on every request. Kept apart so a host
   * that needs no pairing never delays the stamp that withholds a code. */
  pairedStampedAt: number;
  seenStampedAt: number;
  refusalLoggedAt: number;
  evaluator: Evaluator;
  keyChecker: KeyChecker;
  evaluatorChecker: EvaluatorChecker;
  notifier?: Notifier;
  /** The plugin report last written to the shared row; `null` until this broker writes one. */
  autoStamp: { scope: string | null; at: number; generation: number | null } | null;
  evaluating: boolean;
  evaluations: Map<
    string,
    {
      lease: string;
      scope: string;
      schema: string | null;
      generation: number | null;
      evaluation: import("@gatekeeper/shared").AutoEvaluation;
    }
  >;
}

export function createBroker(
  store: RequestStore,
  token: string,
  evaluator: Evaluator = evaluate,
  keyChecker: KeyChecker = checkKey,
  notifier?: Notifier,
  evaluatorChecker: EvaluatorChecker = checkEvaluator,
): Server {
  const port = brokerPort();
  const broker: Broker = {
    store,
    token,
    allowedHosts: new Set([`${BROKER_HOST}:${port}`, `localhost:${port}`]),
    pairedStampedAt: 0,
    seenStampedAt: 0,
    refusalLoggedAt: 0,
    evaluator,
    keyChecker,
    evaluatorChecker,
    notifier,
    autoStamp: null,
    evaluating: false,
    evaluations: new Map(),
  };
  return createServer((req, res) => {
    handle(broker, req, res).catch((err) => {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });
}

async function handle(broker: Broker, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { store, token } = broker;
  // DNS-rebinding defense: only serve loopback Host headers.
  const host = req.headers.host;
  if (!host || !broker.allowedHosts.has(host)) {
    send(res, 421, { error: "unexpected Host header" });
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, baseHeaders());
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", `http://${BROKER_HOST}`);

  // A plugin holding no token has to tell "no broker running" apart from "broker
  // up, not paired". Deliberately empty: every other route already discloses the
  // broker's existence through a CORS-readable 401.
  if (req.method === "GET" && url.pathname === "/pair/status") {
    send(res, 200, { ok: true });
    return;
  }

  // This page carries the code in the clear, so it must NOT get the CORS headers below:
  // without them a cross-origin caller never sees the body, and a top-level navigation
  // needs no CORS. Triggering it blindly gains nothing: mint-or-reuse keeps a live code.
  if (req.method === "GET" && url.pathname === "/pair") {
    const code = store.issuePairingCode(PAIRING_CODE_TTL_MS, PAIRING_IDLE_MS);
    sendPage(res, pairingPage(code, Date.now()));
    return;
  }

  // The plugin's iframe reads this answer, so it keeps CORS and with it the reach of any
  // web page. The code, its attempt cap and its guess budget are the whole defence.
  if (req.method === "POST" && url.pathname === "/pair/exchange") {
    // Unauthenticated, so it gets a body cap of its own rather than the 32MB one the
    // result payloads need.
    const body = await readJson(req, PAIRING_BODY_BYTES);
    exchange(store, token, typeof body.code === "string" ? body.code : "", res);
    return;
  }

  // Any local process can reach loopback, so require the shared capability
  // token on every non-preflight request.
  if (req.headers.authorization !== `Bearer ${token}`) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  res.setHeader("X-Gatekeeper-Server", IDENTITY_HEADER);

  // Presence is counted on the token alone, whatever the route then answers: it is what stops the
  // agent-facing tools asking for a code, and what stops a fresh code being handed out. A client
  // that names no host, a plugin from before the lease, counts as one that pairs by code.
  const hostHeader = req.headers["x-gatekeeper-host"];
  const hostId = typeof hostHeader === "string" && HOST_ID.test(hostHeader) ? hostHeader : null;
  stampPresence(broker, !hostId || req.headers["x-gatekeeper-pairing"] !== "none");
  if (!hostId) {
    const now = Date.now();
    if (now - broker.refusalLoggedAt >= REFUSAL_LOG_MS) {
      broker.refusalLoggedAt = now;
      console.error(
        "[gatekeeper] refused a client that sends no host identity. Update the Gatekeeper plugin.",
      );
    }
    send(res, 409, { error: "host identity required", code: "HOST_REQUIRED" });
    return;
  }
  const generationHeader = req.headers["x-gatekeeper-generation"];
  const generation =
    typeof generationHeader === "string" && GENERATION.test(generationHeader)
      ? Number(generationHeader)
      : null;

  if (req.method === "GET" && url.pathname === "/sessions") {
    const sessions: SessionRoster[] = store.listSessions(resolveConnection(store, req));
    send(res, 200, { sessions });
    return;
  }

  // Host-side audit feed: the plugin's iframe reads it under the same auth and
  // connection scoping as /sessions. Never an MCP tool; the SQL it carries can
  // hold PII literals, so no agent-facing surface exposes it.
  if (req.method === "GET" && url.pathname === "/activity") {
    const before = activityCursor(url.searchParams);
    if (before === "invalid") {
      send(res, 400, { error: "Invalid activity cursor" });
      return;
    }
    const size = activityLimit(url.searchParams);
    if (size === "invalid") {
      send(res, 400, { error: "Invalid activity limit" });
      return;
    }
    // One lookahead row tells the plugin whether anything older exists, without a count.
    const rows = store.listActivity(resolveConnection(store, req), size + 1, before ?? undefined);
    const page: ActivityPage = {
      activity: rows.slice(0, size),
      more: rows.length > size,
    };
    send(res, 200, page);
    return;
  }

  // The kept rows of one approved request, still sealed: only the plugin holds the key. Same
  // scope as /activity, and the same answer whether nothing was kept or it is out of scope.
  const resultId = /^\/results\/(req_[0-9a-f]{12})$/.exec(url.pathname)?.[1];
  if (req.method === "GET" && resultId) {
    const payload = store.readArchive(resultId, resolveConnection(store, req));
    if (!payload) {
      send(res, 404, { error: "not found" });
      return;
    }
    send(res, 200, { payload: payload.toString("base64") });
    return;
  }

  // One host at a time claims and executes. A host resumes its own lease, takes a free one with
  // its connection snapshot, or learns it is on standby.
  if (req.method === "POST" && url.pathname === "/host/lease") {
    const body = await readJson(req);
    const { name, connection } = body;
    if (
      (name !== undefined && (typeof name !== "string" || !HOST_NAME.test(name))) ||
      (connection !== undefined && (!isRecord(connection) || !scopeFieldsValid(connection)))
    ) {
      send(res, 400, { error: "Invalid host lease request" });
      return;
    }
    guarded(res, () => {
      const grant = store.takeLease(hostId, { name, connection }, LEASE_MS);
      if (grant.held && grant.handedOver) {
        broker.autoStamp = null;
        broker.evaluations.clear();
      }
      send(
        res,
        200,
        grant.held
          ? { held: true, generation: grant.generation, expiresAt: grant.expiresAt }
          : { held: false, ...(grant.settling ? { settling: true } : {}) },
      );
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/pending") {
    // Sending `attention` at all, even empty, is what tells a plugin that hands requests to a
    // human from an older one, which never names them and so must leave submissions ringing.
    const scope = resolveConnection(store, req);
    const reported = url.searchParams.has("attention") ? scope : null;
    const attention = attentionIds(url.searchParams);
    guarded(res, () => {
      // A change reaches the shared row at once, a steady state every AUTO_STAMP_MS, which is
      // what tells a submitting process the plugin is still there.
      const now = Date.now();
      const last = broker.autoStamp;
      const stamp =
        !last ||
        last.generation !== generation ||
        last.scope !== reported ||
        (reported !== null && now - last.at >= AUTO_STAMP_MS);
      let owed: string | null = null;
      const proposal = store.asHolder(
        hostId,
        generation,
        () => {
          if (stamp) store.stampAuto(reported);
          if (broker.notifier) owed = handOff(store, broker.notifier, attention);
          return store.claimNext(hostId, LEASE_MS, scope);
        },
        LEASE_MS,
      );
      if (stamp) broker.autoStamp = { scope: reported, at: now, generation };
      if (broker.notifier) ring(store, broker.notifier, owed);
      if (!proposal) {
        res.writeHead(204, baseHeaders());
        res.end();
        return;
      }
      send(res, 200, toWire(store, proposal));
    });
    return;
  }

  // Re-hydrate a reopened plugin: the proposals this host already holds under
  // a live lease, so a fresh tab shows them without waiting for the lease to lapse.
  if (req.method === "GET" && url.pathname === "/inflight") {
    const scope = resolveConnection(store, req);
    guarded(res, () => {
      const held = store.asHolder(hostId, generation, () => store.listInflight(hostId, scope));
      send(res, 200, { inflight: held.map((p) => toWire(store, p)) });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/executing") {
    const body = await readJson(req);
    // An unreadable record is dropped, never a reason to refuse the decision it rides on.
    const sensitivity = sensitivityRecord.safeParse(body.sensitivity).data;
    guarded(res, () => {
      const approval =
        body.approval === undefined
          ? { source: "human" as const }
          : approvalAttribution.parse(body.approval);
      const id = String(body.id);
      const reserved = store.asHolder(hostId, generation, () => {
        if (approval.source === "automatic") {
          const row = store.get(id);
          const issued = broker.evaluations.get(id);
          const conn = store.getConnection();
          // An automatic approval is a read whatever mode is armed: the class the plugin's gate
          // declared must say so. A plugin that declares none keeps the rule it was built for.
          const read = body.access === undefined ? conn?.mode === "read" : body.access === "read";
          if (
            approval.evaluation?.policy !== AUTO_POLICY ||
            !issued ||
            issued.generation !== generation ||
            issued.lease !== body.leaseId ||
            !conn ||
            !read ||
            issued.scope !== connectionScopeKey(conn) ||
            issued.schema !== conn.schema ||
            !isDeepStrictEqual(issued.evaluation, approval.evaluation) ||
            !approval.evaluation?.eligible ||
            approval.evaluation.sqlDigest !==
              createHash("sha256")
                .update(row?.sql ?? "")
                .digest("hex") ||
            Date.now() - approval.evaluation.evaluatedAt > 30000
          ) {
            return null;
          }
        }
        return store.markExecuting(
          id,
          String(body.leaseId),
          approval,
          sensitivity,
          body.heavy === true,
        );
      });
      if (!reserved) {
        send(res, 409, { error: "Stale automatic decision" });
        return;
      }
      broker.evaluations.delete(id);
      send(res, 200, {
        ok: true,
        attemptId: reserved.attemptId,
        leaseExpiresAt: reserved.leaseExpiresAt,
      });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/execution/withdraw") {
    const body = await readJson(req, 4096);
    guarded(res, () => {
      store.asHolder(hostId, generation, () => {
        const id = String(body.id);
        const leaseId = String(body.leaseId);
        const row = store.get(id);
        // A reservation already ended (withdrawn, run, expired) cannot be withdrawn again,
        // even under the same lease.
        if (
          row?.state === "executing" &&
          row.leaseId === leaseId &&
          row.attemptId !== body.attemptId
        ) {
          throw new StoreError("LEASE_CONFLICT", `Attempt does not hold request ${id}`);
        }
        store.withdrawExecution(id, leaseId);
      });
      send(res, 200, { ok: true });
    });
    return;
  }

  // Checked on each activation, so a refused key is caught before Auto mode turns on.
  if (req.method === "POST" && url.pathname === "/evaluate/key") {
    const parsed = z
      .object({ key: apiKey })
      .strict()
      .safeParse(await readJson(req, 8192));
    if (!parsed.success) {
      send(res, 400, { error: "Invalid key" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const closed = () => controller.abort();
    res.on("close", closed);
    try {
      send(res, 200, { status: await broker.keyChecker(parsed.data.key, controller.signal) });
    } finally {
      clearTimeout(timer);
      res.off("close", closed);
    }
    return;
  }

  // Metadata only, before Auto mode turns on: nothing evaluated, no user data sent.
  if (req.method === "POST" && url.pathname === "/evaluate/check") {
    const parsed = z
      .object({ evaluator: evaluatorConfig, key: apiKey.optional() })
      .strict()
      .safeParse(await readJson(req, 8192));
    if (!parsed.success || !usable(parsed.data.evaluator, parsed.data.key)) {
      send(res, 400, { error: "Invalid evaluator" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const closed = () => controller.abort();
    res.on("close", closed);
    try {
      const { evaluator, key } = parsed.data;
      send(res, 200, {
        status: await broker.evaluatorChecker(evaluator, key ?? "", controller.signal),
      });
    } finally {
      clearTimeout(timer);
      res.off("close", closed);
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/evaluate") {
    const common = {
      id: z.string().max(100),
      leaseId: z.string().max(100),
      scope: z.string().max(1000),
      policy: z.literal(AUTO_POLICY),
      input: evaluationInput,
    };
    const parsed = z
      .union([
        // A plugin from before the evaluator choice: TypeSafe with the built-in cutoffs.
        z.object({ ...common, model: z.literal(AUTO_MODEL), key: apiKey }).strict(),
        z
          .object({
            ...common,
            evaluator: evaluatorConfig,
            cutoffs: recordedCutoffs,
            builtIn: z.boolean(),
            key: apiKey.optional(),
          })
          .strict(),
      ])
      .safeParse(await readJson(req, 32000));
    const request: EvaluationRequest | undefined = !parsed.success
      ? undefined
      : "evaluator" in parsed.data
        ? {
            evaluator: parsed.data.evaluator,
            cutoffs: parsed.data.cutoffs,
            builtIn: parsed.data.builtIn,
          }
        : { evaluator: DEFAULT_EVALUATOR, cutoffs: AUTO_THRESHOLDS, builtIn: true };
    // Built-in cutoffs exist only for jev-1.13.0, and only as Gatekeeper ships them.
    if (
      !parsed.success ||
      !request ||
      !usable(request.evaluator, parsed.data.key) ||
      (request.builtIn &&
        (request.evaluator.provider !== "typesafe" ||
          !isDeepStrictEqual({ ...request.cutoffs }, { ...AUTO_THRESHOLDS })))
    ) {
      send(res, 400, {
        error: "Invalid evaluation input",
        diagnostic: { stage: "input", policy: AUTO_POLICY },
      });
      return;
    }
    const body = parsed.data;
    const live = () => {
      const row = store.get(body.id);
      const conn = store.getConnection();
      return (
        row?.state === "leased" &&
        row.pluginId === hostId &&
        row.leaseId === body.leaseId &&
        (row.leaseExpiresAt ?? 0) > Date.now() &&
        row.expiresAt > Date.now() &&
        // Whatever mode is armed: an evaluation authorizes nothing, /executing caps its use at
        // Read.
        conn !== null &&
        connectionScopeKey(conn) === body.scope &&
        (!row.connection || row.connection === body.scope)
      );
    };
    if (broker.evaluating) {
      send(res, 409, { error: "Evaluation unavailable or lease lost" });
      return;
    }
    const ready: { schema?: string | null } = {};
    guarded(res, () => {
      const conn = store.asHolder(hostId, generation, () =>
        live() ? store.getConnection() : null,
      );
      if (conn) ready.schema = conn.schema;
      else send(res, 409, { error: "Evaluation unavailable or lease lost" });
    });
    if (ready.schema === undefined) return;
    const { schema } = ready;
    broker.evaluating = true;
    const controller = new AbortController();
    // Our deadline is a timeout; an abort from the client going away stays a cancellation.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 12000);
    const closed = () => controller.abort();
    res.on("close", closed);
    try {
      const digest = createHash("sha256").update(store.get(body.id)!.sql).digest("hex");
      const evaluation = await broker.evaluator(
        body.input,
        body.key ?? "",
        controller.signal,
        digest,
        request,
      );
      const recorded = store.asHolder(hostId, generation, () => {
        if (controller.signal.aborted || !live() || store.getConnection()?.schema !== schema) {
          return false;
        }
        store.recordEvaluation(body.id, body.leaseId, evaluation);
        return true;
      });
      if (!recorded) {
        send(res, 409, { error: "Evaluation cancelled or lease lost" });
        return;
      }
      for (const [id, entry] of broker.evaluations) {
        if (Date.now() - entry.evaluation.evaluatedAt > 30000) broker.evaluations.delete(id);
      }
      if (broker.evaluations.size >= 64)
        broker.evaluations.delete(broker.evaluations.keys().next().value!);
      broker.evaluations.set(body.id, {
        lease: body.leaseId,
        scope: body.scope,
        schema,
        generation,
        evaluation,
      });
      send(res, 200, evaluation);
    } catch (error) {
      // A host that lost the lease meanwhile is answered as such, not as an evaluator failure.
      if (error instanceof HostRefusal) {
        send(res, 409, { error: error.message, code: error.code });
        return;
      }
      // Provider bodies and exceptions can contain credentials or query-derived data.
      const diagnostic = timedOut
        ? { stage: "timeout" }
        : error instanceof EvaluationError
          ? { stage: error.stage, status: error.status }
          : { stage: "internal" };
      console.error(`[gatekeeper] Evaluation failed: ${JSON.stringify(diagnostic)}`);
      send(res, 503, { error: "Evaluator unavailable; review manually", diagnostic });
    } finally {
      clearTimeout(timer);
      res.off("close", closed);
      broker.evaluating = false;
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/result") {
    const body = await readJson(req);
    if (body.status !== "approved" && body.status !== "rejected") {
      send(res, 400, { error: "Invalid result status" });
      return;
    }
    const hold = autoHoldRecord.optional().safeParse(body.autoHold);
    if (!hold.success) {
      send(res, 400, { error: "Invalid Auto mode hold" });
      return;
    }
    // An unreadable record is dropped, never a reason to refuse the decision it rides on.
    const sensitivity = sensitivityRecord.safeParse(body.sensitivity).data;
    guarded(res, () => {
      store.asHolder(hostId, generation, () => {
        const id = String(body.id);
        const leaseId = String(body.leaseId);
        const row = store.get(id);
        // An execution's outcome settles only the reservation it ran under, and a decline only a
        // request not reserved: a late answer from a withdrawn attempt cannot settle it.
        if (row?.leaseId === leaseId) {
          const matches =
            body.status === "approved"
              ? row.state === "executing" && row.attemptId === body.attemptId
              : row.state === "leased";
          if (!matches) {
            throw new StoreError("INVALID_STATE", `Result does not match request ${id}`);
          }
        }
        store.resolve(id, leaseId, toOutcome(body), hold.data, sensitivity, body.heavy === true);
      });
      send(res, 200, { ok: true });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/connection") {
    const body = await readJson(req);
    if (!scopeFieldsValid(body)) {
      send(res, 400, { error: "Invalid connection" });
      return;
    }
    guarded(res, () => {
      store.asHolder(hostId, generation, () => store.setConnection(body));
      send(res, 200, { ok: true });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/schema") {
    const body = await readJson(req);
    guarded(res, () => {
      store.asHolder(hostId, generation, () => store.setSchema(body));
      send(res, 200, { ok: true });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/schema/touch") {
    guarded(res, () => {
      store.asHolder(hostId, generation, () => store.touchSchema());
      send(res, 200, { ok: true });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/lease/renew") {
    const body = await readJson(req);
    guarded(
      res,
      () => {
        const renewed = store.asHolder(hostId, generation, () =>
          store.renewLease(String(body.id), String(body.leaseId), LEASE_MS),
        );
        send(res, 200, { leaseExpiresAt: renewed.leaseExpiresAt });
      },
      // A refusal alone cannot tell the plugin whether the proposal died or simply went
      // back in the pool. Settle the row first, so a lapsed lease has already become
      // pending (or expired) rather than reading as still leased.
      () => {
        store.settleQueue();
        return { state: store.get(String(body.id))?.state ?? null };
      },
    );
    return;
  }

  send(res, 404, { error: "not found" });
}

function exchange(
  store: RequestStore,
  token: string,
  submitted: string,
  res: ServerResponse,
): void {
  // A typo of the wrong shape costs nothing: only a well-formed guess spends the budget.
  if (!/^\d{6}$/.test(submitted)) {
    send(res, 400, { error: "the pairing code is six digits" });
    return;
  }
  const outcome = store.redeemPairingCode(submitted, {
    maxAttempts: PAIRING_MAX_ATTEMPTS,
    burst: PAIRING_ATTEMPT_BURST,
    refillMs: PAIRING_ATTEMPT_REFILL_MS,
  });
  if (outcome.ok) {
    send(res, 200, { token });
    return;
  }
  if (outcome.reason === "throttled") {
    res.writeHead(429, {
      ...baseHeaders(),
      "Content-Type": "application/json",
      "Retry-After": String(Math.ceil(outcome.retryAfterMs / 1000)),
    });
    res.end(
      JSON.stringify({
        error: "too many attempts, wait a moment",
        retryAfterMs: outcome.retryAfterMs,
      }),
    );
    return;
  }
  send(
    res,
    401,
    outcome.reason === "expired"
      ? { error: "No pairing code is active. Open the pairing page for a new one." }
      : { error: "wrong code" },
  );
}

// The Audit Trail's older-page cursor: both halves or neither, each given once, in the
// exact shape the store mints (`token("req")`), so a plugin bug fails loudly as a 400.
function activityCursor(params: URLSearchParams): ActivityCursor | null | "invalid" {
  const at = params.getAll("before");
  const id = params.getAll("beforeId");
  if (!at.length && !id.length) {
    return null;
  }
  if (at.length !== 1 || id.length !== 1 || !/^\d+$/.test(at[0])) {
    return "invalid";
  }
  const decidedAt = Number(at[0]);
  return Number.isSafeInteger(decidedAt) && /^req_[0-9a-f]{12}$/.test(id[0])
    ? { decidedAt, id: id[0] }
    : "invalid";
}

// How many entries a page holds: the full page by default, fewer for the Queue's Recently
// resolved. Any whole number is clamped into range; anything else fails loudly as a 400.
function activityLimit(params: URLSearchParams): number | "invalid" {
  const raw = params.getAll("limit");
  if (!raw.length) {
    return ACTIVITY_PAGE;
  }
  if (raw.length !== 1 || !/^\d+$/.test(raw[0])) {
    return "invalid";
  }
  return Math.min(Math.max(Number(raw[0]), 1), ACTIVITY_PAGE);
}

// The plugin's header carries the composite scope key for the tab making the
// request; only when it is absent do we fall back to the last-posted snapshot
// (shared, so it can lag behind a multi-tab caller's real connection).
function resolveConnection(store: RequestStore, req: IncomingMessage): string | null {
  const header = req.headers["x-gatekeeper-connection"];
  if (typeof header === "string" && header) {
    try {
      return decodeURIComponent(header);
    } catch {
      return header;
    }
  }
  const conn = store.getConnection();
  return conn ? connectionScopeKey(conn) : null;
}

// detail() adds fields to a StoreError body. It runs inside the catch, so it must not
// throw; anything it raises is swallowed and the plain error is sent.
function guarded(
  res: ServerResponse,
  fn: () => void,
  detail?: () => Record<string, unknown>,
): void {
  try {
    fn();
  } catch (err) {
    // No detail for a host turned away: its store must stay untouched, the sweep included.
    if (err instanceof HostRefusal) {
      send(res, 409, { error: err.message, code: err.code });
      return;
    }
    if (err instanceof StoreError) {
      const status =
        err.code === "NOT_FOUND"
          ? 404
          : err.code === "NOT_OWNER"
            ? 403
            : err.code === "LEASE_CONFLICT" || err.code === "INVALID_STATE"
              ? 409
              : 400;
      let extra: Record<string, unknown> = {};
      try {
        extra = detail?.() ?? {};
      } catch {
        // deliberately ignored
      }
      send(res, status, { error: err.message, code: err.code, ...extra });
      return;
    }
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

function stampPresence(broker: Broker, pairsByCode: boolean): void {
  const now = Date.now();
  if (pairsByCode) {
    if (now - broker.pairedStampedAt > PRESENCE_STAMP_MS) {
      broker.pairedStampedAt = now;
      broker.seenStampedAt = now;
      broker.store.markPaired();
    }
  } else if (now - broker.seenStampedAt > PRESENCE_STAMP_MS) {
    broker.seenStampedAt = now;
    broker.store.markSeen();
  }
}

function toWire(store: RequestStore, p: GatekeeperRequest): Proposal {
  return {
    id: p.id,
    sql: p.sql,
    intent: p.intent ?? undefined,
    class: proposalClass(p.policy),
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
    leaseId: p.leaseId!,
    leaseExpiresAt: p.leaseExpiresAt!,
    sessionId: p.sessionId,
    session: store.getSession(p.sessionId),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Each id once, at most MAX_ATTENTION of them. Nothing here refuses the poll: the list is only
// advice about alerts, and a plugin or server of another version must never stop the claim
// behind it. An id no row has simply moves nothing.
function attentionIds(params: URLSearchParams): string[] {
  const ids = new Set(params.getAll("attention").flatMap((list) => list.split(",")));
  return [...ids].filter((id) => id && id.length <= 64).slice(0, MAX_ATTENTION);
}

// The advisory risk class stamped at submit, surfaced on the proposal so the plugin
// can show it while still recomputing authoritatively.
function proposalClass(policy: unknown): AccessMode | null {
  if (policy && typeof policy === "object" && "class" in policy) {
    const c = (policy as { class: unknown }).class;
    return c === "read" || c === "write" || c === "destructive" ? c : null;
  }
  return null;
}

function toOutcome(body: Record<string, unknown>): Outcome {
  if (body.status === "approved") {
    if (body.error) {
      return { status: "failed", error: String(body.error) };
    }
    const rows = Array.isArray(body.rows) ? body.rows : [];
    return {
      status: "approved",
      rows,
      fields: Array.isArray(body.fields) ? body.fields : [],
      truncated: body.truncated === true,
      // Cut rows without a count are a prefix of an unknown total, never the total itself.
      rowCount:
        typeof body.rowCount === "number"
          ? body.rowCount
          : body.truncated === true
            ? null
            : rows.length,
      // No default: a plugin that cannot report it must leave the agent without an
      // answer rather than with a zero it would trust.
      ...(typeof body.affectedRows === "number" ? { affectedRows: body.affectedRows } : {}),
      ...archiveOf(body.archive),
    };
  }
  const by = declinedBy.safeParse(body.declinedBy).data;
  return {
    status: "rejected",
    reason: typeof body.reason === "string" ? body.reason : undefined,
    ...(by ? { declinedBy: by } : {}),
    ...(by === "human" && body.reasonTyped === true ? { reasonTyped: true } : {}),
  };
}

// Like the sensitivity record, an unreadable archive is dropped rather than refusing the
// decision: the agent still gets its rows, only the history goes without them.
function archiveOf(value: unknown): { archive?: Buffer } {
  if (value === undefined) {
    return {};
  }
  const encoded = typeof value === "string" ? value : "";
  const fits =
    encoded.length > 0 &&
    encoded.length <= Math.ceil(ARCHIVE_MAX_BYTES / 3) * 4 &&
    encoded.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(encoded);
  const archive = fits ? Buffer.from(encoded, "base64") : null;
  if (!archive || archive.length < ARCHIVE_MIN_BYTES || archive.length > ARCHIVE_MAX_BYTES) {
    console.error("[gatekeeper] Result archive refused: not a sealed result of an accepted size");
    return {};
  }
  return { archive };
}

function baseHeaders(): Record<string, string> {
  return { ...CORS, "Cache-Control": "no-store" };
}

// Deliberately not baseHeaders(): no Access-Control-Allow-Origin, so a cross-origin
// caller never gets to read the code out of this body.
function sendPage(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(html);
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { ...baseHeaders(), "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function readJson(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", reject);
  });
}
