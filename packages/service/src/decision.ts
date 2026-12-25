import clouds from "./cloud-models.json" with { type: "json" };
import text from "./data-v3.json" with { type: "json" };
import { fits, type InputBudget, type ModelSql, plainInput } from "./decision-input.js";

export const policy = clouds.policy;
const { guidance, version: _version, ...questions } = text;

export { guidance, questions };
export type Concern = keyof typeof questions;
export const concerns = Object.keys(questions) as Concern[];
export type Scores = Record<Concern, number>;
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
): Promise<Input[] | null> {
  if (sql.length > maxMaskedCharacters) return null;
  const singles = concerns.map((id) => ({ sql, policy, ids: [id] }));
  const maxInput = model.batch ? model.maxQuestion : Math.min(model.maxQuestion, model.maxInput);
  if (!(await fits({ maxInput, measure: model.measure }, singles, signal))) return null;
  if (!model.batch) return singles;
  const batch = [{ sql, policy, ids: concerns }];
  return (await fits(model, batch, signal)) ? batch : null;
}

export type Evaluation =
  | { status: "unavailable"; reason: "input" | "size" | "cancelled" | "provider" }
  | {
      status: "complete";
      model: string;
      reportedModel?: string | null;
      policy: string;
      scores: Scores;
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
  if (
    evaluation.status !== "complete" ||
    evaluation.model !== model ||
    evaluation.policy !== policy ||
    !exact(evaluation.scores, concerns) ||
    !exact(thresholds, concerns)
  )
    return null;
  return concerns.filter((id) => evaluation.scores[id] >= thresholds[id]);
}

export async function evaluate(
  model: DecisionModel,
  sql: ModelSql | null,
  deadline: number,
  signal: AbortSignal,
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
    const first = await Promise.race([planInputs(model, sql, cancel), aborted]);
    if (!first) return { status: "unavailable", reason: "size" };
    const plans = [first];
    const plain = plainInput(sql);
    if (plain) {
      const second = await Promise.race([planInputs(model, plain, cancel), aborted]);
      if (!second) return { status: "unavailable", reason: "size" };
      plans.push(second);
    }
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
          if (inputs === first) reportedModel = reply.reportedModel;
          for (const id of input.ids) scores[id] = Math.max(scores[id] ?? 0, reply.answers[id]);
        }
      }),
    );
    if (expired()) throw Error();
    return { status: "complete", model: model.id, reportedModel, policy, scores };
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
