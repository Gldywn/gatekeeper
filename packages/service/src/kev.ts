import { Socket } from "node:net";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { checks } from "./cloud.js";
import {
  type Adapter,
  type DecisionModel,
  type Input,
  InputOverflow,
  type Scores,
} from "./decision.js";

declare const __MODEL_PROOF__: boolean;

// The app's native catalog pins the files and the helper behind this identifier.
export const kevId = "kev-4b-139fdd94-1001bb4d-mlx-bf16-r1";
// The helper takes 8,192 tokens, but a read that long outlasts its review. This much answers in
// time on a slower Mac too, and a longer read goes to a person at once.
export const kevLimit = 2048;
export const kevAdapter: Adapter = {
  id: kevId,
  name: "Kev-4B",
  provider: "Kev",
  location: "local",
  disclosure: "none",
  credential: null,
  downloadBytes: null,
  state: "available",
  // Not calibrated yet, so nobody can select Kev. The native test bundle can, with cutoffs that
  // flag every read whatever the scores.
  defaults:
    typeof __MODEL_PROOF__ !== "undefined" && __MODEL_PROOF__
      ? {
          personal_disclosure: 0,
          organization_disclosure: 0,
          action_danger: 0,
          secret_disclosure: 0,
          insufficient_context: 0,
        }
      : null,
  connect: localModel,
};

let native: ReturnType<typeof kev> | undefined;
export function localModel() {
  if (!native) {
    const channel = new Socket({ fd: 0, readable: true, writable: true }).unref();
    native = kev(channel, channel);
  }
  return native;
}

export function kev(reader: Readable, writer: Writable) {
  let next = 0;
  let closed = false;
  const pending = new Map<
    number,
    { signal: AbortSignal; send: () => void; settle: (value: unknown) => void }
  >();
  let active: number | undefined;
  let review: AbortSignal | undefined;
  const lines = createInterface({ input: reader });
  function stop() {
    closed = true;
    for (const { settle } of pending.values()) settle(null);
  }
  // Only the running GPU call can outlive cancellation. Keep all other
  // questions here so abort can remove them before they reach the socket.
  function dispatch(preferred?: number) {
    if (closed || active !== undefined) return;
    active = preferred ?? pending.keys().next().value;
    if (active === undefined) {
      review = undefined;
      return;
    }
    const request = pending.get(active)!;
    review = request.signal;
    request.send();
  }
  lines.on("close", stop);
  reader.on("error", stop);
  writer.on("error", stop);
  lines.on("line", (line) => {
    try {
      const { id, value } = JSON.parse(line);
      if (id !== active) return;
      active = undefined;
      pending.get(id)?.settle(value);
      // An evaluation shares one signal across its sequential calls.
      // Let its continuation finish this review before starting another.
      setImmediate(dispatch);
    } catch {
      stop();
    }
  });

  function ask({ sql, ids }: Input, score: boolean, signal: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      if (closed || signal.aborted || !ids.length || pending.size >= 256) throw Error();
      const id = ++next;
      const abort = () => settle(null);
      const settle = (value: unknown) => {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
        if (value == null) reject(Error());
        else resolve(value);
      };
      signal.addEventListener("abort", abort, { once: true });
      pending.set(id, {
        signal,
        settle,
        send() {
          writer.write(
            `${JSON.stringify({ id, score, state: { sql }, questions: checks(ids) })}\n`,
          );
        },
      });
      dispatch(review === signal ? id : undefined);
    });
  }
  return {
    id: kevId,
    batch: true,
    maxQuestion: kevLimit,
    maxInput: kevLimit,
    // The longest single question with the whole state. The state is shared, never summed.
    async measure(input, signal) {
      const tokens = await ask(input, false, signal);
      if (typeof tokens !== "number") throw Error();
      return tokens;
    },
    async predict(input, signal) {
      const answers = await ask(input, true, signal);
      if (answers === "overflow") throw new InputOverflow();
      if (typeof answers !== "object") throw Error();
      return { model: kevId, policy: input.policy, answers: answers as Scores };
    },
  } satisfies DecisionModel;
}
