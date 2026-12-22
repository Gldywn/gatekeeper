import { z } from "zod";
import { checks, completed, parse, probability, responseBody } from "./cloud.js";
import { type Adapter, type DecisionModel, type Input, InputOverflow } from "./decision.js";

const endpoint = "https://api.typesafe.ai/v1";
export const jevId = "jev-1.13.0";
export const jevAdapter = {
  id: jevId,
  name: "TypeSafe Jev",
  provider: "TypeSafe",
  location: "cloud",
  disclosure: "sql",
  credential: "apiKey",
  downloadBytes: null,
  state: "available",
  // Calibrated on development cases only. The holdout can reject these
  // cutoffs but must never contribute to their values.
  defaults: {
    personal_disclosure: 0.57,
    organization_disclosure: 0.29,
    action_danger: 0.65,
    secret_disclosure: 0.355,
    insufficient_context: 0.36,
  },
  connect: jev,
} satisfies Adapter;

function body({ sql, ids }: Input) {
  return JSON.stringify({ model: jevId, state: { sql }, questions: checks(ids) });
}

const result = z.object({
  ...completed,
  model: z.literal(jevId),
  answers: z.record(z.object({ type: z.literal("noul"), noul: probability }).strict()),
});

export function jev(key: string, request = fetch) {
  const call = (path: string, signal: AbortSignal, payload?: string) => {
    if (!key.trim()) throw Error();
    return request(endpoint + path, {
      method: payload ? "POST" : "GET",
      signal,
      redirect: "error",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: payload,
    });
  };
  return {
    id: jevId,
    batch: true,
    // UTF-8 bytes bound tokens if each token consumes at least one byte.
    // TypeSafe does not document that assumption. Leave framing room under
    // 32k per question and 64k per request even if k means 1,000.
    maxQuestion: 30_000,
    maxInput: 60_000,
    measure: (input: Input) => Buffer.byteLength(body(input)),
    async predict(input, signal) {
      const response = await call("/systemone", signal, body(input));
      if (response.status === 400) {
        const failure = JSON.parse(await responseBody(response));
        if ((failure?.error?.code ?? failure?.code) === "max_tokens_exceeded")
          throw new InputOverflow();
        throw Error();
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw Error();
      }
      const { model, answers } = parse(await responseBody(response), result);
      return { model, policy: input.policy, answers };
    },
    async check(signal: AbortSignal) {
      try {
        const response = await call("/models", signal);
        if (!response.ok) {
          await response.body?.cancel();
          return false;
        }
        const list = z
          .object({ models: z.array(z.object({ name: z.string() })) })
          .parse(JSON.parse(await responseBody(response)));
        return !signal.aborted && list.models.some((m) => m.name === jevId);
      } catch {
        return false;
      }
    },
  } satisfies DecisionModel & { check: (signal: AbortSignal) => Promise<boolean> };
}
