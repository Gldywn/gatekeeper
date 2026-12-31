import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type Adapter,
  concerns,
  concernsFor,
  type DecisionModel,
  type Evaluation,
  evaluate,
  type Narrowed,
  policy,
  type Scores,
  selectModel,
  settles,
} from "./decision.js";
import { geminiAdapter } from "./gemini.js";
import { jevAdapter } from "./jev.js";
import { kevAdapter } from "./kev.js";
import { type DataProperty, dataProperties } from "./marks.js";
import { postgresInput, postgresRemainder } from "./postgres-input.js";

const score = z.number().finite().min(0).max(1);
const digest = (sql: string) => createHash("sha256").update(sql).digest("hex");
const cutoffs = z
  .record(score)
  .refine(
    (v): v is Scores =>
      Object.keys(v).length === concerns.length && concerns.every((id) => Object.hasOwn(v, id)),
  );
const credentials = z
  .object({ model: z.string(), key: z.string().regex(/^[!-~]{0,4096}$/) })
  .strict();
const selection = credentials.extend({
  revision: z.string().uuid(),
  policy: z.literal(policy),
  thresholds: cutoffs.nullable(),
});

export const modelCommand = z
  .object({
    command: z.literal("model"),
    input: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("list") }).strict(),
      credentials.extend({ kind: z.literal("test") }),
      z.object({ kind: z.literal("status"), token: z.string().uuid() }).strict(),
      z.object({ kind: z.literal("clear") }).strict(),
      z.object({ kind: z.literal("drop"), leases: z.array(z.string()).max(256) }).strict(),
    ]),
  })
  .strict();

const adapters: Adapter[] = [jevAdapter, geminiAdapter, kevAdapter];
export function modelName(id: string) {
  return selectModel(adapters, id)?.name ?? id;
}

function configured({ model, key }: z.infer<typeof credentials>) {
  const adapter = selectModel(adapters, model);
  if (adapter?.state !== "available" || Boolean(adapter.credential) !== Boolean(key)) return;
  if (!adapter.defaults) return;
  return { ...adapter, defaults: adapter.defaults };
}

const REVIEW_MS = 30_000;
// The host gives up on a load after the same time.
const LOAD_MS = 60_000;
const TEST_MS = 6000;

// Only a decision proves that the key reaches this model version. A provider's
// list can leave out a version that still answers.
async function decides(model: DecisionModel, signal: AbortSignal) {
  const result = await evaluate(model, postgresInput("SELECT 1"), Date.now() + TEST_MS, signal);
  return result.status === "complete";
}

type Failure = "refused" | "unreachable" | "unknown";

function unreachable(error: unknown): boolean {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(unreachable);
  return (
    error instanceof Error &&
    "syscall" in error &&
    (error.syscall === "getaddrinfo" || error.syscall === "connect")
  );
}

// Inspect only probes. Read evaluations deliberately collapse provider errors.
async function probe(adapter: Adapter, key: string, signal: AbortSignal) {
  let reason: Failure = "unknown";
  const model = adapter.connect(key, async (url, options) => {
    const response = await fetch(url, options).catch((error: unknown) => {
      if (error instanceof Error && unreachable(error.cause)) reason = "unreachable";
      throw Error();
    });
    if (response.ok) return response;
    if ((await adapter.invalidKey?.(response)) === true) reason = "refused";
    if (!response.bodyUsed) await response.body?.cancel();
    throw Error();
  });
  const connected = await (model.check?.(signal) ?? decides(model, signal)).catch(() => false);
  if (signal.aborted) return { connected: false, reason: "unknown" as const };
  return connected ? { connected } : { connected, reason };
}

// The names the driver proved to be columns a person excluded, and the settings that said so.
export type Exempt = {
  revision: string | null;
  places: { at: number; property: DataProperty }[];
};

// Gives each settled question its own text. Only the names that changed one are relied on.
export function narrow(sql: string, { revision, places }: Exempt) {
  const narrowed: Narrowed = {};
  const relied: Exempt["places"] = [];
  for (const property of dataProperties) {
    const own = places.filter((p) => p.property === property);
    if (!own.length) continue;
    const rest = postgresRemainder(
      sql,
      own.map((p) => p.at),
    );
    if (rest === undefined) continue;
    narrowed[settles[property]] = rest;
    relied.push(...own);
  }
  return { narrowed, exempt: relied.length ? { revision, places: relied } : undefined };
}

type Check = {
  profileId: string;
  controller: AbortController;
  model: string;
  thresholds: Scores;
  begin?: (exempt?: Exempt) => void;
  // Set only when a question was narrowed or left out because of it.
  exempt?: Exempt;
  result?: Evaluation;
  automatic?: {
    activation: string;
    revision: string;
    sqlDigest: string;
    expires: number;
    until: number;
  };
};

export class ModelReviews {
  private checks = new Map<string, Check>();
  private probe?: {
    token: string;
    controller: AbortController;
    result?: Awaited<ReturnType<typeof probe>>;
  };

  constructor(private readonly answered = () => {}) {}

  clear(profileId?: string) {
    if (!profileId) {
      this.probe?.controller.abort();
      this.probe = undefined;
    }
    for (const [lease, check] of this.checks)
      if (!profileId || check.profileId === profileId) this.drop(lease);
  }

  drop(lease: string) {
    this.checks.get(lease)?.controller.abort();
    this.checks.delete(lease);
  }

  disarm(profileId: string, leaseId?: string) {
    for (const [lease, check] of this.checks)
      if (check.profileId === profileId && (leaseId === undefined || leaseId === lease))
        check.automatic = undefined;
  }

  settings(input: z.infer<typeof modelCommand>["input"]) {
    switch (input.kind) {
      case "list": {
        const available = adapters.map(
          ({ connect: _, invalidKey: _invalidKey, ...description }) => description,
        );
        return { policy, available };
      }
      case "clear":
        this.clear();
        return {};
      case "drop":
        for (const lease of input.leases) this.drop(lease);
        return {};
      case "status":
        if (input.token !== this.probe?.token) return null;
        return this.probe.result ?? { connected: null };
      case "test": {
        const adapter = configured(input);
        if (!adapter?.credential) return null;
        this.probe?.controller.abort();
        const test = { token: randomUUID(), controller: new AbortController() };
        this.probe = test;
        const limit = AbortSignal.any([test.controller.signal, AbortSignal.timeout(TEST_MS)]);
        void probe(adapter, input.key, limit).then((result) => {
          if (this.probe === test) this.probe.result = result;
        });
        return { token: test.token };
      }
    }
  }

  plan(
    row: {
      profileId: string;
      leaseId: string | null;
      sql: string;
      expiresAt: number;
      automatic?: { activation: string; revision: string };
    },
    config: unknown,
  ) {
    if (!row.leaseId || this.checks.has(row.leaseId)) return;
    const parsed = selection.safeParse(config);
    if (!parsed.success) return;
    const settings = parsed.data;
    const adapter = configured(settings);
    if (!adapter) return;
    const model = adapter.connect(settings.key);
    // A read can wait on its lease while the local model loads. Its review starts afterwards.
    const local = adapter.location === "local";
    const begins = local ? LOAD_MS : REVIEW_MS;
    const check: Check = {
      profileId: row.profileId,
      controller: new AbortController(),
      model: model.id,
      thresholds: settings.thresholds ?? adapter.defaults,
      automatic:
        row.automatic && row.automatic.revision === settings.revision
          ? {
              ...row.automatic,
              sqlDigest: digest(row.sql),
              expires: Date.now() + begins,
              until: performance.now() + begins,
            }
          : undefined,
    };
    check.begin = (exempt) => {
      if (!this.covers(row.leaseId!)) check.automatic = undefined;
      if (local && check.automatic) {
        check.automatic.expires = Date.now() + REVIEW_MS;
        check.automatic.until = performance.now() + REVIEW_MS;
      }
      const own = exempt && narrow(row.sql, exempt);
      check.exempt = own?.exempt;
      void evaluate(
        model,
        postgresInput(row.sql),
        Math.min(row.expiresAt, Date.now() + 12_000),
        check.controller.signal,
        own?.narrowed,
      ).then((result) => {
        check.result = result;
        this.answered();
      });
    };
    this.checks.set(row.leaseId, check);
    // The host names the model on the waiting read before any verdict arrives.
    return { model: model.id, name: adapter.name };
  }

  inspect(lease: string, exempt?: Exempt) {
    const check = this.checks.get(lease);
    if (!check?.begin) return null;
    const begin = check.begin;
    delete check.begin;
    begin(exempt);
    return { started: true, automatic: !!check.automatic };
  }

  covers(leaseId: string, ready?: Set<string>) {
    const check = this.checks.get(leaseId);
    return (
      !!check?.automatic &&
      (!ready || ready.has(check.automatic.activation)) &&
      check.automatic.expires > Date.now() &&
      check.automatic.until > performance.now() &&
      (!check.result || concernsFor(check.result, check.model, check.thresholds)?.length === 0)
    );
  }

  automatic(leaseId: string, sql: string) {
    const check = this.checks.get(leaseId);
    const authority = check?.automatic;
    if (
      !authority ||
      !check ||
      check.controller.signal.aborted ||
      authority.expires <= Date.now() ||
      authority.until <= performance.now() ||
      authority.sqlDigest !== digest(sql) ||
      check.result?.status !== "complete" ||
      concernsFor(check.result, check.model, check.thresholds)?.length !== 0
    )
      throw Error();
    return {
      activation: authority.activation,
      revision: authority.revision,
      sqlDigest: authority.sqlDigest,
      model: check.result.model,
      policy: check.result.policy,
      scores: check.result.scores,
      thresholds: check.thresholds,
      ...(check.result.settled && { settled: check.result.settled }),
      ...(check.exempt && { exempt: check.exempt }),
    };
  }

  snapshot(active: Set<string>) {
    const updates = [];
    for (const [leaseId, check] of this.checks) {
      if (!active.has(leaseId)) this.drop(leaseId);
      else if (check.result) {
        updates.push({
          leaseId,
          model: check.model,
          name: modelName(check.model),
          concerns: concernsFor(check.result, check.model, check.thresholds),
          reason: check.result.status === "unavailable" ? check.result.reason : undefined,
        });
      }
    }
    return updates;
  }
}
