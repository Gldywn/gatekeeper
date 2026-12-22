import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { beforeAll, expect, it, vi } from "vitest";
import { loadPgParser } from "../../sql/src/pg/parse.js";
import { concerns, evaluate, policy, type Scores } from "./decision.js";
import { kev, kevAdapter, kevId } from "./kev.js";
import { ModelReviews } from "./models.js";
import { postgresInput } from "./postgres-input.js";

// The limits are written out here on purpose: importing them would accept any change to them.
beforeAll(async () => {
  expect(await loadPgParser()).toBe(true);
});

const scores = (value: number) => Object.fromEntries(concerns.map((id) => [id, value])) as Scores;
const high = scores(0.9);
const low = scores(0.1);
const email = "SELECT email FROM customers";
const plain = "SELECT day FROM weekdays";

function connection() {
  const replies = new PassThrough();
  const sent = new PassThrough();
  const model = kev(replies, sent);
  const requests = createInterface({ input: sent });
  const write = (id: number, value: unknown) => replies.write(`${JSON.stringify({ id, value })}\n`);
  const read = (sql: string) =>
    evaluate(model, postgresInput(sql), Date.now() + 1500, new AbortController().signal);
  return { requests, model, write, read };
}

it("keeps each answer with its own statement and ignores a repeated earlier one", async () => {
  const { read, requests, write } = connection();
  let first = 0;
  requests.on("line", (line) => {
    const { id, score, state } = JSON.parse(line);
    if (!score) return write(id, 2048);
    if (state.sql.includes("weekdays")) {
      first = id;
      write(id, low);
    } else {
      write(first, low);
      write(id, high);
    }
  });
  const [a, b] = await Promise.all([read(plain), read(email)]);
  expect(first).toBeGreaterThan(0);
  expect(a).toMatchObject({ status: "complete", scores: low });
  expect(b).toMatchObject({ status: "complete", scores: high });
});

it("holds an input that is one token too long only with all the questions together", async () => {
  const { read, requests, write } = connection();
  const calls: boolean[] = [];
  requests.on("line", (line) => {
    const { id, score, questions } = JSON.parse(line);
    calls.push(score);
    write(id, score ? low : Object.keys(questions).length === 5 ? 2049 : 2048);
  });
  expect(await read(email)).toEqual({ status: "unavailable", reason: "size" });
  expect(calls).toEqual(Array(6).fill(false));
});

it("keeps at most 256 requests waiting and takes others once they are answered", async () => {
  const { model, requests, write } = connection();
  const ids: number[] = [];
  let open = false;
  requests.on("line", (line) => {
    ids.push(JSON.parse(line).id);
    if (open) write(ids.at(-1)!, 7);
  });
  const input = { sql: postgresInput(plain)!, policy, ids: concerns };
  const { signal } = new AbortController();
  const waiting = Array.from({ length: 256 }, () => model.measure(input, signal));
  await expect(model.measure(input, signal)).rejects.toThrow();
  // Only one request at a time reaches the helper.
  await vi.waitFor(() => expect(ids).toHaveLength(1));
  open = true;
  write(ids[0], 7);
  expect(await Promise.all(waiting)).toEqual(Array(256).fill(7));
  expect(await model.measure(input, signal)).toBe(7);
});

it("drops a lease with a score outstanding and keeps the next lease apart", async () => {
  const { model, requests, write } = connection();
  const before = { ...kevAdapter };
  const reviews = new ModelReviews();
  let delayed = 0;
  try {
    kevAdapter.defaults = scores(0.5);
    kevAdapter.connect = () => model;
    requests.on("line", (line) => {
      const { id, score, state } = JSON.parse(line);
      if (!score) return write(id, 100);
      if (state.sql.includes("weekdays")) delayed = id;
      else write(id, high);
    });
    const revision = randomUUID();
    const row = (leaseId: string, sql: string) => ({
      profileId: randomUUID(),
      leaseId,
      sql,
      expiresAt: Date.now() + 10_000,
      automatic: { activation: randomUUID(), revision },
    });
    const config = { model: kevId, policy, key: "", thresholds: null, revision };
    for (const wrong of [{ policy: "old" }, { model: "old" }, { thresholds: { action_danger: 1 } }])
      expect(reviews.plan(row("bad", email), { ...config, ...wrong })).toBeUndefined();
    expect(reviews.plan(row("old", plain), config)).toEqual({ model: kevId, name: "Kev-4B" });
    reviews.inspect("old");
    await vi.waitFor(() => expect(delayed).toBeGreaterThan(0));
    reviews.drop("old");
    expect(reviews.plan(row("new", email), config)).toBeTruthy();
    reviews.inspect("new");
    write(delayed, low);
    await vi.waitFor(() =>
      expect(reviews.snapshot(new Set(["new"]))[0]?.concerns).toEqual(concerns),
    );
    expect(() => reviews.automatic("old", plain)).toThrow();
    expect(() => reviews.automatic("new", email)).toThrow();
  } finally {
    reviews.clear();
    Object.assign(kevAdapter, before);
  }
});

it("counts a cloud model's thirty seconds from the claim, whenever its review starts", () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const reviews = new ModelReviews();
  try {
    for (const model of ["jev-1.13.0", "gemini-decision-2"]) {
      const revision = randomUUID();
      const row = {
        profileId: randomUUID(),
        leaseId: model,
        sql: plain,
        expiresAt: Date.now() + 900_000,
        automatic: { activation: randomUUID(), revision },
      };
      const config = { model, key: "example", policy, thresholds: null, revision };
      expect(reviews.plan(row, config)).toMatchObject({ model });
      vi.advanceTimersByTime(29_000);
      expect(reviews.inspect(model)).toEqual({ started: true, automatic: true });
      expect(reviews.covers(model)).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(reviews.covers(model)).toBe(false);
    }
  } finally {
    reviews.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
