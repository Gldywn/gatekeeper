import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, it, vi } from "vitest";
import { LEASE_MS, PROPOSAL_TTL_MS, RESULT_TTL_MS } from "./config.js";
import { concerns, policy } from "./decision.js";
import { jevId } from "./jev.js";
import * as preparation from "./preparation.js";
import { lines } from "./private.js";
import { startAppService } from "./service.js";
import * as sockets from "./socket.js";
import * as requests from "./store/requests.js";

// Random command sequences on the real service and its file, the test playing host, executor
// and agents. docs/DEVELOPMENT.md explains how to replay a failure.

type Kind = "read" | "write" | "destructive" | "unknown";
type Mode = "read" | "write" | "destructive";
type State =
  | "pending"
  | "leased"
  | "executing"
  | "approved"
  | "rejected"
  | "failed"
  | "cancelled"
  | "expired";
type Dest = "a" | "b";
type Command = { op: string } & Record<string, string | number | boolean>;
type Facts = Record<string, unknown>;

const STEPS = 60;
const OPEN_CAP = 4;
const T0 = Date.UTC(2026, 0, 5, 9);
const SQL: Record<Kind | "blocked", string> = {
  read: "SELECT status FROM invoices WHERE id = 1",
  write: "UPDATE invoices SET paid = true",
  destructive: "DELETE FROM invoices",
  unknown: "SELEKT 1",
  blocked: "SELECT 1; SELECT 2",
};
const RANK: Record<Mode, number> = { read: 0, write: 1, destructive: 2 };
const UNAVAILABLE = { status: "rejected", gatekeeperWarnings: ["Database unavailable."] };
const NOT_SENT = "The connection failed. The request was not sent.";
const CANCELLED = "The request was cancelled before it was sent.";
const thresholds = Object.fromEntries(concerns.map((id) => [id, 0.5]));
const isOpen = (state: string) =>
  state === "pending" || state === "leased" || state === "executing";
// A waiting proposal is dead from its deadline on, for every check the service makes.
const lapsed = (expiresAt: number, now: number) => expiresAt <= now;

class Broken extends Error {
  constructor(
    readonly property: string,
    detail: string,
  ) {
    super(`${property}: ${detail}`);
  }
}

function broken(property: string, detail: string, ...facts: unknown[]): never {
  throw new Broken(property, [detail, ...facts.map((fact) => JSON.stringify(fact))].join(" "));
}

const plain = (value: unknown) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function same(property: string, label: string, actual: unknown, expected: unknown) {
  if (!isDeepStrictEqual(plain(actual), plain(expected)))
    broken(property, label, { actual, expected });
}
const byJson = (x: unknown, y: unknown) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
const tick = () => new Promise((resolve) => setImmediate(resolve));
// The shrinking budget runs on the real clock, captured before any sequence fakes it.
const realNow = performance.now.bind(performance);

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The same harness as service.test.ts. Importing it from there would run that suite twice.
const { privateKey } = generateKeyPairSync("ed25519");

async function boot(dir: string, installationId: string) {
  const [control, peer] = duplexPair();
  const launch = { installationId, launchNonce: randomUUID(), childGeneration: randomUUID() };
  const sweep = vi.spyOn(requests, "sweep");
  // The relay socket is outside the request lifecycle, and transports.test.ts covers it.
  // Leaving it out lets this file run where Unix sockets are not allowed.
  const listen = vi
    .spyOn(sockets, "listenSocket")
    .mockResolvedValue({ close: async () => {} } as never);
  try {
    const app = await startAppService({
      stateDir: dir,
      socketDir: dir,
      key: privateKey,
      askKey: randomBytes(32),
      version: "1.0.0",
      control,
      launch,
    });
    const [ctx] = sweep.mock.calls[0];
    const [sessions, , accesses] = listen.mock.calls[0];
    // A small cap lets a short sequence reach the open request limit.
    ctx.maxPending = OPEN_CAP;
    const replies = lines(peer);
    let ownerLease: string | undefined;
    const send = async (input: object) => {
      peer.write(`${JSON.stringify({ input, owner: launch, ownerLease })}\n`);
      let line = (await replies.next()).value!;
      while (line === '{"changed":true}') line = (await replies.next()).value!;
      const reply = JSON.parse(line);
      if (reply?.ownerLease) ownerLease = reply.ownerLease;
      return reply;
    };
    const connect = async (secret: string) => {
      const id = accesses.authenticate(secret);
      if (!id) throw new Error("Unregistered client.");
      const [remote, local] = InMemoryTransport.createLinkedPair();
      const session = sessions.open(local, id);
      if (!session) throw new Error("Session refused.");
      await session.connected;
      const client = new Client({ name: "lifecycle", version: "1" });
      await client.connect(remote);
      await client.callTool({ name: "set_session_label", arguments: { label: "Lifecycle" } });
      return client;
    };
    return { app, ctx, accesses, peer, send, connect };
  } finally {
    sweep.mockRestore();
    listen.mockRestore();
  }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name, arguments: args });
  const [{ text }] = reply.content as { text: string }[];
  return reply.isError ? { error: text } : JSON.parse(text);
}

interface Auto {
  activation: string;
  revision: string;
}
interface Destination {
  id: Dest;
  name: string;
  revision: string;
  readOnly: boolean;
  present: boolean;
  mode: Mode;
  // Counts the resets the model expects. The service must rotate the generation on each.
  epoch: number;
  seen: number;
  generation?: string;
  auto?: Auto;
}
interface Grant {
  reg: number;
  dest: Dest;
  revision: string;
  allowed: boolean;
  generation?: string;
}
// The binding fields of a claim reply, as the host reads them from the card it shows.
interface Card {
  requestId: string;
  leaseId: string;
  sql: string;
  profileId: string;
  destinationRevision: string;
  registrationId: string;
  generation: string;
}
type Bound = Facts & {
  leaseId: string;
  attemptId: string;
  verdict: Kind;
  access: Mode;
  source: "human" | "automatic";
  modeGeneration?: string;
};
interface Attempt {
  bound: Bound;
  source: "human" | "automatic";
  access: Mode;
  epoch?: number;
  dispatched: boolean;
}
interface Check {
  dest: Dest;
  automatic?: Auto;
  plannedAt: number;
  begun: boolean;
  result?: "allow" | "hold";
  lost?: string;
}
interface Request {
  id: string;
  session: number;
  reg: number;
  kind: Kind;
  target: string;
  key?: string;
  grant?: Grant;
  dest?: Dest;
  revision?: string;
  createdAt: number;
  expiresAt: number;
  state: State;
  released: boolean;
  opening: boolean;
  decidedAt?: number;
  lease?: { id: string; until: number; reviewer: number | null };
  attempt?: Attempt;
  // Every non-null dispatch reply the service gave for this request, across attempts.
  dispatches: number;
  activation?: string;
  checked: boolean;
  access: Mode | null;
  armed: Mode | null;
  terminal?: Facts;
  sqlstate?: string;
  archived: boolean;
  cards: Card[];
  bounds: Bound[];
  // The last terminal state the agent read.
  seen?: string;
}
interface StoreRow {
  id: string;
  sql: string;
  state: State;
  lease_id: string | null;
  lease_expires_at: number | null;
  lease_holder: string | null;
  attempt_id: string | null;
  access: Mode | null;
  armed_mode: Mode | null;
  released: number;
  decided_at: number | null;
  expires_at: number;
  verdict: string | null;
  affected_rows: number | null;
  handed: number | null;
  reservation: string | null;
  source: string | null;
  authority: number;
  endings: number;
}

class Run {
  readonly dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gk-")));
  readonly installationId = randomUUID();
  service!: Awaited<ReturnType<typeof boot>>;
  reviewer = 0;
  ownerDeadline = 0;
  phase = "model";
  regs: { id: string; secret: string; live: boolean }[] = [];
  sessions: { reg: number; client: Client; live: boolean }[] = [];
  dests: Record<Dest, Destination> = {
    a: {
      id: "a",
      name: "Billing",
      revision: "1",
      readOnly: false,
      present: true,
      mode: "read",
      epoch: 0,
      seen: -1,
    },
    b: {
      id: "b",
      name: "Warehouse",
      revision: "1",
      readOnly: true,
      present: true,
      mode: "read",
      epoch: 0,
      seen: -1,
    },
  };
  grants: Grant[] = [];
  reqs: Request[] = [];
  checks = new Map<string, Check>();
  lostChecks = new Map<string, string>();
  selection = { model: jevId, key: "lifecycle-key", policy, revision: randomUUID(), thresholds };
  answer: "allow" | "hold" = "allow";
  generations = new Set<string>();
  ended = new Map<string, { state: string; decidedAt: number | null }>();

  get now() {
    return Date.now();
  }

  async start() {
    this.service = await boot(this.dir, this.installationId);
    await this.attach(true);
    this.register();
  }

  async close() {
    try {
      await this.stop();
    } finally {
      fs.rmSync(this.dir, { recursive: true, force: true });
    }
  }

  checkFor(q: Request) {
    const card = q.cards.at(-1);
    return card && this.checks.get(card.leaseId);
  }

  private host(input: object) {
    return this.service.send(input);
  }

  private profiles() {
    return Object.values(this.dests)
      .filter((d) => d.present)
      .map((d) => ({
        profileId: d.id,
        destinationRevision: d.revision,
        name: d.name,
        // Warehouse leaves protection out, which keeps it protected.
        ...(d.id === "a" && { readOnly: d.readOnly }),
      }));
  }

  private settled(q: Request, now = this.now): State {
    let state = q.state;
    if (state === "leased" && q.lease!.until < now) state = "pending";
    if (state === "executing" && q.lease!.until < now) return "failed";
    return state === "pending" && lapsed(q.expiresAt, now) ? "expired" : state;
  }

  // The queue sweeps inside each transaction. A refused review rolls its sweep back with it.
  private settle() {
    const undo: (() => void)[] = [];
    for (const q of this.reqs) {
      const next = this.settled(q);
      if (next === q.state) continue;
      const saved = { ...q };
      undo.push(() => {
        for (const key of Object.keys(q))
          if (!(key in saved)) (q as unknown as Facts)[key] = undefined;
        Object.assign(q, saved);
      });
      if (next === "pending") {
        q.state = "pending";
        q.lease = undefined;
      } else if (next === "failed")
        this.finish(q, "failed", { status: "failed", error: "execution_unknown" });
      else this.finish(q, "expired", { status: "expired" });
    }
    return () => {
      for (const restore of undo.reverse()) restore();
    };
  }

  private finish(q: Request, state: State, terminal: Facts) {
    Object.assign(q, {
      state,
      terminal,
      decidedAt: this.now,
      lease: undefined,
      attempt: undefined,
    });
  }

  private grantOf(q: Request) {
    return q.grant && this.grants.includes(q.grant) ? q.grant : undefined;
  }

  private live(q: Request) {
    const grant = this.grantOf(q);
    return !!grant && (grant.allowed ? q.released : !q.released && q.state === "pending");
  }

  private liveAllowed(q: Request) {
    return this.live(q) && !!this.grantOf(q)?.allowed;
  }

  private invalidate() {
    this.settle();
    for (const q of this.reqs)
      if ((q.state === "pending" || q.state === "leased") && !this.live(q))
        this.finish(q, "rejected", UNAVAILABLE);
  }

  private discard() {
    const now = this.now;
    this.grants = this.grants.filter(
      (g) =>
        g.allowed ||
        this.reqs.some(
          (q) => q.grant === g && q.state === "pending" && !q.released && q.expiresAt > now,
        ),
    );
  }

  private dropCheck(lease: string, reason: string) {
    if (this.checks.delete(lease)) this.lostChecks.set(lease, reason);
  }

  private dropChecks(reason: string) {
    for (const lease of [...this.checks.keys()]) this.dropCheck(lease, reason);
  }

  private learn(d: Destination, generation: string) {
    if (this.generations.has(generation))
      broken("mode-generation", "a reset kept or reused a generation", { dest: d.id, generation });
    this.generations.add(generation);
    d.generation = generation;
    d.seen = d.epoch;
  }

  private refuse(reply: unknown, undo: () => void, label: string, property = "model") {
    if (reply !== null && reply !== undefined && !(reply as { error?: string }).error)
      broken(property, `${label} accepted`, reply);
    undo();
    return true;
  }

  private async attach(fresh: boolean) {
    const reply = await this.host({
      command: "attach",
      profiles: this.profiles(),
    });
    if (!reply?.ownerLease) broken(this.phase, "attach refused", reply);
    for (const q of this.reqs) {
      if (q.state === "leased") q.lease!.until = 0;
      if (
        !fresh &&
        q.lease?.reviewer === this.reviewer &&
        q.attempt?.dispatched &&
        this.liveAllowed(q)
      ) {
        q.lease.reviewer++;
        q.lease.until = Math.max(q.lease.until, this.now + LEASE_MS);
      }
    }
    this.settle();
    for (const d of Object.values(this.dests)) {
      if (d.present) {
        d.epoch++;
        d.mode = "read";
      }
      if (fresh) d.auto = undefined;
    }
    this.dropChecks("attach");
    this.invalidate();
    if (fresh)
      for (const q of this.reqs)
        if (q.state === "pending" && q.opening)
          this.finish(q, "failed", { status: "failed", error: NOT_SENT });
    this.reviewer++;
    this.ownerDeadline = this.now + LEASE_MS;
  }

  // One message renews the host and its cards. Without `keep` the host has lost its cards.
  private async wake(keep: boolean) {
    if (this.now >= this.ownerDeadline) return this.attach(false);
    await this.maintain(keep ? this.held() : []);
  }

  async stop() {
    for (const session of this.sessions) {
      session.live = false;
      await session.client.close().catch(() => {});
    }
    this.service.peer.end();
    await this.service.app.close();
  }

  register() {
    const { registrationId, secret } = this.service.accesses.register();
    this.regs.push({ id: registrationId, secret, live: true });
  }

  async exec(cmd: Command): Promise<boolean> {
    this.phase = "model";
    const n = (key: string) => cmd[key] as number;
    switch (cmd.op) {
      case "connect": {
        const reg = this.regs[n("r")];
        if (!reg?.live || this.sessions.filter((s) => s.live).length >= 3) return false;
        this.sessions.push({
          reg: n("r"),
          client: await this.service.connect(reg.secret),
          live: true,
        });
        return true;
      }
      case "register":
        this.register();
        return true;
      case "disconnect": {
        const session = this.sessions[n("s")];
        if (!session?.live) return false;
        session.live = false;
        await session.client.close();
        await tick();
        return true;
      }
      case "submit":
        return this.submit(cmd);
      case "cancel":
      case "read":
        return this.agentCall(cmd.op, n("s"), n("q"));
      case "poll":
        return this.poll(n("s"));
      case "decide":
        return this.decide(n("g"), cmd.decision as "allow" | "decline" | "withdraw");
      case "claim":
        return this.claim(cmd.d as Dest);
      case "maintain":
        await this.maintain();
        return true;
      case "approve":
      case "reject":
      case "evaluate":
      case "auto":
        return this.review(cmd);
      case "dispatch":
      case "withdraw":
      case "resolve":
        return this.attempt(cmd);
      case "arm":
        return this.arm(cmd);
      case "autoMode":
        return this.autoMode(cmd.d as Dest, cmd.on as boolean);
      case "model":
        same(
          "model",
          "model clear",
          await this.host({ command: "model", input: { kind: "clear" } }),
          {},
        );
        for (const d of Object.values(this.dests)) d.auto = undefined;
        this.dropChecks("model");
        this.selection = { ...this.selection, revision: randomUUID() };
        return true;
      case "opening":
        return this.opening(cmd.d as Dest);
      case "lost":
        return this.opening(cmd.d as Dest, cmd.end as "failed" | "cancelled");
      case "profiles":
        return this.setProfiles(cmd.change as string);
      case "revoke":
        return this.revoke(n("r"));
      case "history":
        return this.history(cmd.d as Dest);
      case "restart":
        return this.restart(cmd.how as string);
      default:
        return this.time(cmd);
    }
  }

  private async submit(cmd: Command) {
    const s = cmd.s as number;
    const session = this.sessions[s];
    if (!session?.live) return false;
    const ref = this.reqs[cmd.ref as number];
    let kind = cmd.kind as Kind | "blocked";
    const label = (d: Destination) => (d.readOnly ? `${d.name} (read-only)` : d.name);
    let target = cmd.target === "x" ? "Nowhere" : label(this.dests[cmd.target as Dest]);
    let key: string | undefined;
    if (cmd.key === "fresh") key = randomUUID();
    else if (cmd.key !== "none") {
      if (!ref?.key || (cmd.key === "crossSession") !== (ref.session !== s)) return false;
      key = ref.key;
      kind = cmd.key === "otherSql" ? (ref.kind === "write" ? "read" : "write") : ref.kind;
      target = cmd.key === "otherTarget" ? `${ref.target} 2` : ref.target;
    }
    const now = this.now;
    const prior =
      key === undefined ? undefined : this.reqs.find((q) => q.session === s && q.key === key);
    const reply = await call(session.client, "submit_query", {
      target,
      database_ref: randomUUID(),
      sql: SQL[kind],
      ...(key && { idempotency_key: key }),
    });
    if (kind === "blocked") return this.refuse(reply, () => {}, "blocked statement");
    if (prior) {
      if (prior.kind !== kind || prior.target !== target)
        return this.refuse(reply, () => {}, "reused key", "idempotency");
      this.settle();
      if (reply.requestId !== prior.id)
        broken("idempotency", "a replay created another request", { reply, prior: prior.id });
      this.observe(prior, reply);
      return true;
    }
    const open = this.reqs.filter((q) => q.session === s && isOpen(this.settled(q, now))).length;
    if (open >= OPEN_CAP) return this.refuse(reply, () => {}, "submission over the cap");
    // A replay key from another session is a new proposal, possibly under an old bare name.
    if (
      this.grants.some(
        (g) =>
          g.reg === session.reg &&
          g.allowed &&
          this.dests[g.dest].readOnly &&
          this.dests[g.dest].name === target,
      )
    )
      return this.refuse(reply, () => {}, "incomplete label");
    this.settle();
    same("model", "new ticket", reply, {
      requestId: reply.requestId,
      state: "pending",
      createdAt: now,
      expiresAt: now + PROPOSAL_TTL_MS,
    });
    const q: Request = {
      id: reply.requestId,
      session: s,
      reg: session.reg,
      kind,
      target,
      key,
      createdAt: now,
      expiresAt: now + PROPOSAL_TTL_MS,
      state: "pending",
      released: false,
      opening: false,
      dispatches: 0,
      checked: false,
      access: null,
      armed: null,
      archived: false,
      cards: [],
      bounds: [],
    };
    this.reqs.push(q);
    const dest = Object.values(this.dests).find((d) => d.present && label(d) === target);
    if (!dest) {
      this.finish(q, "rejected", UNAVAILABLE);
      return true;
    }
    this.discard();
    let grant = this.grants.find(
      (g) => g.reg === session.reg && g.dest === dest.id && g.revision === dest.revision,
    );
    if (!grant) {
      grant = { reg: session.reg, dest: dest.id, revision: dest.revision, allowed: false };
      this.grants.push(grant);
    }
    Object.assign(q, { grant, dest: dest.id, revision: dest.revision, released: grant.allowed });
    if (kind === "read" && dest.auto) q.activation = dest.auto.activation;
    return true;
  }

  private visible(q: Request) {
    if (q.state !== "expired" && q.state !== "cancelled" && !this.live(q))
      return { state: "rejected", terminal: UNAVAILABLE };
    return { state: q.state, terminal: this.ticket(q) };
  }

  private ticket(q: Request): Facts | undefined {
    if (isOpen(q.state)) return undefined;
    const facts = q.terminal!;
    if (q.state === "failed") return { ...facts, ...(q.sqlstate && { sqlstate: q.sqlstate }) };
    if (q.state !== "approved") return facts;
    const { rows, fields, truncated, rowCount, affectedRows } = facts as {
      rows: unknown[];
      fields: unknown[];
      truncated: boolean;
      rowCount: number | null;
      affectedRows?: number;
    };
    const count = typeof rowCount === "number" ? rowCount : truncated ? undefined : rows.length;
    const changed = affectedRows === undefined ? {} : { affectedRows };
    if (q.decidedAt! <= this.now - RESULT_TTL_MS)
      return {
        status: "approved",
        purged: true,
        rows: [],
        fields: [],
        rowCount: count,
        ...changed,
      };
    return { status: "approved", rows, fields, truncated, rowCount: count, ...changed };
  }

  // Losing access hides every earlier outcome behind the same refusal, by design. Nothing else
  // may change a terminal state the agent already read.
  private changed(q: Request, state: string | undefined) {
    return !!q.seen && state !== q.seen && !(state === "rejected" && !this.live(q));
  }

  private observe(q: Request, reply: { state?: string; terminal?: unknown }) {
    if (this.changed(q, reply.state))
      broken("agent-view", "a terminal state the agent saw changed", {
        request: this.reqs.indexOf(q),
        saw: q.seen,
        now: reply.state,
      });
    const expected = this.visible(q);
    const property = q.state === "approved" || q.state === "failed" ? "receipt" : "model";
    same(
      property,
      `ticket of request ${this.reqs.indexOf(q)}`,
      {
        state: reply.state,
        terminal: reply.terminal,
      },
      expected,
    );
    if (reply.state && !isOpen(reply.state)) q.seen = reply.state;
  }

  private async agentCall(op: string, s: number, i: number) {
    const session = this.sessions[s];
    const q = this.reqs[i];
    if (!session?.live || !q) return false;
    const reply = await call(
      session.client,
      op === "cancel" ? "cancel_query" : "get_query_result",
      {
        request_id: q.id,
      },
    );
    this.settle();
    if (q.session !== s) return this.refuse(reply, () => {}, `${op} of another session's request`);
    if (op === "cancel") {
      if (q.state !== "pending" && q.state !== "leased")
        return this.refuse(reply, () => {}, "cancel");
      this.finish(q, "cancelled", { status: "cancelled", reason: CANCELLED });
    }
    this.observe(q, reply);
    return true;
  }

  private async poll(s: number) {
    const session = this.sessions[s];
    if (!session?.live) return false;
    const reply = await call(session.client, "poll_results");
    this.settle();
    const now = this.now;
    const mine = this.reqs.filter((q) => q.session === s);
    const listed = mine.filter((q) => isOpen(q.state) || q.decidedAt! > now - RESULT_TTL_MS);
    const actual = Object.fromEntries(
      (reply.results as { requestId: string; state: string }[]).map((r) => [r.requestId, r.state]),
    );
    for (const q of listed)
      if (this.changed(q, actual[q.id]))
        broken("agent-view", "a terminal state the agent saw changed", {
          request: this.reqs.indexOf(q),
          saw: q.seen,
          now: actual[q.id],
        });
    same(
      "model",
      "poll",
      { results: actual, pending: reply.pending },
      {
        results: Object.fromEntries(listed.map((q) => [q.id, this.visible(q).state])),
        pending: mine.filter((q) => isOpen(q.state) && this.visible(q).state !== "rejected").length,
      },
    );
    for (const q of listed) if (!isOpen(actual[q.id])) q.seen = actual[q.id];
    return true;
  }

  private async listGrants() {
    const reply = await this.host({ command: "grants" });
    this.settle();
    this.discard();
    const view = (g: Grant) => ({
      registrationId: this.regs[g.reg].id,
      profileId: g.dest,
      destinationRevision: g.revision,
      allowed: g.allowed ? 1 : 0,
    });
    const listed = (reply.grants as (ReturnType<typeof view> & { generation: string })[]).map(
      ({ registrationId, profileId, destinationRevision, allowed, generation }) => ({
        grant: { registrationId, profileId, destinationRevision, allowed },
        generation,
      }),
    );
    same(
      "model",
      "grants",
      listed.map((l) => l.grant).sort(byJson),
      this.grants.map(view).sort(byJson),
    );
    for (const g of this.grants)
      g.generation = listed.find((l) => isDeepStrictEqual(l.grant, view(g)))?.generation;
  }

  private async decide(index: number, decision: "allow" | "decline" | "withdraw") {
    const grant = this.grants[index];
    if (!grant) return false;
    await this.listGrants();
    if (!grant.generation) return true;
    const reply = await this.host({ command: "decide", generation: grant.generation, decision });
    this.settle();
    this.discard();
    const present = this.grants.includes(grant);
    if (decision === "allow") {
      const now = this.now;
      const released =
        present && !grant.allowed
          ? this.reqs.filter(
              (q) => q.grant === grant && q.state === "pending" && !q.released && q.expiresAt > now,
            )
          : [];
      same("model", "allow", reply, released.length ? {} : null);
      for (const q of released) q.released = true;
      if (released.length) grant.allowed = true;
      return true;
    }
    const removed = present && grant.allowed === (decision === "withdraw");
    same("model", decision, reply, removed ? {} : null);
    if (removed) {
      this.grants = this.grants.filter((g) => g !== grant);
      this.invalidate();
    }
    return true;
  }

  private async claim(d: Dest) {
    const dest = this.dests[d];
    const reply = await this.host({
      command: "claim",
      profileId: d,
      destinationRevision: dest.revision,
      model: this.selection,
    });
    const undo = this.settle();
    const now = this.now;
    const candidates = this.reqs
      .filter(
        (q) => q.state === "pending" && q.released && q.dest === d && q.revision === dest.revision,
      )
      .sort((x, y) => x.createdAt - y.createdAt);
    const oldest = candidates[0];
    if (!oldest) {
      same("model", "empty claim", reply, null);
      return true;
    }
    if (oldest.expiresAt <= now || !this.liveAllowed(oldest))
      return this.refuse(reply, undo, "claim");
    const q = candidates.find((c) => c.id === reply?.requestId && c.createdAt === oldest.createdAt);
    if (!q) broken("model", "claim returned another request", { reply, expected: oldest.id });
    if (q.kind !== "read" && (reply.automatic || reply.planned))
      broken("auto-approval", "a change or an unknown statement reached Auto mode", reply);
    const automatic =
      q.kind === "read" && q.activation && dest.auto?.activation === q.activation
        ? { ...dest.auto }
        : undefined;
    const planned =
      q.kind === "read" && !q.checked ? { model: jevId, name: "TypeSafe Jev" } : undefined;
    const until = Math.min(now + LEASE_MS, q.expiresAt);
    const card: Card = {
      requestId: reply.requestId,
      leaseId: reply.leaseId,
      sql: reply.sql,
      profileId: reply.profileId,
      destinationRevision: reply.destinationRevision,
      registrationId: reply.registrationId,
      generation: reply.generation,
    };
    same(
      "card",
      "the card shows what the agent submitted",
      { ...card, leaseId: undefined, modeGeneration: reply.modeGeneration },
      {
        requestId: q.id,
        sql: SQL[q.kind],
        profileId: d,
        destinationRevision: dest.revision,
        registrationId: this.regs[q.reg].id,
        generation: q.grant?.generation,
        modeGeneration: dest.generation,
      },
    );
    same(
      "model",
      "claim",
      {
        verdict: reply.verdict,
        mode: reply.mode,
        automatic: reply.automatic,
        planned: reply.planned,
        leaseExpiresAt: reply.leaseExpiresAt,
      },
      { verdict: q.kind, mode: dest.mode, automatic, planned, leaseExpiresAt: until },
    );
    Object.assign(q, {
      state: "leased",
      lease: { id: reply.leaseId, until, reviewer: this.reviewer },
      activation: undefined,
      checked: q.checked || !!planned,
    });
    if (planned)
      this.checks.set(reply.leaseId, {
        dest: d,
        automatic: automatic?.revision === this.selection.revision ? automatic : undefined,
        plannedAt: now,
        begun: false,
      });
    q.cards.push(card);
    return true;
  }

  private held() {
    return this.reqs.filter(
      (q) =>
        (q.state === "leased" || q.state === "executing") && q.lease?.reviewer === this.reviewer,
    );
  }

  private async maintain(held = this.held()) {
    const reply = await this.host({
      command: "maintain",
      leases: held.map((q) => ({
        requestId: q.id,
        leaseId: q.lease!.id,
        attemptId: q.attempt?.bound.attemptId ?? null,
      })),
    });
    this.settle();
    const now = this.now;
    const expected = held.map((q) => {
      if (q.state !== "leased" && q.state !== "executing") return null;
      const lease = q.lease!;
      if (lease.until <= now) {
        // A refused renewal ends the host's right to resume, even before the next sweep.
        lease.reviewer = null;
        return null;
      }
      const renewed =
        q.state === "executing" ? now + LEASE_MS : Math.min(q.expiresAt, now + LEASE_MS);
      lease.until = Math.max(lease.until, renewed);
      return lease.until;
    });
    same("model", "lease renewal", reply.deadlines, expected);
    this.ownerDeadline = now + LEASE_MS;
    same("model", "host renewal", reply.deadline, this.ownerDeadline);
    const active = new Set(held.filter((_, i) => expected[i] !== null).map((q) => q.lease!.id));
    for (const lease of [...this.checks.keys()])
      if (!active.has(lease)) this.dropCheck(lease, "inactive");
    return reply;
  }

  // What decideReview checks first for every action: the lease, its holder and the binding.
  private holds(q: Request, action: Facts) {
    return (
      !!q.lease &&
      q.lease.id === action.leaseId &&
      q.lease.reviewer === this.reviewer &&
      q.lease.until > this.now &&
      action.sql === SQL[q.kind] &&
      action.registrationId === this.regs[q.reg].id &&
      action.generation === q.grant?.generation &&
      q.released
    );
  }

  private automaticValid(q: Request, lease: string) {
    const check = this.checks.get(lease);
    const auto = this.dests[q.dest!].auto;
    return (
      !!check?.automatic &&
      check.result === "allow" &&
      this.now < check.plannedAt + LEASE_MS &&
      auto?.activation === check.automatic.activation &&
      auto.revision === check.automatic.revision
    );
  }

  private async review(cmd: Command) {
    const q = this.reqs[cmd.q as number];
    const card = q && (cmd.card === "older" ? q.cards.at(-2) : q.cards.at(-1));
    if (!card) return false;
    const dest = this.dests[q.dest!];
    const action: Facts = {
      kind: cmd.op,
      ...card,
      ...(cmd.alter === "lease" && { leaseId: "stale" }),
      ...(cmd.alter === "generation" && { generation: randomUUID() }),
      ...(cmd.alter === "registration" && { registrationId: randomUUID() }),
      ...(cmd.alter === "sql" && { sql: `${card.sql} ` }),
      source: cmd.op === "auto" ? "automatic" : "human",
    };
    if (cmd.gen === "current") action.modeGeneration = dest.generation;
    if (cmd.gen === "stale") action.modeGeneration = randomUUID();
    if (cmd.confirm) action.confirmed = true;
    if (cmd.op === "evaluate") this.answer = cmd.answer as "allow" | "hold";
    const reply = await this.host({ command: "review", action });
    const undo = this.settle();
    const now = this.now;
    const usable =
      this.holds(q, action) && q.state === "leased" && this.liveAllowed(q) && q.expiresAt > now;
    if (cmd.op === "reject") {
      if (!usable) return this.refuse(reply, undo, "reject");
      same("model", "reject", reply, {});
      this.finish(q, "rejected", { status: "rejected" });
      this.dropCheck(card.leaseId, "decided");
      return true;
    }
    if (cmd.op === "evaluate") {
      if (!usable || q.kind !== "read") return this.refuse(reply, undo, "evaluate");
      const check = this.checks.get(card.leaseId);
      if (!check || check.begun) {
        same("model", "evaluate without a check", reply, null);
        return true;
      }
      const automatic = !!check.automatic && check.plannedAt + LEASE_MS > now;
      same("model", "evaluate", reply, { started: true, automatic });
      if (!automatic) check.automatic = undefined;
      check.begun = true;
      await this.evaluation(card.leaseId, this.answer);
      check.result = this.answer;
      return true;
    }
    let access: Mode | undefined;
    let property = q.kind === "read" ? "model" : "change-approval";
    if (cmd.op === "approve" && usable) {
      const human = action.modeGeneration === dest.generation;
      if (q.kind === "read") access = "read";
      else if (q.kind === "unknown") access = human && cmd.confirm ? dest.mode : undefined;
      else access = human && RANK[dest.mode] >= RANK[q.kind] ? q.kind : undefined;
    }
    if (cmd.op === "auto") {
      const reason = this.checks.get(card.leaseId)?.lost ?? this.lostChecks.get(card.leaseId);
      property =
        q.kind !== "read"
          ? "auto-approval"
          : reason === "autoMode" || reason === "model" || !dest.auto
            ? "auto-invalidated"
            : "model";
      if (usable && q.kind === "read" && this.automaticValid(q, card.leaseId)) access = "read";
    }
    if (!access) return this.refuse(reply, undo, cmd.op, property);
    if (!reply?.bound) broken("model", `${cmd.op} refused`, reply);
    const bound = reply.bound as Bound;
    const { kind: _, confirmed: __, modeGeneration: ___, ...binding } = action;
    if (typeof bound.attemptId !== "string" || !bound.attemptId)
      broken(property, `${cmd.op} gave no attempt`, bound);
    same(property, `${cmd.op} binding`, bound, {
      ...binding,
      attemptId: bound.attemptId,
      verdict: q.kind,
      access,
      ...(q.kind !== "read" && { modeGeneration: dest.generation }),
    });
    Object.assign(q, {
      state: "executing",
      lease: { ...q.lease!, until: Math.max(q.lease!.until, now + LEASE_MS) },
      attempt: {
        bound,
        source: bound.source,
        access,
        epoch: q.kind === "read" ? undefined : dest.epoch,
        dispatched: false,
      },
      access,
      armed: dest.mode,
    });
    q.bounds.push(bound);
    if (cmd.op === "approve") this.dropCheck(card.leaseId, "decided");
    return true;
  }

  private async evaluation(lease: string, answer: string) {
    for (let i = 0; i < 100; i++) {
      await tick();
      const { reviews } = await this.maintain();
      const review = (reviews as { leaseId: string; concerns: unknown }[]).find(
        (r) => r.leaseId === lease,
      );
      if (review)
        return same("model", "model check", review.concerns, answer === "allow" ? [] : concerns);
    }
    broken("model", "the model check never finished", lease);
  }

  private outcome(name: string): Facts {
    const fields = [{ name: "status", typeOid: 25 }];
    switch (name) {
      case "rows":
        return { status: "approved", rows: [["paid"]], fields, truncated: false, rowCount: 1 };
      case "cut":
        return { status: "approved", rows: [["paid"]], fields, truncated: true, rowCount: null };
      case "commit":
        return {
          status: "approved",
          rows: [],
          fields: [],
          truncated: false,
          rowCount: 0,
          affectedRows: 2,
        };
      case "badCount":
        return { status: "approved", rows: [["paid"]], fields, truncated: false, rowCount: 2 };
      case "notSent":
        return {
          status: "failed",
          error: "The connection check failed or approval authority changed before execution.",
        };
      case "stop":
        return { status: "failed", error: "Stop requested", sqlstate: "57014" };
      case "dbError":
        return { status: "failed", error: "The query failed at execution.", sqlstate: "42703" };
      default:
        return { status: "failed", error: "execution_unknown" };
    }
  }

  private async attempt(cmd: Command) {
    const q = this.reqs[cmd.q as number];
    const bound = q && (cmd.bound === "older" ? q.bounds.at(-2) : q.bounds.at(-1));
    if (!bound) return false;
    const dest = this.dests[q.dest!];
    const action: Facts = { ...bound, kind: cmd.op };
    const outcome = this.outcome(cmd.outcome as string);
    if (cmd.op === "resolve") {
      action.outcome = outcome;
      if (cmd.archive && outcome.status === "approved")
        action.archive = randomBytes(32).toString("base64");
    }
    const reply = await this.host({ command: "review", action });
    const undo = this.settle();
    const now = this.now;
    const attempt = q.attempt;
    const current = this.holds(q, bound) && q.state === "executing" && attempt?.bound === bound;
    if (cmd.op === "dispatch") {
      const allowed =
        current &&
        this.liveAllowed(q) &&
        !attempt.dispatched &&
        q.expiresAt > now &&
        (bound.verdict === "read" || bound.modeGeneration === dest.generation) &&
        (bound.source !== "automatic" || this.automaticValid(q, bound.leaseId));
      if (!allowed) {
        const property =
          q.dispatches > 0
            ? "one-execution"
            : bound.verdict !== "read"
              ? "change-approval"
              : bound.source === "automatic"
                ? "auto-invalidated"
                : "model";
        return this.refuse(reply, undo, "dispatch", property);
      }
      if (reply?.attemptId !== bound.attemptId) broken("model", "dispatch refused", reply);
      q.dispatches++;
      if (q.dispatches > 1) broken("one-execution", "a request was dispatched twice", q.id);
      if (
        bound.verdict !== "read" &&
        !(
          attempt.source === "human" &&
          attempt.epoch === dest.epoch &&
          RANK[dest.mode] >= RANK[bound.access] &&
          (bound.access === "read" || !dest.readOnly)
        )
      )
        broken("change-approval", "a change was sent without a matching approval", bound);
      if (bound.source === "automatic" && (bound.verdict !== "read" || bound.access !== "read"))
        broken("auto-approval", "Auto mode sent a change or an unknown statement", bound);
      same("model", "dispatch deadline", reply.deadline, Math.min(q.lease!.until, q.expiresAt));
      attempt.dispatched = true;
      this.dropCheck(bound.leaseId, "decided");
      return true;
    }
    if (cmd.op === "withdraw") {
      if (!current || attempt.dispatched) return this.refuse(reply, undo, "withdraw");
      same("model", "withdraw", reply, {});
      const live = this.liveAllowed(q);
      Object.assign(q, {
        state: "leased",
        lease: {
          ...q.lease!,
          until: live ? Math.min(q.lease!.until, q.expiresAt) : q.lease!.until,
        },
        attempt: undefined,
        access: null,
        armed: null,
      });
      if (live) this.settle();
      this.dropCheck(bound.leaseId, "decided");
      if (!live) this.finish(q, "rejected", UNAVAILABLE);
      return true;
    }
    const rows = outcome.rows as unknown[][] | undefined;
    const receipt =
      outcome.status === "failed" ||
      (!!attempt?.dispatched &&
        (outcome.affectedRows === undefined || bound.access !== "read") &&
        rows!.every((row) => row.length === (outcome.fields as unknown[]).length) &&
        (outcome.truncated
          ? outcome.rowCount === null || (outcome.rowCount as number) > rows!.length
          : outcome.rowCount === rows!.length));
    if (!current || !receipt)
      return this.refuse(reply, undo, "resolve", current ? "receipt" : "model");
    same("model", "resolve", reply, {});
    const { status, ...facts } = outcome;
    if (status === "approved") {
      this.finish(q, "approved", outcome);
      q.archived = action.archive !== undefined;
    } else {
      if (!attempt.dispatched) Object.assign(q, { access: null, armed: null });
      if (facts.sqlstate && attempt.dispatched && facts.error !== "execution_unknown")
        q.sqlstate = facts.sqlstate as string;
      this.finish(q, "failed", { status, error: facts.error });
    }
    this.dropCheck(bound.leaseId, "decided");
    const row = this.service.ctx.db
      .prepare(`SELECT result_json, row_count, affected_rows,
        json_extract(policy_json, '$.sqlstate') AS sqlstate,
        EXISTS (SELECT 1 FROM results WHERE request_id = requests.id) AS kept
        FROM requests WHERE id = ?`)
      .get(q.id) as { result_json: string; row_count: number | null; affected_rows: number | null };
    same(
      "receipt",
      "stored receipt",
      { ...row, result_json: JSON.parse(row.result_json) },
      {
        result_json: status === "approved" ? facts : { error: facts.error },
        row_count: status === "approved" ? (facts.rowCount ?? -1) : null,
        affected_rows: facts.affectedRows ?? null,
        sqlstate: q.sqlstate ?? null,
        kept: q.archived ? 1 : 0,
      },
    );
    return true;
  }

  private async arm(cmd: Command) {
    const dest = this.dests[cmd.d as Dest];
    const mode = cmd.mode as Mode;
    const expected =
      cmd.expected === "current"
        ? dest.generation
        : cmd.expected === "stale"
          ? randomUUID()
          : undefined;
    const reply = await this.host({
      command: "mode",
      profileId: dest.id,
      destinationRevision: dest.revision,
      mode,
      ...(expected && { expected }),
    });
    this.settle();
    if (!dest.present || cmd.expected === "stale" || (mode !== "read" && dest.readOnly)) {
      same("model", "mode", reply, null);
      return true;
    }
    if (reply?.mode !== mode) broken("model", "mode refused", reply);
    dest.epoch++;
    dest.mode = mode;
    this.learn(dest, reply.generation);
    return true;
  }

  private async autoMode(d: Dest, on: boolean) {
    const dest = this.dests[d];
    const activation = on ? randomUUID() : null;
    const reply = await this.host({
      command: "autoMode",
      profileId: d,
      destinationRevision: dest.revision,
      activation,
      revision: this.selection.revision,
    });
    this.settle();
    same("model", "autoMode", reply, dest.present ? {} : null);
    if (!dest.present) return true;
    for (const check of this.checks.values())
      if (check.dest === d && check.automatic)
        Object.assign(check, { automatic: undefined, lost: "autoMode" });
    dest.auto = activation ? { activation, revision: this.selection.revision } : undefined;
    return true;
  }

  private async opening(d: Dest, end?: "failed" | "cancelled") {
    const dest = this.dests[d];
    const reply = await this.host({
      command: "opening",
      profileId: d,
      destinationRevision: dest.revision,
      ...(end && { end }),
    });
    this.settle();
    const now = this.now;
    const waiting = this.reqs.filter(
      (q) =>
        q.dest === d &&
        q.revision === dest.revision &&
        (q.state === "pending" || q.state === "leased") &&
        q.expiresAt > now &&
        this.liveAllowed(q),
    );
    if (!end) {
      same(
        "model",
        "opening",
        {
          pending: (reply.pending as { id: string }[]).map((p) => p.id).sort(),
          metadata: reply.metadata,
        },
        { pending: waiting.map((q) => q.id).sort(), metadata: false },
      );
      for (const q of waiting) q.opening = true;
      return true;
    }
    same("model", "connection lost", reply, {});
    for (const q of this.reqs) {
      if (
        q.dest === d &&
        q.revision === dest.revision &&
        q.state === "executing" &&
        !q.attempt?.dispatched &&
        this.liveAllowed(q)
      ) {
        q.access = null;
        q.armed = null;
        waiting.push(q);
      }
    }
    for (const q of waiting)
      this.finish(
        q,
        end,
        end === "failed"
          ? { status: "failed", error: NOT_SENT }
          : { status: "cancelled", reason: CANCELLED },
      );
    if (dest.present) {
      dest.epoch++;
      dest.mode = "read";
    }
    for (const [lease, check] of this.checks) if (check.dest === d) this.dropCheck(lease, "lost");
    return true;
  }

  private async setProfiles(change: string) {
    const was = { a: { ...this.dests.a }, b: { ...this.dests.b } };
    const { a, b } = this.dests;
    if (change === "protect") a.readOnly = true;
    else if (change === "unprotect") a.readOnly = false;
    else if (change === "revision") a.revision = String(Number(a.revision) + 1);
    else b.present = change === "restoreB";
    same(
      "model",
      "setProfiles",
      await this.host({ command: "setProfiles", profiles: this.profiles() }),
      {},
    );
    this.settle();
    for (const id of ["a", "b"] as const) {
      const d = this.dests[id];
      const moved = !was[id].present || was[id].revision !== d.revision;
      if (!d.present || moved) d.auto = undefined;
      if (d.present && (moved || was[id].readOnly !== d.readOnly)) {
        d.epoch++;
        d.mode = "read";
      }
    }
    this.grants = this.grants.filter(
      (g) => this.dests[g.dest].present && this.dests[g.dest].revision === g.revision,
    );
    this.invalidate();
    return true;
  }

  private async revoke(r: number) {
    const reg = this.regs[r];
    if (!reg?.live) return false;
    same("model", "revoke", await this.host({ command: "revoke", registrationId: reg.id }), {});
    reg.live = false;
    this.grants = this.grants.filter((g) => g.reg !== r);
    this.invalidate();
    for (const session of this.sessions)
      if (session.reg === r && session.live) {
        session.live = false;
        await session.client.close().catch(() => {});
      }
    await tick();
    return true;
  }

  private async history(d: Dest) {
    const dest = this.dests[d];
    const reply = await this.host({
      command: "history",
      profileId: d,
      destinationRevision: dest.revision,
    });
    if (!dest.present) return this.refuse(reply, () => {}, "history of a removed profile");
    const entries = this.reqs
      .filter(
        (q) =>
          q.released && q.decidedAt !== undefined && q.dest === d && q.revision === dest.revision,
      )
      .sort((x, y) => y.decidedAt! - x.decidedAt! || (x.id < y.id ? 1 : -1))
      .slice(0, 20);
    const counts = (q: Request) => {
      const facts = q.terminal as { rowCount: number | null; affectedRows?: number };
      return { rowCount: facts.rowCount, affectedRows: facts.affectedRows ?? null };
    };
    same(
      "receipt",
      "history",
      (reply.page as Facts[]).map((e) => ({
        id: e.id,
        state: e.state,
        verdict: e.verdict,
        access: e.access,
        armedMode: e.armedMode,
        ...(e.state === "approved" && { rowCount: e.rowCount, affectedRows: e.affectedRows }),
      })),
      entries.map((q) => ({
        id: q.id,
        state: q.state,
        verdict: q.kind,
        access: q.access,
        armedMode: q.armed,
        ...(q.state === "approved" && counts(q)),
      })),
    );
    return true;
  }

  private async time(cmd: Command) {
    if (cmd.op === "sweep") {
      // Runs the service's own 5-second sweep once, which moves the clock to that tick.
      if (vi.getTimerCount() !== 1)
        broken("crash", "the sweep timer is not the only pending timer");
      vi.advanceTimersToNextTimer();
      this.settle();
    } else if (cmd.op === "boundary") {
      const q = this.reqs[cmd.q as number];
      const at = cmd.which === "lease" ? q?.lease?.until : q?.expiresAt;
      if (at === undefined || at + (cmd.offset as number) <= this.now) return false;
      vi.setSystemTime(at + (cmd.offset as number));
    } else vi.setSystemTime(this.now + (cmd.ms as number));
    await this.wake(cmd.op === "sweep" || !!cmd.renew);
    return true;
  }

  private async restart(how: string) {
    this.phase = "restart";
    if (how === "clean") {
      const reply = await this.host({ command: "drain" });
      this.settle();
      if (this.reqs.some((q) => q.state === "executing")) {
        if (typeof reply?.running !== "string")
          broken("model", "drain while a request runs", reply);
        return true;
      }
      same("model", "drain", reply, { drained: true });
      for (const q of this.reqs)
        if (q.state === "pending" || q.state === "leased") this.finish(q, "rejected", UNAVAILABLE);
      this.grants = this.grants.filter((g) => g.allowed);
    }
    await this.stop();
    this.service = await boot(this.dir, this.installationId);
    this.settle();
    await this.attach(true);
    return true;
  }

  async quiesce() {
    this.phase = "model";
    const open = this.reqs.filter((q) => isOpen(q.state));
    if (open.length) {
      const until = Math.max(...open.map((q) => Math.max(q.expiresAt, q.lease?.until ?? 0))) + 1;
      vi.setSystemTime(Math.max(until, this.now));
      await this.wake(false);
      // Keep the host awake but withhold renewals until all resumed attempts expire.
      if (open.some((q) => q.state === "executing")) {
        await this.time({ op: "tick", ms: LEASE_MS - 1 });
        await this.time({ op: "tick", ms: 2 });
      }
      await this.time({ op: "sweep" });
    }
    await this.check();
    const left = this.reqs.flatMap((q, i) => (isOpen(q.state) ? [i] : []));
    if (left.length) broken("never-lost", "requests still open after every deadline", left);
    for (const [s, session] of this.sessions.entries())
      if (session.live)
        for (const [i, q] of this.reqs.entries())
          if (q.session === s) await this.agentCall("read", s, i);
  }

  async check() {
    this.checkStore();
    const { modes } = await this.host({ command: "roster" });
    same(
      this.phase,
      "connection modes",
      (modes as Facts[])
        .map((m) => ({
          profileId: m.profileId,
          destinationRevision: m.destinationRevision,
          mode: m.mode,
        }))
        .sort(byJson),
      Object.values(this.dests)
        .filter((d) => d.present)
        .map((d) => ({ profileId: d.id, destinationRevision: d.revision, mode: d.mode })),
    );
    for (const m of modes as { profileId: Dest; generation: string }[]) {
      const d = this.dests[m.profileId];
      if (d.seen !== d.epoch) this.learn(d, m.generation);
      else if (m.generation !== d.generation)
        broken("mode-generation", "a generation changed without a reset", { dest: d.id });
    }
  }

  private checkStore() {
    const now = this.now;
    const rows = this.service.ctx.db
      .prepare(`SELECT id, sql, state, lease_id, lease_expires_at, lease_holder, attempt_id, access,
        armed_mode, released, decided_at, expires_at, verdict, affected_rows,
        json_extract(policy_json, '$.handedOff') AS handed,
        json_extract(policy_json, '$.reservation') AS reservation,
        json_extract(policy_json, '$.approval.source') AS source,
        EXISTS (SELECT 1 FROM current_targets t WHERE t.request_id = requests.id) AS authority,
        (SELECT count(*) FROM audit a WHERE a.request_id = requests.id
          AND a.from_state IN ('pending', 'leased', 'executing')
          AND a.to_state IN ('approved', 'rejected', 'failed', 'cancelled', 'expired')) AS endings
        FROM requests`)
      .all() as StoreRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (rows.length !== this.reqs.length)
      broken(
        "never-lost",
        "the store and the model hold different requests",
        rows.length,
        this.reqs.length,
      );
    for (const [index, q] of this.reqs.entries()) {
      const row = byId.get(q.id);
      // Each ticket owns exactly one row: with the count check above, this matches them one to one.
      if (!row || !byId.delete(q.id)) broken("never-lost", "a ticket has no row of its own", index);
      if (row.sql !== SQL[q.kind] || row.expires_at !== q.expiresAt)
        broken("never-lost", "a row differs from what the agent submitted", index, row);
      const ended = this.ended.get(q.id);
      if (ended && (ended.state !== row.state || ended.decidedAt !== row.decided_at))
        broken("never-lost", "a terminal state changed", index, ended, row);
      if (!isOpen(row.state)) this.ended.set(q.id, { state: row.state, decidedAt: row.decided_at });
      if (row.endings !== (isOpen(row.state) ? 0 : 1))
        broken("never-lost", "terminal transitions in the audit", index, row);
      const shaped =
        row.state === "pending"
          ? row.lease_id === null && row.attempt_id === null
          : row.state === "leased"
            ? row.lease_id !== null &&
              row.lease_expires_at !== null &&
              row.lease_holder !== null &&
              row.attempt_id === null
            : row.state === "executing"
              ? row.attempt_id !== null &&
                row.lease_id !== null &&
                row.reservation !== null &&
                row.access !== null
              : row.lease_id === null && row.attempt_id === null && row.decided_at !== null;
      if (!shaped) broken("never-lost", "row shape", index, row);
      if (row.state === "leased" && row.lease_expires_at! > row.expires_at)
        broken("review-lease", "a review lease outlives its proposal", index, row);
      let effective = row.state;
      if (effective === "leased" && row.lease_expires_at! < now) effective = "pending";
      if (effective === "pending" && lapsed(row.expires_at, now)) effective = "expired";
      if ((effective === "pending" || effective === "leased") && !row.authority)
        broken("authority", "a waiting request lost its authority without a refusal", index, row);
      if (
        row.handed &&
        row.state !== "executing" &&
        row.state !== "approved" &&
        row.state !== "failed"
      )
        broken("one-execution", "a dispatched request went back to the queue", index, row);
      if (row.state === "approved" && !row.handed)
        broken("one-execution", "approved without dispatch", index);
      if (
        (row.access === "write" || row.access === "destructive") &&
        RANK[row.armed_mode!] < RANK[row.access]
      )
        broken("change-approval", "a change bound above its armed mode", index, row);
      if (row.affected_rows !== null && row.access !== "write" && row.access !== "destructive")
        broken("change-approval", "changed rows without change access", index, row);
      if (
        row.source === "automatic" &&
        (row.verdict !== "read" || (row.access ?? "read") !== "read")
      )
        broken("auto-approval", "Auto mode approved a change or an unknown statement", index, row);
      same(
        this.phase,
        `request ${index}`,
        {
          state: row.state,
          lease: row.lease_id,
          until: row.lease_expires_at,
          attempt: row.attempt_id,
          access: row.access,
          armed: row.armed_mode,
          released: row.released === 1,
          decidedAt: row.decided_at,
          dispatched: row.handed === 1,
        },
        {
          state: q.state,
          lease: q.lease?.id ?? null,
          until: q.lease?.until ?? null,
          attempt: q.state === "executing" ? q.attempt!.bound.attemptId : null,
          access: q.access,
          armed: q.armed,
          released: q.released,
          decidedAt: q.decidedAt ?? null,
          dispatched: q.dispatches > 0,
        },
      );
    }
  }
}

const KINDS = [
  "read",
  "read",
  "read",
  "write",
  "write",
  "destructive",
  "destructive",
  "unknown",
  "unknown",
] as const;
const TARGETS = ["a", "a", "a", "b", "b", "x"] as const;
const MODES = ["read", "write", "write", "destructive"] as const;
const ALTER = ["sql", "generation", "registration", "lease"] as const;

function generate(run: Run, rand: () => number): Command {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const chance = (p: number) => rand() < p;
  const where = (keep: (q: Request) => boolean) => run.reqs.flatMap((q, i) => (keep(q) ? [i] : []));
  const live = run.sessions.flatMap((s, i) => (s.live ? [i] : []));
  const regs = run.regs.flatMap((r, i) => (r.live ? [i] : []));
  const all = where(() => true);
  const open = where((q) => isOpen(q.state));
  const keyed = where((q) => q.key !== undefined);
  const leased = where((q) => q.state === "leased" && q.lease?.reviewer === run.reviewer);
  const carded = where((q) => q.cards.length > 0);
  const bounded = where((q) => q.bounds.length > 0);
  const executing = where((q) => q.state === "executing");
  const sendable = executing.filter((i) => !run.reqs[i].attempt?.dispatched);
  const sent = executing.filter((i) => run.reqs[i].attempt?.dispatched);
  const unchecked = leased.filter((i) => run.checkFor(run.reqs[i])?.begun === false);
  const checked = leased.filter((i) => run.checkFor(run.reqs[i])?.result);
  const delegated = unchecked.filter((i) => run.checkFor(run.reqs[i])?.automatic);
  const automatic = sendable.filter((i) => run.reqs[i].attempt?.source === "automatic");
  const prompts = run.grants.flatMap((g, i) => (g.allowed ? [] : [i]));
  const allowed = run.grants.flatMap((g, i) => (g.allowed ? [i] : []));
  const ready = (["a", "b"] as const).filter((d) =>
    run.reqs.some((q) => q.state === "pending" && q.released && q.dest === d),
  );
  const dest = () => (chance(0.8) ? "a" : "b");
  // A change waiting under a mode too low to approve it: arming that mode lets sequences reach dispatch.
  const needs = leased.flatMap((i) => {
    const q = run.reqs[i];
    const mode = q.kind === "unknown" ? pick(MODES) : q.kind;
    const d = run.dests[q.dest!];
    return q.kind !== "read" && !d.readOnly && d.mode !== mode ? [{ d: d.id, mode }] : [];
  });
  const options: [number, () => Command][] = [
    [
      regs.length ? (live.length ? (live.length < 3 ? 1 : 0) : 40) : 0,
      () => ({ op: "connect", r: pick(regs) }),
    ],
    [regs.length < 2 && run.regs.length < 4 ? 3 : 0, () => ({ op: "register" })],
    [live.length ? 0.5 : 0, () => ({ op: "disconnect", s: pick(live) })],
    [
      live.length && all.length < 12 ? 14 : 0,
      () => {
        const roll = rand();
        const key =
          roll < 0.65
            ? "fresh"
            : roll < 0.85
              ? "none"
              : roll < 0.93
                ? "replay"
                : roll < 0.96
                  ? "otherSql"
                  : roll < 0.98
                    ? "otherTarget"
                    : "crossSession";
        const kind = chance(0.03) ? "blocked" : pick(KINDS);
        return {
          op: "submit",
          s: pick(live),
          kind,
          target: pick(TARGETS),
          key,
          ref: keyed.length ? pick(keyed) : -1,
        };
      },
    ],
    [
      live.length && all.length ? 2 : 0,
      () => {
        const s = pick(live);
        const own = where((q) => q.session === s && isOpen(q.state));
        return { op: "cancel", s, q: own.length && chance(0.9) ? pick(own) : pick(all) };
      },
    ],
    [
      live.length && all.length ? 5 : 0,
      () => {
        const s = pick(live);
        const own = where((q) => q.session === s);
        return { op: "read", s, q: own.length && chance(0.95) ? pick(own) : pick(all) };
      },
    ],
    [live.length ? 3 : 0, () => ({ op: "poll", s: pick(live) })],
    [prompts.length ? 10 : 0, () => ({ op: "decide", g: pick(prompts), decision: "allow" })],
    [prompts.length ? 1 : 0, () => ({ op: "decide", g: pick(prompts), decision: "decline" })],
    [allowed.length ? 1 : 0, () => ({ op: "decide", g: pick(allowed), decision: "withdraw" })],
    [ready.length ? 10 : 1, () => ({ op: "claim", d: ready.length ? pick(ready) : dest() })],
    [leased.length || executing.length ? 2 : 0, () => ({ op: "maintain" })],
    [
      leased.length ? 12 : carded.length ? 1 : 0,
      () => {
        const q = leased.length && chance(0.9) ? pick(leased) : pick(carded);
        const kind = run.reqs[q].kind;
        return {
          op: "approve",
          q,
          card: chance(0.9) ? "latest" : "older",
          gen:
            kind === "read"
              ? chance(0.7)
                ? "none"
                : "current"
              : chance(0.85)
                ? "current"
                : chance(0.6)
                  ? "stale"
                  : "none",
          confirm: chance(kind === "unknown" ? 0.75 : 0.1),
          alter: chance(0.93) ? "none" : pick(ALTER),
        };
      },
    ],
    [leased.length ? 2 : 0, () => ({ op: "reject", q: pick(leased), card: "latest" })],
    [
      delegated.length ? 20 : unchecked.length ? 6 : 0,
      () => ({
        op: "evaluate",
        q: delegated.length && chance(0.8) ? pick(delegated) : pick(unchecked),
        card: "latest",
        answer: chance(0.7) ? "allow" : "hold",
      }),
    ],
    [
      checked.length ? 16 : carded.length ? 0.2 : 0,
      () => ({
        op: "auto",
        q: checked.length && chance(0.9) ? pick(checked) : pick(carded),
        card: "latest",
      }),
    ],
    [
      2,
      () => ({
        op: "arm",
        d: dest(),
        mode: pick(MODES),
        expected: chance(0.7) ? "none" : chance(0.7) ? "current" : "stale",
      }),
    ],
    [
      needs.length ? 8 : 0,
      () => ({ op: "arm", ...pick(needs), expected: chance(0.8) ? "none" : "current" }),
    ],
    [
      run.dests.a.auto ? 0.3 : 8,
      () => {
        const d = chance(0.85) ? "a" : "b";
        return { op: "autoMode", d, on: chance(run.dests[d].auto ? 0.3 : 0.95) };
      },
    ],
    [0.3, () => ({ op: "model" })],
    [
      automatic.length ? 4 : 0,
      () => {
        const d = run.reqs[pick(automatic)].dest!;
        const steps: Command[] = [
          { op: "autoMode", d, on: false },
          { op: "autoMode", d, on: true },
          { op: "model" },
          { op: "tick", ms: 30_000, renew: true },
        ];
        return pick(steps);
      },
    ],
    [
      automatic.length ? 24 : sendable.length ? 12 : bounded.length ? 1 : 0,
      () => ({
        op: "dispatch",
        q:
          automatic.length && chance(0.8)
            ? pick(automatic)
            : sendable.length && chance(0.9)
              ? pick(sendable)
              : pick(bounded),
        bound: chance(0.9) ? "latest" : "older",
      }),
    ],
    [sendable.length ? 2 : 0, () => ({ op: "withdraw", q: pick(sendable), bound: "latest" })],
    [
      sent.length ? 12 : executing.length ? 2 : bounded.length ? 0.5 : 0,
      () => {
        const q =
          sent.length && chance(0.85) ? pick(sent) : pick(executing.length ? executing : bounded);
        const attempt = run.reqs[q].attempt;
        const outcomes = !attempt?.dispatched
          ? ["notSent", "stop", "stop", "rows"]
          : attempt.access === "read"
            ? ["rows", "rows", "cut", "stop", "dbError", "unknown", "commit"]
            : ["commit", "commit", "rows", "stop", "dbError", "unknown", "badCount"];
        return {
          op: "resolve",
          q,
          bound: chance(0.95) ? "latest" : "older",
          outcome: pick(outcomes),
          archive: chance(0.5),
        };
      },
    ],
    [1, () => ({ op: "opening", d: dest() })],
    [0.7, () => ({ op: "lost", d: dest(), end: chance(0.5) ? "failed" : "cancelled" })],
    [
      1,
      () => ({
        op: "profiles",
        change: pick([
          run.dests.a.readOnly ? "unprotect" : "protect",
          "revision",
          run.dests.b.present ? "dropB" : "restoreB",
        ]),
      }),
    ],
    [regs.length ? 0.3 : 0, () => ({ op: "revoke", r: pick(regs) })],
    [1, () => ({ op: "history", d: dest() })],
    [
      4,
      () => ({
        op: "tick",
        ms: pick([1, 1_000, 5_000, 15_000, 29_000, 29_999]),
        renew: chance(0.7),
      }),
    ],
    [
      run.now - T0 < 5 * 3_600_000 ? 1 : 0,
      () => ({ op: "sleep", ms: pick([30_000, 31_000, 120_000, 600_001, 900_001]) }),
    ],
    [
      open.length ? 3 : 0,
      () => {
        const q = pick(open);
        return {
          op: "boundary",
          q,
          which: run.reqs[q].lease && chance(0.4) ? "lease" : "expiry",
          offset: pick([-1, 0, 1]),
        };
      },
    ],
    [1, () => ({ op: "sweep" })],
    [0.7, () => ({ op: "restart", how: chance(0.6) ? "eof" : "clean" })],
  ];
  let roll = rand() * options.reduce((sum, [weight]) => sum + weight, 0);
  for (const [weight, make] of options) {
    roll -= weight;
    if (roll < 0) return make();
  }
  return { op: "sweep" };
}

async function play(seed: number, commands?: Command[]) {
  // Every clock the service reads is fake, so a sequence never depends on machine speed.
  // setImmediate stays real: the test yields with it while a model check completes.
  // This state machine starts at the queue, including unreleased tickets from earlier clients.
  const verified = vi.spyOn(preparation, "verifyReference").mockImplementation(() => {});
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    now: T0,
  });
  const run = new Run();
  // The model check answers from here, with no network and no key.
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          model: jevId,
          answers: Object.fromEntries(
            concerns.map((id) => [id, { type: "noul", noul: run.answer === "allow" ? 0.1 : 0.9 }]),
          ),
        }),
      ),
  );
  const log: Command[] = [];
  try {
    await run.start();
    await run.check();
    const rand = random(seed);
    for (let step = 0; step < (commands?.length ?? STEPS); step++) {
      const command = commands ? commands[step] : generate(run, rand);
      log.push(command);
      if (await run.exec(command)) await run.check();
    }
    await run.quiesce();
    return { log };
  } catch (error) {
    const failure =
      error instanceof Broken
        ? error
        : new Broken(
            "crash",
            error instanceof Error ? (error.stack ?? error.message) : String(error),
          );
    return { log, failure };
  } finally {
    await run.close().catch(() => {});
    verified.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

// Removes ever smaller runs of commands while the same property still fails. Arguments stay
// as recorded: the failures this looks for are orderings of events.
async function shrink(log: Command[], property: string) {
  let best = log;
  let size = Math.max(1, Math.floor(best.length / 2));
  let tries = 0;
  const deadline = realNow() + 60_000;
  const spent = () => tries >= 300 || realNow() > deadline;
  while (size >= 1 && !spent()) {
    let removed = false;
    for (let start = 0; start < best.length && !spent(); ) {
      const candidate = best.slice(0, start).concat(best.slice(start + size));
      tries++;
      if ((await play(0, candidate)).failure?.property === property) {
        best = candidate;
        removed = true;
      } else start += size;
    }
    if (!removed) size = Math.floor(size / 2);
  }
  return best;
}

const sha = process.env.GITHUB_SHA;
const seed =
  (process.env.GATEKEEPER_TEST_SEED
    ? Number(process.env.GATEKEEPER_TEST_SEED)
    : sha
      ? Number.parseInt(sha.slice(0, 8), 16)
      : 1) >>> 0;
const runs = Number(process.env.GATEKEEPER_TEST_RUNS ?? 400);
const replay = process.env.GATEKEEPER_TEST_REPLAY;
const command = "pnpm --filter @gatekeeper/service test src/lifecycle.test.ts";

describe.skipIf(process.platform === "win32")("request lifecycle", () => {
  it("cannot resume a dispatched attempt after renewal failed at its deadline", async () => {
    const { failure } = await play(0, [
      { op: "connect", r: 0 },
      { op: "submit", s: 0, kind: "read", target: "a", key: "fresh", ref: -1 },
      { op: "decide", g: 0, decision: "allow" },
      { op: "claim", d: "a" },
      { op: "approve", q: 0, card: "latest", gen: "none", confirm: false, alter: "none" },
      { op: "dispatch", q: 0, bound: "latest" },
      { op: "tick", ms: 1_000, renew: false },
      { op: "tick", ms: 29_000, renew: true },
    ]);
    if (failure) throw failure;
  });

  it(
    "never sends a request twice, never loses one and runs a change only with its approval",
    async () => {
      if (replay) {
        const { failure } = await play(0, JSON.parse(fs.readFileSync(replay, "utf8")));
        if (failure) throw failure;
        return;
      }
      for (let i = 0; i < runs; i++) {
        const sequence = (seed + i) >>> 0;
        const { failure, log } = await play(sequence);
        if (!failure) continue;
        const minimal = await shrink(log, failure.property);
        const shown = (await play(0, minimal)).failure ?? failure;
        const file = join(tmpdir(), `gatekeeper-lifecycle-${sequence}.json`);
        fs.writeFileSync(file, JSON.stringify(minimal));
        throw new Error(
          [
            `Property "${shown.property}" failed in sequence ${sequence}: ${log.length} steps, shrunk to ${minimal.length}.`,
            shown.message,
            JSON.stringify(minimal),
            `Replay it: GATEKEEPER_TEST_REPLAY=${file} ${command}`,
            "Elsewhere, save the JSON line above to a file and pass that file instead.",
            `Run the whole sequence again: GATEKEEPER_TEST_SEED=${sequence} GATEKEEPER_TEST_RUNS=1 ${command}`,
          ].join("\n"),
        );
      }
    },
    runs * 5_000 + 180_000,
  );
});
