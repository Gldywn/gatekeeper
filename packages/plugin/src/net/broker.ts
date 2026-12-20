import type {
  AccessMode,
  ActivityPage,
  ApprovalAttribution,
  AutoEvaluation,
  ConnectionInput,
  EvaluationFailure,
  EvaluationInput,
  EvaluatorConfig,
  EvaluatorStatus,
  RequestState,
  SensitivityRecord,
} from "@gatekeeper/shared";
import { AUTO_POLICY } from "../../../sql/src/auto";
import type { ActiveEvaluator } from "../../../ui/src/evaluator";
import type { ActivityEntry, Proposal, SessionRoster } from "../../../ui/src/types";
import { SERVER_IDENTITY_HEADER } from "../../../ui/src/version";
import type { HostStorage } from "../host/contract";
import type { CollectedSchema } from "../schema-collect";

const STAGES = new Set([
  "timeout",
  "network",
  "http",
  "response",
  "input",
  "cancelled",
  "internal",
]);

// The broker's own diagnostic of a failed evaluation; anything else is no diagnosis. Its status
// is the provider's, never the 503 that carried it.
export function evaluationFailure(body: unknown): EvaluationFailure | undefined {
  const d = (body as { diagnostic?: unknown } | null)?.diagnostic as
    | { stage?: unknown; status?: unknown }
    | undefined;
  if (typeof d !== "object" || d === null || !STAGES.has(d.stage as string)) return undefined;
  const stage = d.stage as EvaluationFailure["stage"];
  const status = d.status;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? { stage, status }
    : { stage };
}

export class EvaluatorFailure extends Error {
  readonly failure: EvaluationFailure;
  constructor(failure: EvaluationFailure) {
    super("Evaluator unavailable");
    this.failure = failure;
  }
}

export interface BrokerConfig {
  baseUrl: string;
  tokenKey: string;
  storage: HostStorage;
  // Opens a page in a real browser window.
  open: (url: string) => Promise<void>;
  // Sees every proposal this client delivers, so the host runs only text it received.
  delivered: (proposal: Proposal) => void;
  // Sees every renewal the broker acknowledged, so the host's deadline follows the lease.
  renewed: (renewal: { id: string; leaseId: string; leaseExpiresAt: number }) => void;
  // Where the human approves, as the agent is told; a host may declare none.
  name?: string;
  // A host that gets its token without a code. Fixed by the host's own code at construction,
  // never from storage or an answer: it lets the broker mint codes while this host is present.
  pairing?: "none";
}

// A 200 whose body could not be read carries no proposal, only why: the caller reports the
// failure after acknowledging the answer, as it did when it read the body itself.
export interface PendingAnswer {
  status: number;
  serverIdentity: string | null;
  proposal?: Proposal;
  unreadable?: { name: string; message: string };
  // The lease generation a 200 or 204 was answered under.
  generation?: number;
  // Another host holds the lease.
  standby?: true;
}

// A broker answer read once, so a refusal's code and the caller's fields come from one body.
interface Answer {
  status: number;
  ok: boolean;
  serverIdentity: string | null;
  body: unknown;
  unreadable?: { name: string; message: string };
  generation?: number;
  standby?: true;
}

const HOST_ID_KEY = "gatekeeper.hostId";
const HOST_ID = /^[A-Za-z0-9_-]{8,64}$/;

const connectionPost = (conn: ConnectionSnapshot): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(conn),
});

const notHolder = (answer: Answer) =>
  answer.status === 409 && (answer.body as { code?: unknown } | undefined)?.code === "NOT_HOLDER";

// The non-sensitive connection context the plugin POSTs to /connection (the server stamps
// capturedAt on its side). Never host/user/credentials.
export type ConnectionSnapshot = ConnectionInput;

// A refused renewal carries the request's settled state when the broker reports one, so
// the caller can tell a proposal that died from one merely re-offered. Absent (an older
// broker, a 401, a truncated body) means undefined, and the caller stays conservative.
export type RenewResult =
  | { ok: false; state?: RequestState }
  | { ok: true; leaseExpiresAt: number };

// Owns the broker transport (base URL, bearer token, wire request shape). The
// caller keeps the policy: when to re-pair on a 401, and the approval sequencing.
export class BrokerClient {
  private token: string | null = null;
  private readonly baseUrl: string;
  private readonly tokenKey: string;
  private readonly storage: HostStorage;
  private readonly open: (url: string) => Promise<void>;
  private readonly delivered: (proposal: Proposal) => void;
  private readonly renewed: BrokerConfig["renewed"];
  private readonly name?: string;
  private readonly pairsByCode: boolean;
  private hostId: Promise<string> | null = null;
  // The lease generation this client holds; null until a lease call grants one.
  private generation: number | null = null;
  // The last connection reported, which a lease call carries to a host taking over.
  private snapshot: ConnectionSnapshot | null = null;
  private leasing: Promise<Answer> | null = null;

  constructor(config: BrokerConfig) {
    this.baseUrl = config.baseUrl;
    this.tokenKey = config.tokenKey;
    this.storage = config.storage;
    this.open = config.open;
    this.delivered = config.delivered;
    this.renewed = config.renewed;
    this.name = config.name;
    this.pairsByCode = config.pairing !== "none";
  }

  // The broker token is a capability secret, so it lives in the host's protected store.
  async loadToken(): Promise<string | null> {
    const key = this.tokenKey;
    const encrypted = await this.storage.get<string>({ key, secret: true });
    if (encrypted) {
      this.token = encrypted;
      return encrypted;
    }
    // Migrate a token an earlier build wrote in the clear, then wipe the plaintext.
    const legacy = await this.storage.get<string>({ key });
    if (legacy) {
      await this.storage.set({ key, value: legacy, secret: true });
      await this.storage.set({ key, value: "" });
      this.token = legacy;
      return legacy;
    }
    this.token = null;
    return null;
  }

  // Whether a token is stored, without handing it out.
  async paired(): Promise<boolean> {
    return Boolean(await this.loadToken());
  }

  async setToken(value: string): Promise<void> {
    await this.storage.set({ key: this.tokenKey, value, secret: true });
    this.token = value;
  }

  async clearToken(): Promise<void> {
    await this.storage.set({ key: this.tokenKey, value: "", secret: true });
    await this.storage.set({ key: this.tokenKey, value: "" });
    this.token = null;
  }

  // The page is served by the broker itself and deliberately carries no CORS headers,
  // so it has to open in a real browser window rather than be fetched from here.
  openPairingPage(): Promise<void> {
    // Opening the page mints a code, which a host that never pairs has no use for.
    if (!this.pairsByCode) return Promise.resolve();
    return this.open(`${this.baseUrl}/pair`);
  }

  // Is a broker listening at all? No Authorization header: this runs before pairing,
  // and a rejected fetch is the only way to see "nothing is listening" (a CORS-blocked
  // response is indistinguishable from a refused connection, so the route sends CORS).
  async probe(): Promise<boolean> {
    try {
      return (await fetch(`${this.baseUrl}/pair/status`)).ok;
    } catch {
      return false;
    }
  }

  // Trades the code the human read for the capability token, and stores it exactly as
  // a token was stored before. Unauthenticated by nature, so it skips request().
  async exchange(code: string): Promise<{ ok: true } | { ok: false; error: string }> {
    // Paired by code, this host would still tell the broker it needs no pairing.
    if (!this.pairsByCode) return { ok: false, error: "Pairing failed." };
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
    } catch {
      return { ok: false, error: "The broker stopped answering. Is your agent still running?" };
    }
    const body = (await res.json().catch(() => ({}))) as {
      token?: string;
      error?: string;
      retryAfterMs?: number;
    };
    if (res.status === 200 && body.token) {
      await this.setToken(body.token);
      return { ok: true };
    }
    if (res.status === 429) {
      const seconds = Math.ceil((body.retryAfterMs ?? 60_000) / 1000);
      return { ok: false, error: `Too many attempts. Try again in ${seconds}s.` };
    }
    return { ok: false, error: body.error ?? "Pairing failed." };
  }

  // The status stays whole so poll() keeps the 401-vs-200 auth-failure policy. `attention`
  // names the requests left to a human, whose alert rings now. Sent even empty: its presence
  // tells the broker this plugin calls the human, so submissions wait for it instead of ringing.
  async pending(connectionName?: string, attention: string[] = []): Promise<PendingAnswer> {
    const query = new URLSearchParams({ attention: attention.join(",") });
    const init = { headers: this.connHeader(connectionName) };
    let reply = await this.holder(`/pending?${query}`, init);
    // A refused generation leases again at once, so a host that just took over claims now.
    if (notHolder(reply)) reply = await this.holder(`/pending?${query}`, init);
    const answer: PendingAnswer = { status: reply.status, serverIdentity: reply.serverIdentity };
    if (reply.standby) return { ...answer, standby: true };
    if ((reply.status === 200 || reply.status === 204) && reply.generation !== undefined) {
      answer.generation = reply.generation;
    }
    if (reply.status !== 200) return answer;
    if (reply.unreadable) return { ...answer, unreadable: reply.unreadable };
    if (typeof reply.body !== "object" || reply.body === null) {
      answer.unreadable = { name: "Error", message: "The answer carries no proposal" };
      return answer;
    }
    answer.proposal = reply.body as Proposal;
    this.delivered(answer.proposal);
    return answer;
  }

  async inflight(connectionName?: string): Promise<Proposal[] | null> {
    const reply = await this.holder("/inflight", { headers: this.connHeader(connectionName) });
    if (reply.status !== 200) {
      return null;
    }
    const { inflight } = reply.body as { inflight: Proposal[] };
    for (const proposal of inflight) this.delivered(proposal);
    return inflight;
  }

  async sessions(connectionName?: string): Promise<SessionRoster[] | null> {
    const res = await this.request("/sessions", { headers: this.connHeader(connectionName) });
    if (res.status !== 200) {
      return null;
    }
    return ((await res.json()) as { sessions: SessionRoster[] }).sessions;
  }

  // One page, newest first; `before` is the last entry already fetched, so the page starts
  // strictly older than it.
  async activity(
    connectionName?: string,
    before?: Pick<ActivityEntry, "decidedAt" | "id">,
    limit?: number,
  ): Promise<ActivityPage | null> {
    const params = new URLSearchParams();
    if (before) {
      params.set("before", String(before.decidedAt));
      params.set("beforeId", before.id);
    }
    if (limit !== undefined) params.set("limit", String(limit));
    const query = params.toString();
    const res = await this.request(`/activity${query ? `?${query}` : ""}`, {
      headers: this.connHeader(connectionName),
    });
    if (res.status !== 200) {
      return null;
    }
    return (await res.json()) as ActivityPage;
  }

  // The kept rows of one approved request, still sealed; null when none were kept.
  async resultArchive(id: string, connectionName?: string): Promise<string | null> {
    const res = await this.request(`/results/${encodeURIComponent(id)}`, {
      headers: this.connHeader(connectionName),
    });
    if (res.status === 404) {
      return null;
    }
    if (res.status !== 200) {
      throw new Error(`Kept rows unavailable (${res.status})`);
    }
    const { payload } = (await res.json()) as { payload?: unknown };
    if (typeof payload !== "string") {
      throw new Error("Kept rows unavailable");
    }
    return payload;
  }

  async renew(id: string, leaseId: string): Promise<RenewResult> {
    const reply = await this.holder("/lease/renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, leaseId }),
    });
    if (!reply.ok) {
      const state = (reply.body as { state?: RequestState | null } | undefined)?.state;
      return { ok: false, state: state ?? undefined };
    }
    const { leaseExpiresAt } = reply.body as { leaseExpiresAt: number };
    this.renewed({ id, leaseId, leaseExpiresAt });
    return { ok: true, leaseExpiresAt };
  }

  // The broker's reservation: the attempt a result must name, and the lease deadline then.
  // `access` is the class the gate declared; the broker reserves an automatic one only as a read.
  async executing(
    id: string,
    leaseId: string,
    approval?: ApprovalAttribution,
    sensitivity?: SensitivityRecord,
    heavy?: true,
    access?: AccessMode,
  ): Promise<{ attemptId: string; leaseExpiresAt: number } | null> {
    const reply = await this.holder("/executing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, leaseId, approval, sensitivity, heavy, access }),
    });
    const body = reply.body as { attemptId?: unknown; leaseExpiresAt?: unknown } | undefined;
    return reply.ok &&
      typeof body?.attemptId === "string" &&
      typeof body.leaseExpiresAt === "number"
      ? { attemptId: body.attemptId, leaseExpiresAt: body.leaseExpiresAt }
      : null;
  }

  async withdrawExecution(id: string, leaseId: string, attemptId: string): Promise<boolean> {
    const reply = await this.holder("/execution/withdraw", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, leaseId, attemptId }),
    });
    return reply.ok;
  }

  async evaluate(
    id: string,
    leaseId: string,
    scope: string,
    key: string,
    input: EvaluationInput,
    signal: AbortSignal,
    active: ActiveEvaluator,
  ): Promise<AutoEvaluation> {
    const reply = await this.holder("/evaluate", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        leaseId,
        scope,
        // A keyless Custom server gets no key field at all.
        ...(key ? { key } : {}),
        input,
        policy: AUTO_POLICY,
        evaluator: active.config,
        cutoffs: active.cutoffs,
        builtIn: active.builtIn,
      }),
    });
    if (!reply.ok || reply.unreadable) {
      const failure = reply.ok ? undefined : evaluationFailure(reply.body);
      throw failure
        ? new EvaluatorFailure(failure)
        : new Error("Evaluator unavailable or lease lost");
    }
    return reply.body as AutoEvaluation;
  }

  // "outdated" is a broker predating the route (plugin and server update separately);
  // anything else short of a clear verdict reads as unreachable.
  async checkEvaluator(
    evaluator: EvaluatorConfig,
    key: string,
  ): Promise<EvaluatorStatus | "outdated"> {
    try {
      const res = await this.request("/evaluate/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ evaluator, ...(key ? { key } : {}) }),
      });
      if (res.status === 404) return "outdated";
      const status = res.ok ? ((await res.json()) as { status?: unknown }).status : null;
      return status === "valid" || status === "invalid" || status === "model-missing"
        ? status
        : "unavailable";
    } catch {
      return "unavailable";
    }
  }

  // Returns false when the broker did not accept the outcome (a refused lease, or a body
  // the broker dropped), so the caller never reports success on an undelivered result.
  async result(id: string, leaseId: string, body: Record<string, unknown>): Promise<boolean> {
    const reply = await this.holder("/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, leaseId, ...body }),
    });
    return reply.ok;
  }

  // Remembered at once, so the first lease call carries it; written under a generation, which a
  // granted lease call does before anything else.
  async postConnection(conn: ConnectionSnapshot): Promise<void> {
    this.snapshot = conn;
    if (this.generation === null) return;
    await this.holder("/connection", connectionPost(conn));
  }

  // `generation` is the one the collection started under: one finished after the lease changed
  // hands may describe a connection the holder no longer reports.
  async postSchema(schema: CollectedSchema, generation?: number): Promise<void> {
    if (generation !== undefined && generation !== this.generation) return;
    await this.holder("/schema", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(schema),
    });
  }

  async touchSchema(): Promise<void> {
    await this.holder("/schema/touch", { method: "POST" });
  }

  // Created once per installation and shared by its tabs, so a reload or a tab takeover is the
  // same host. Read back after writing: two tabs writing at once both keep the stored one.
  private identity(): Promise<string> {
    this.hostId ??= (async () => {
      const stored = await this.storage.get<string>({ key: HOST_ID_KEY });
      if (typeof stored === "string" && HOST_ID.test(stored)) return stored;
      // getRandomValues, not randomUUID: some Beekeeper frames are not a secure context.
      const created = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      await this.storage.set({ key: HOST_ID_KEY, value: created });
      const back = await this.storage.get<string>({ key: HOST_ID_KEY });
      return typeof back === "string" && HOST_ID.test(back) ? back : created;
    })().catch((err: unknown) => {
      this.hostId = null;
      throw err;
    });
    return this.hostId;
  }

  // One lease call at a time, whichever route needs a generation first.
  private lease(): Promise<Answer> {
    this.leasing ??= (async () => {
      try {
        const reply = await this.read(
          await this.request("/host/lease", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(this.name ? { name: this.name } : {}),
              ...(this.snapshot ? { connection: this.snapshot } : {}),
            }),
          }),
        );
        const body = reply.body as
          | { held?: unknown; generation?: unknown; settling?: unknown }
          | undefined;
        if (reply.ok && body?.held === true && typeof body.generation === "number") {
          // A resume writes no connection and submissions are stamped by the one on file, so the
          // generation is kept only once the post is: refused or failed, nothing was acquired.
          if (this.snapshot) {
            const posted = await this.read(
              await this.request("/connection", connectionPost(this.snapshot), body.generation),
              body.generation,
            );
            if (!posted.ok) return posted;
          }
          this.generation = body.generation;
          return reply;
        }
        // Not held: answered as a refusal, never as the 200 the route it stands for would give.
        // Standby only behind another host: `settling` waits on requests no host holds any more.
        if (!reply.ok) return reply;
        return {
          ...reply,
          ok: false,
          status: 409,
          ...(body?.held === false && body.settling !== true ? { standby: true } : {}),
        };
      } finally {
        this.leasing = null;
      }
    })();
    return this.leasing;
  }

  // A route only the lease holder may call. Without a generation it leases first and, refused,
  // answers with the lease's refusal; a generation the broker refuses is forgotten.
  private async holder(path: string, init: RequestInit = {}): Promise<Answer> {
    if (this.generation === null) {
      const lease = await this.lease();
      if (this.generation === null) return lease;
    }
    const generation: number = this.generation;
    const reply = await this.read(await this.request(path, init, generation), generation);
    if (notHolder(reply) && this.generation === generation) this.generation = null;
    return reply;
  }

  private async read(res: Response, generation?: number): Promise<Answer> {
    const answer: Answer = {
      status: res.status,
      ok: res.ok,
      serverIdentity: res.headers?.get(SERVER_IDENTITY_HEADER) ?? null,
      body: undefined,
      ...(generation !== undefined ? { generation } : {}),
    };
    if (res.status === 204) return answer;
    try {
      answer.body = await res.json();
    } catch (err) {
      const { name, message } = err instanceof Error ? err : new Error(String(err));
      answer.unreadable = { name, message };
    }
    return answer;
  }

  private async request(
    path: string,
    init: RequestInit = {},
    generation?: number,
  ): Promise<Response> {
    const hostId = await this.identity();
    return fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        "X-Gatekeeper-Host": hostId,
        ...(this.pairsByCode ? {} : { "X-Gatekeeper-Pairing": "none" }),
        ...(generation !== undefined ? { "X-Gatekeeper-Generation": String(generation) } : {}),
        Authorization: `Bearer ${this.token}`,
      },
    });
  }

  private connHeader(connectionName?: string): Record<string, string> {
    // Percent-encode: the scope key holds a control-char separator (and names can hold
    // anything), and a raw control or non-ASCII byte in a header value is rejected by Node.
    return connectionName ? { "X-Gatekeeper-Connection": encodeURIComponent(connectionName) } : {};
  }
}
