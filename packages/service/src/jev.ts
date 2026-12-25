import { z } from "zod";
import { checks, completed, parse, probability, responseBody } from "./cloud.js";
import clouds from "./cloud-models.json" with { type: "json" };
import { type Adapter, type DecisionModel, type Input, InputOverflow } from "./decision.js";

const endpoint = "https://api.typesafe.ai/v1/systemone";
export const jevId = clouds.jev.id;
export const jevAdapter = {
  id: jevId,
  name: clouds.jev.name,
  provider: clouds.jev.provider,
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
  invalidKey: (response) => response.status === 401,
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
      if (!key.trim()) throw Error();
      const response = await request(endpoint, {
        method: "POST",
        signal,
        redirect: "error",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: body(input),
      });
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
  } satisfies DecisionModel;
}
