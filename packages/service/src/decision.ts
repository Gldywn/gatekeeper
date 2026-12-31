import clouds from "./cloud-models.json" with { type: "json" };
import text from "./data-v4.json" with { type: "json" };
import { fits, type InputBudget, type ModelSql, plainInput } from "./decision-input.js";
import type { DataProperty } from "./marks.js";

export const policy = clouds.policy;
const { guidance, version: _version, ...questions } = text;

export { guidance, questions };
export type Concern = keyof typeof questions;
export const concerns = Object.keys(questions) as Concern[];
export type Scores = Record<Concern, number>;
// The one question a person can settle for a column with each data choice. Every other question
// always reads the whole statement.
export const settles = {
  personal_data: "identity",
  client_data: "company",
} as const satisfies Record<DataProperty, Concern>;
// What a settled question is still about. Null leaves it out.
export type Narrowed = Partial<Record<(typeof settles)[DataProperty], ModelSql | null>>;
export type Input = { sql: ModelSql; policy: string; ids: readonly Concern[] };
export type DecisionModel = InputBudget<Input> & {
  id: string;
  batch: boolean;
  maxQuestion: number;
  predict: (
    input: Input,
    signal: AbortSignal,
  ) => Promise<{
    model: string;
    reportedModel?: string | null;
    policy: string;
    answers: Record<string, number>;
  }>;
};

export class InputOverflow extends Error {}

export type Adapter = {
  id: string;
  name: string;
  provider: string;
  recommended?: boolean;
  location: "cloud" | "local";
  disclosure: "sql" | "none";
  credential: "apiKey" | null;
  downloadBytes: number | null;
  state: "available" | "download" | "unavailable";
  // Null until calibrated. Such a model cannot judge a read, whatever cutoffs were saved.
  defaults: Scores | null;
  invalidKey?: (response: Response) => boolean | Promise<boolean>;
  connect: (
    key: string,
    request?: typeof fetch,
  ) => DecisionModel & { check?: (signal: AbortSignal) => Promise<boolean> };
};

// Fits the largest reconciliation page tested, 1,000 rows of six fields.
const maxMaskedCharacters = 52_000;

export async function planInputs(
  model: DecisionModel,
  sql: ModelSql,
  signal = AbortSignal.timeout(12_000),
  ids: readonly Concern[] = concerns,
): Promise<Input[] | null> {
  if (sql.length > maxMaskedCharacters) return null;
  const singles = ids.map((id) => ({ sql, policy, ids: [id] }));
  const maxInput = model.batch ? model.maxQuestion : Math.min(model.maxQuestion, model.maxInput);
  if (!(await fits({ maxInput, measure: model.measure }, singles, signal))) return null;
  if (!model.batch) return singles;
  const batch = [{ sql, policy, ids }];
  return (await fits(model, batch, signal)) ? batch : null;
}

export type Evaluation =
  | { status: "unavailable"; reason: "input" | "size" | "cancelled" | "provider" }
  | {
      status: "complete";
      model: string;
      reportedModel?: string | null;
      policy: string;
      // Without the questions in `settled`, which nobody asked.
      scores: Scores;
      settled?: Concern[];
    };

export function selectModel<T extends Pick<DecisionModel, "id">>(
  available: readonly T[],
  id: string,
) {
  return available.find((model) => model.id === id);
}

function exact(values: Record<string, number>, ids: readonly Concern[]) {
  return (
    Object.keys(values).length === ids.length &&
    ids.every(
      (id) =>
        Object.hasOwn(values, id) &&
        Number.isFinite(values[id]) &&
        values[id] >= 0 &&
        values[id] <= 1,
    )
  );
}

export function concernsFor(
  evaluation: Evaluation,
  model: string,
  thresholds: Scores,
): Concern[] | null {
  const settled = evaluation.status === "complete" ? evaluation.settled : undefined;
  const asked = concerns.filter((id) => !settled?.includes(id));
  if (
    evaluation.status !== "complete" ||
    evaluation.model !== model ||
    evaluation.policy !== policy ||
    !exact(evaluation.scores, asked) ||
    !exact(thresholds, concerns)
  )
    return null;
  return asked.filter((id) => evaluation.scores[id] >= thresholds[id]);
}

export async function evaluate(
  model: DecisionModel,
  sql: ModelSql | null,
  deadline: number,
  signal: AbortSignal,
  narrowed: Narrowed = {},
): Promise<Evaluation> {
  const remaining = deadline - Date.now();
  if (!sql) return { status: "unavailable", reason: "input" };
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || signal.aborted)
    return { status: "unavailable", reason: "cancelled" };
  const timeout = new AbortController();
  const cancel = AbortSignal.any([signal, timeout.signal]);
  const until = performance.now() + remaining;
  const timer = setTimeout(() => timeout.abort(), remaining);
  const expired = () => cancel.aborted || Date.now() >= deadline || performance.now() >= until;
  try {
    const aborted = new Promise<never>((_, reject) => {
      cancel.addEventListener("abort", () => reject(Error()), { once: true });
    });
    const settled: Concern[] = [];
    const texts = new Map<ModelSql, Concern[]>();
    const plain = new Map<ModelSql, Concern[]>();
    // Questions that read the same text share its calls.
    const add = (to: typeof texts, text: ModelSql, ids: Concern[]) =>
      to.set(text, [...(to.get(text) ?? []), ...ids]);
    for (const id of concerns) {
      const own = id in narrowed ? narrowed[id as keyof Narrowed] : sql;
      if (own === null) settled.push(id);
      else add(texts, own ?? sql, [id]);
    }
    const plans: Input[][] = [];
    const plan = async (text: ModelSql, ids: Concern[]) => {
      const inputs = await Promise.race([planInputs(model, text, cancel, ids), aborted]);
      if (!inputs) throw new InputOverflow();
      plans.push(inputs);
    };
    for (const [text, ids] of texts) {
      await plan(text, ids);
      const other = plainInput(text);
      if (other) add(plain, other, ids);
    }
    for (const [text, ids] of plain) await plan(text, ids);
    if (expired()) throw Error();
    const scores = {} as Scores;
    let reportedModel: string | null | undefined;
    await Promise.all(
      plans.map(async (inputs) => {
        for (const input of inputs) {
          if (expired()) throw Error();
          const reply = await Promise.race([model.predict(input, cancel), aborted]);
          if (
            expired() ||
            reply.model !== model.id ||
            reply.policy !== policy ||
            !exact(reply.answers, input.ids)
          )
            throw Error();
          if (inputs === plans[0]) reportedModel = reply.reportedModel;
          for (const id of input.ids) scores[id] = Math.max(scores[id] ?? 0, reply.answers[id]);
        }
      }),
    );
    if (expired()) throw Error();
    return {
      status: "complete",
      model: model.id,
      reportedModel,
      policy,
      scores,
      ...(settled.length > 0 && { settled }),
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: expired() ? "cancelled" : error instanceof InputOverflow ? "size" : "provider",
    };
  } finally {
    clearTimeout(timer);
    // A failed call ends the other one too, even if the lease is still live.
    timeout.abort();
  }
}
