import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { checks } from "./cloud.js";
import { concerns, evaluate, policy, type Scores } from "./decision.js";
import { kev, kevAdapter, kevId, kevLimit } from "./kev.js";
import { ModelReviews } from "./models.js";
import { postgresInput } from "./postgres-input.js";

beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

const low = Object.fromEntries(concerns.map((id) => [id, 0.12]));

it("measures before scoring, skips overflow and ignores stale native answers", async () => {
  let length = kevLimit + 1;
  let answer: unknown = low;
  const received: { score: boolean; ids: string[] }[] = [];
  const states = new Set<string>();
  let pause = false;
  let release = () => {};
  let host: Socket | undefined;
  const server = createServer((socket) => {
    host = socket;
    createInterface({ input: socket }).on("line", (line) => {
      const { id, score, state, questions } = JSON.parse(line);
      const ids = Object.keys(questions);
      expect(questions).toEqual(checks(ids as typeof concerns));
      states.add(JSON.stringify(state));
      received.push({ score, ids });
      const value = score ? answer : ids.includes("insufficient_context") ? length : kevLimit;
      const send = () => socket.write(`${JSON.stringify({ id, value })}\n`);
      if (pause) release = send;
      else send();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const socket = createConnection((server.address() as AddressInfo).port, "127.0.0.1");
  try {
    const model = kev(socket, socket);
    const check = (id: number, signal = new AbortController().signal) =>
      evaluate(
        model,
        postgresInput(`SELECT sku FROM inventory WHERE id=${id}`),
        Date.now() + 2000,
        signal,
      );
    expect(await check(17)).toEqual({ status: "unavailable", reason: "size" });
    expect(received).toHaveLength(5);
    expect(received.some(({ score }) => score)).toBe(false);

    length = kevLimit;
    pause = true;
    const controller = new AbortController();
    const pending = check(19, controller.signal);
    await vi.waitFor(() => expect(received).toHaveLength(6));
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
    received.length = 0;
    const complete = { status: "complete", model: kevId, policy, scores: low };
    expect(await check(21)).toEqual(complete);
    // Each question alone, then all five together, then one scoring call.
    const review = [
      ...concerns.map((id) => ({ score: false, ids: [id] })),
      { score: false, ids: concerns },
      { score: true, ids: concerns },
    ];
    expect(received).toEqual(review);
    expect([...states]).toEqual([
      JSON.stringify({ sql: "SELECT sku FROM inventory WHERE id = $1" }),
    ]);
    received.length = 0;
    expect(await Promise.all([check(22), check(23)])).toEqual([complete, complete]);
    expect(received).toEqual([...review, ...review]);

    answer = "overflow";
    expect(await check(24)).toEqual({ status: "unavailable", reason: "size" });
    const { action_danger: _, ...missing } = low;
    for (const bad of [null, 0.4, missing, { ...low, other: 0 }, { ...low, action_danger: 2 }]) {
      answer = bad;
      expect(await check(25)).toEqual({ status: "unavailable", reason: "provider" });
    }
    host?.end();
    await once(socket, "end");
    expect(await check(26)).toEqual({ status: "unavailable", reason: "provider" });
  } finally {
    socket.destroy();
    server.close();
  }
});

it("holds every read while Kev has no calibrated cutoffs, even with saved ones", () => {
  expect(kevAdapter.defaults).toBeNull();
  const reviews = new ModelReviews();
  const revision = randomUUID();
  const row = {
    profileId: randomUUID(),
    leaseId: "lease",
    sql: "SELECT 1",
    expiresAt: Date.now() + 5000,
    automatic: { activation: randomUUID(), revision },
  };
  const saved = Object.fromEntries(concerns.map((id) => [id, 1]));
  for (const thresholds of [null, saved]) {
    const config = { model: kevId, key: "", revision, policy, thresholds };
    expect(reviews.plan(row, config)).toBeUndefined();
    expect(reviews.inspect("lease")).toBeNull();
    expect(reviews.covers("lease")).toBe(false);
    expect(() => reviews.automatic("lease", row.sql)).toThrow();
  }
});

it("connects through the descriptor the app passes, once", async () => {
  const server = createServer((host) => {
    createInterface({ input: host }).on("line", (line) => {
      const { id, score } = JSON.parse(line);
      host.write(`${JSON.stringify({ id, value: score ? low : 100 })}\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const channel = createConnection((server.address() as AddressInfo).port, "127.0.0.1");
  await once(channel, "connect");
  const fixture = fileURLToPath(new URL("./kev-fixture.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", fixture], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: [channel, "pipe", "inherit"],
  });
  channel.destroy();
  let output = "";
  for await (const chunk of child.stdout) output += chunk;
  expect(JSON.parse(output)).toEqual({
    result: { status: "complete", model: kevId, policy, scores: low },
    same: true,
  });
  server.close();
}, 20_000);

it("gives a read that waited for the load a full review, once and only within the wait", () => {
  const defaults = kevAdapter.defaults;
  const connect = kevAdapter.connect;
  kevAdapter.defaults = Object.fromEntries(concerns.map((id) => [id, 0.5])) as Scores;
  kevAdapter.connect = () => ({
    id: kevId,
    batch: true,
    maxQuestion: kevLimit,
    maxInput: kevLimit,
    measure: () => 100,
    predict: () => new Promise(() => {}),
  });
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  try {
    const reviews = new ModelReviews();
    const revision = randomUUID();
    const config = { model: kevId, key: "", revision, policy, thresholds: null };
    const claim = (leaseId: string) =>
      reviews.plan(
        {
          profileId: randomUUID(),
          leaseId,
          sql: "SELECT 1",
          expiresAt: Date.now() + 900_000,
          automatic: { activation: randomUUID(), revision },
        },
        config,
      );
    claim("waited");
    vi.advanceTimersByTime(59_000);
    // Until the model answers, the read stays quiet and nothing can approve it.
    expect(reviews.covers("waited")).toBe(true);
    expect(() => reviews.automatic("waited", "SELECT 1")).toThrow();
    expect(reviews.inspect("waited")).toEqual({ started: true, automatic: true });
    vi.advanceTimersByTime(29_000);
    expect(reviews.covers("waited")).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(reviews.covers("waited")).toBe(false);
    expect(reviews.inspect("waited")).toBeNull();

    claim("late");
    vi.advanceTimersByTime(60_000);
    expect(reviews.covers("late")).toBe(false);
    expect(reviews.inspect("late")).toEqual({ started: true, automatic: false });

    claim("decided");
    reviews.drop("decided");
    expect(reviews.inspect("decided")).toBeNull();
    reviews.clear();
  } finally {
    vi.useRealTimers();
    kevAdapter.defaults = defaults;
    kevAdapter.connect = connect;
  }
});
