import { z } from "zod";
import { checks, completed, parse, probability, responseBody } from "./cloud.js";
import clouds from "./cloud-models.json" with { type: "json" };
import type { Adapter, DecisionModel, Input } from "./decision.js";

const endpoint = "https://generativelanguage.googleapis.com/v1beta";
export const geminiId = clouds.gemini.id;
export const geminiDefaults = {
  personal_disclosure: 0.108568,
  organization_disclosure: 0.155109,
  action_danger: 0.724203,
  secret_disclosure: 0.107092,
  insufficient_context: 0.327763,
};
const context = 262_144;
export const geminiAdapter: Adapter = {
  id: geminiId,
  name: clouds.gemini.name,
  recommended: true,
  provider: clouds.gemini.provider,
  location: "cloud",
  disclosure: "sql",
  credential: "apiKey",
  downloadBytes: null,
  state: "available",
  defaults: geminiDefaults,
  invalidKey,
  connect: gemini,
};

function body({ sql, ids }: Input) {
  return JSON.stringify({
    model: geminiId,
    input: JSON.stringify({ state: { sql } }),
    questions: checks(ids),
  });
}

// The Decisions API does not guarantee a model echo.
const result = z.object({
  ...completed,
  model: z.literal(geminiId).optional(),
  prompt_feedback: z.object({ block_reason: z.never().optional() }).optional(),
  answers: z.record(
    z
      .object({
        type: z.literal("noul"),
        noul: probability,
        confidence: probability.optional(),
      })
      .strict(),
  ),
});

async function invalidKey(response: Response) {
  if (response.status !== 400) return response.status === 401;
  const details = JSON.parse(await responseBody(response))?.error?.details;
  return (
    Array.isArray(details) &&
    details.some(
      (detail) =>
        detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
        detail.domain === "googleapis.com" &&
        detail.reason === "API_KEY_INVALID",
    )
  );
}

export function gemini(key: string, request = fetch) {
  async function call(path: string, signal: AbortSignal, payload?: string) {
    if (!key.trim()) throw Error();
    const response = await request(endpoint + path, {
      method: payload ? "POST" : "GET",
      signal,
      redirect: "error",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: payload,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error();
    }
    return responseBody(response);
  }
  return {
    id: geminiId,
    batch: true,
    maxQuestion: context,
    maxInput: context,
    // Conservative UTF-8 estimate including all instructions and framing room.
    measure: (input: Input) => Buffer.byteLength(body(input)) + 1024,
    async predict(input, signal) {
      const { model, answers } = parse(await call("/decisions", signal, body(input)), result);
      return {
        model: model ?? geminiId,
        reportedModel: model ?? null,
        policy: input.policy,
        answers,
      };
    },
    async check(signal: AbortSignal) {
      try {
        const name = `models/${geminiId}`;
        const metadata = JSON.parse(await call(`/${name}`, signal));
        return !signal.aborted && metadata?.name === name;
      } catch {
        return false;
      }
    },
  } satisfies DecisionModel & { check: (signal: AbortSignal) => Promise<boolean> };
}
