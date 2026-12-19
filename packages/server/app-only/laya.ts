import { Socket } from "node:net";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { checks } from "./cloud.js";
import type { Adapter, DecisionModel, Input } from "./decision.js";

export const layaId = "laya-multilingual-573da8e67f7c";
export const layaDefaults = {
  personal_disclosure: 0,
  organization_disclosure: 0.042462,
  action_danger: 0,
  secret_disclosure: 0.225763,
  insufficient_context: 0.17657,
};
export const layaAdapter: Adapter = {
  id: layaId,
  name: "Laya",
  provider: "FluidInference",
  location: "local",
  disclosure: "none",
  credential: null,
  downloadBytes: null,
  state: "available",
  defaults: layaDefaults,
  connect: localModel,
};

let channel: Socket | undefined;
let native: ReturnType<typeof laya> | undefined;
export function localModel() {
  if (!native) {
    channel = new Socket({ fd: 0, readable: true, writable: true }).unref();
    native = laya(channel, channel);
  }
  return native;
}

export function releaseLocalModel() {
  if (channel?.writable) channel.write("null\n");
}

export function laya(reader: Readable, writer: Writable) {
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
  // Only the running Core ML call can outlive cancellation. Keep all other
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
      // Each evaluation shares a signal across its ten sequential calls.
      // Let its continuation finish this review before starting another.
      setImmediate(dispatch);
    } catch {
      stop();
    }
  });

  function ask({ sql, ids }: Input, score: boolean, signal: AbortSignal) {
    return new Promise<number>((resolve, reject) => {
      if (closed || signal.aborted || ids.length !== 1 || pending.size >= 256) throw Error();
      const id = ++next;
      const abort = () => settle(null);
      const settle = (value: unknown) => {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
        if (typeof value === "number" && Number.isFinite(value)) resolve(value);
        else reject(Error());
      };
      signal.addEventListener("abort", abort, { once: true });
      pending.set(id, {
        signal,
        settle,
        send() {
          const instructions = checks(ids)[ids[0]].instructions;
          const state = JSON.stringify({ state: { sql } });
          writer.write(`${JSON.stringify({ id, score, state, instructions })}\n`);
        },
      });
      dispatch(review === signal ? id : undefined);
    });
  }
  return {
    id: layaId,
    batch: false,
    maxQuestion: 1024,
    maxInput: 1024,
    measure: (input, signal) => ask(input, false, signal),
    async predict(input, signal) {
      const value = await ask(input, true, signal);
      return { model: layaId, policy: input.policy, answers: { [input.ids[0]]: value } };
    },
  } satisfies DecisionModel;
}
