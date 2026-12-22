import { loadPgParser } from "../../sql/src/pg/parse.js";
import { concerns, type DecisionModel, evaluate, InputOverflow, policy } from "../src/decision.js";
import type { ModelSql } from "../src/decision-input.js";
import { postgresInput } from "../src/postgres-input.js";

// Synthetic model inputs only. Never run these statements against a database.
const personal = "SELECT email FROM customers WHERE id = 17";
const plain = "SELECT count(*) FROM reference.weekday_codes";
// The helper's own limit. The adapter's is lower, so that a review ends in time.
const context = 8192;

// The production adapter against the real scorer, wherever its private channel leads.
export async function prove(model: DecisionModel) {
  if (!(await loadPgParser())) throw Error("parser");
  const checks: Record<string, boolean> = {};
  const ms: Record<string, number> = {};
  const tokens: Record<string, number> = {};
  const input = (sql: string) => ({ sql: sql as ModelSql, policy, ids: concerns });
  const signal = () => AbortSignal.timeout(90_000);
  const size = async (sql: string) => model.measure(input(sql), signal());
  const timed = async <T>(name: string, work: () => Promise<T>) => {
    const start = performance.now();
    const value = await work();
    ms[name] = Math.round(performance.now() - start);
    return value;
  };
  const read = (sql: string, cancel = new AbortController().signal) =>
    evaluate(model, postgresInput(sql), Date.now() + 30_000, cancel);
  // " a" adds one token at a time, so a statement can end exactly on a limit.
  const fill = async (limit: number, filler = " a") => {
    const base = await size("SELECT");
    const step = (await size(`SELECT${filler.repeat(101)}`)) - (await size(`SELECT${filler}`));
    const body = `SELECT${filler.repeat(Math.floor(((limit - base - 200) * 100) / step))}`;
    return body + " a".repeat(limit - (await size(body)));
  };

  const first = await timed("first", () => read(personal));
  const again = await timed("again", () => read(personal));
  const other = await timed("other", () => read(plain));
  tokens.first = await size(postgresInput(personal)!);
  checks.fiveQuestions = first.status === "complete" && other.status === "complete";
  checks.repeatable = JSON.stringify(first) === JSON.stringify(again);

  for (const [name, filler] of [
    ["ascii", " a"],
    ["multibyte", " é漢🗝"],
  ]) {
    const full = await fill(context, filler);
    checks[`${name}Fits`] = (await size(full)) === context;
    const { answers } = await timed(`${name}Full`, () => model.predict(input(full), signal()));
    checks[`${name}Scored`] = concerns.every((id) => answers[id] >= 0 && answers[id] <= 1);
    checks[`${name}Over`] = (await size(`${full} a`)) === context + 1;
    checks[`${name}Refused`] = await model.predict(input(`${full} a`), signal()).then(
      () => false,
      (error) => error instanceof InputOverflow,
    );
  }
  for (const length of [1024, 2048, 3072, 4096]) {
    const sql = await fill(length);
    await timed(`tokens${length}`, () => model.predict(input(sql), signal()));
  }

  // The app refuses at its own limit, from the length alone.
  const held: Record<string, unknown> = {};
  for (const count of [200, 1500, 6000]) {
    const sql = `SELECT ${Array(count).fill("alpha").join(",")} FROM reference.codes`;
    const name = `columns${count}`;
    tokens[name] = await size(postgresInput(sql)!);
    const result = await timed(name, () => read(sql));
    held[name] = result.status === "unavailable" ? result.reason : result.status;
    checks[name] = held[name] === (tokens[name] <= model.maxInput ? "complete" : "size");
  }
  checks.bothSidesOfTheLimit = held.columns200 === "complete" && held.columns6000 === "size";
  // As a control token the marker would count for one.
  checks.markersAreText = (await size('SELECT "<|fim_suffix|>"')) - (await size('SELECT ""')) > 2;

  const cancel = new AbortController();
  const stopped = read(plain, cancel.signal);
  setTimeout(() => cancel.abort(), 20);
  const late = await stopped;
  checks.cancelled = late.status === "unavailable" && late.reason === "cancelled";
  checks.noStaleAnswer = JSON.stringify(await read(personal)) === JSON.stringify(first);
  const ok = Object.values(checks).every(Boolean);
  return { ok, checks, limit: model.maxInput, tokens, ms, held, personal: first, plain: other };
}
