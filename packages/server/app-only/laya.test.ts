import { once } from "node:events";
import { type AddressInfo, createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { loadPgParser } from "../../plugin/src/sql/pg/parse.js";
import { concerns, evaluate, policy } from "./decision.js";
import { laya, layaId } from "./laya.js";
import { postgresInput } from "./postgres-input.js";

it("measures every encoded question before scoring, skips overflow and ignores stale native answers", async () => {
  expect(await loadPgParser()).toBe(true);
  let length = 1025;
  let received = 0;
  let scores = 0;
  let pause = false;
  let release = () => {};
  const states = new Set<string>();
  const order: boolean[] = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const { id, score, state, instructions } = JSON.parse(line);
      states.add(state);
      order.push(score);
      received++;
      if (score) scores++;
      const value = score ? 0.12 : instructions.includes("concrete uncertainty") ? length : 1024;
      const send = () => socket.write(`${JSON.stringify({ id, value })}\n`);
      if (pause) release = send;
      else send();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const socket = createConnection((server.address() as AddressInfo).port, "127.0.0.1");
  try {
    const model = laya(socket, socket);
    const check = (id: number, signal = new AbortController().signal) =>
      evaluate(
        model,
        postgresInput(`SELECT sku FROM inventory WHERE id=${id}`),
        Date.now() + 2000,
        signal,
      );
    expect(await check(17)).toEqual({ status: "unavailable", reason: "size" });
    expect(received).toBe(5);
    expect(scores).toBe(0);
    length = 1024;
    pause = true;
    const controller = new AbortController();
    const pending = check(19, controller.signal);
    await vi.waitFor(() => expect(received).toBe(6));
    const queued = Array.from({ length: 5 }, (_, i) => {
      const cancel = new AbortController();
      const result = check(30 + i, cancel.signal);
      cancel.abort();
      return result;
    });
    for (const result of await Promise.all(queued))
      expect(result).toEqual({ status: "unavailable", reason: "cancelled" });
    controller.abort();
    expect(await pending).toEqual({ status: "unavailable", reason: "cancelled" });
    pause = false;
    release();
    expect(await check(21)).toEqual({
      status: "complete",
      model: layaId,
      policy,
      scores: Object.fromEntries(concerns.map((id) => [id, 0.12])),
    });
    expect(scores).toBe(5);
    // Five size checks, one interrupted request and ten calls for the fresh review.
    expect(received).toBe(16);
    expect([...states]).toEqual([
      JSON.stringify({ state: { sql: "SELECT sku FROM inventory WHERE id = $1" } }),
    ]);
    order.length = 0;
    const results = await Promise.all([check(22), check(23)]);
    expect(results.map((result) => result.status)).toEqual(["complete", "complete"]);
    const review = [...Array(5).fill(false), ...Array(5).fill(true)];
    expect(order).toEqual([...review, ...review]);
  } finally {
    socket.destroy();
    server.close();
  }
});
