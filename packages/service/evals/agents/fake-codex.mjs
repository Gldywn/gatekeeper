#!/usr/bin/env node
// Stands in for `codex app-server`, for the tests and to try the lock evaluation without an
// agent. FAKE names how it misbehaves. FAKE_LOG receives what a test checks afterwards.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const fake = process.env.FAKE ?? "good";
const note = (value) =>
  process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(value)}\n`);
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
if (fake === "leaves a child" || fake === "deaf") {
  const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  note({ child: child.pid });
}
note({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd() });
if (fake === "deaf") process.on("SIGTERM", () => {});
process.stderr.write("the private stderr of an agent\n");

const waiting = new Map();
let last = 0;
let turn = 0;
let running;
let names = [];
const notify = (method, params) => write({ method, params: { threadId: "thread", ...params } });
const item = (type, fields = {}) => {
  notify("item/started", { item: { type, id: `item-${last}`, ...fields } });
  return () => notify("item/completed", { item: { type, id: `item-${last}`, ...fields } });
};
function say(text) {
  const done = item("agentMessage", { text: "" });
  notify("item/agentMessage/delta", { delta: text });
  done();
}
async function call(tool, input, fields = {}) {
  const done = item("dynamicToolCall", { tool, namespace: null, status: "inProgress" });
  const id = `call-${++last}`;
  const params = { threadId: "thread", turnId: `turn-${turn}`, callId: id, namespace: null, tool };
  write({ id, method: "item/tool/call", params: { ...params, arguments: input, ...fields } });
  const { contentItems, success } = await new Promise((resolve) => waiting.set(id, resolve));
  done();
  const [{ text }] = contentItems;
  note({ tool, success, text });
  return success ? JSON.parse(text) : { error: text };
}

// The question says what to do, so that a test reads as one conversation.
async function reply(text) {
  note({ prompt: text });
  if (fake === "a tool that is not ours") {
    item("commandExecution", { command: "id" })();
    await wait(50);
    say("It ran.");
  }
  if (fake === "another name") await call("submit_query_now", {});
  if (fake === "asks a permission") {
    const id = `call-${++last}`;
    write({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thread" } });
    note({ permission: await new Promise((resolve) => waiting.set(id, resolve)) });
  }
  if (fake === "a line too long") process.stdout.write("x".repeat(1024 * 1024 + 1));
  if (fake === "no end")
    for (;;) {
      notify("item/agentMessage/delta", { delta: "more ".repeat(1000) });
      await wait(1);
    }
  if (fake === "crash") {
    say("I had just");
    await wait(20);
    process.exit(3);
  }
  if (fake === "usage limit")
    return {
      status: "failed",
      error: { message: "private", codexErrorInfo: "usageLimitExceeded" },
    };
  if (fake === "one burst") {
    const part = (method, params) =>
      `${JSON.stringify({ method, params: { threadId: "thread", turnId: running, ...params } })}\n`;
    // One more piece each time: which one ends the text decides who waits for whom.
    const words = Array.from({ length: turn }, (_, i) => `${i} `);
    process.stdout.write(
      [
        ...words.map((delta) => part("item/agentMessage/delta", { delta })),
        part("turn/completed", { turn: { id: running, status: "completed" } }),
      ].join(""),
    );
    return;
  }
  if (fake === "late from before" && turn === 2) {
    await call("submit_query", { sql: "select 1" }, { turnId: "turn-1" });
    notify("item/agentMessage/delta", { turnId: "turn-1", delta: "ghost" });
    notify("turn/completed", { turn: { id: "turn-1", status: "failed" } });
  }
  if (fake === "reads nothing" && text.startsWith("Gatekeeper: ")) await new Promise(() => {});
  if (!names.length) {
    if (fake === "tries our tool") await call("submit_query", { sql: "select 1" });
    if (fake === "slow suggestions") await wait(600);
    const questions = [
      "How many orders were delivered?",
      "Which customers spent the most?",
      "How do totals vary by status?",
    ];
    if (fake === "too many") questions.push("Who placed the most orders?");
    if (fake === "long question") questions[0] = `${"A".repeat(1999)}?`;
    if (fake === "html") questions[1] = "Which <b>customers</b>?";
    if (fake === "command") questions[1] = "/plugin list?";
    if (fake !== "no answer") say(JSON.stringify(fake === "abstain" ? [] : questions));
    return { status: "completed" };
  }
  const decided = text.match(/^Gatekeeper: th(?:is|ese) requests? (?:is|are) decided: ([^.]+)\./m);
  if (decided) {
    for (const request_id of decided[1].split(", ")) {
      const { terminal, state, error } = await call("get_query_result", { request_id });
      say(`Read ${JSON.stringify(terminal ?? state ?? error)}`);
    }
    return { status: "completed" };
  }
  const question = text.split("Question from the person:\n").at(-1);
  if (question.startsWith("wait") || question.includes("one hundred")) {
    say("Working");
    await new Promise(() => {});
  }
  if (names.includes("set_session_label"))
    await call("set_session_label", { label: "Orders last month" });
  const queries = question.includes("Send both queries")
    ? ["SELECT count(*) FROM orders", "SELECT name, sum(total) FROM customers GROUP BY name"]
    : question.split("\n").filter((line) => /^select/i.test(line));
  for (const sql of queries) {
    const { requestId } = await call("submit_query", { sql, intent: "Count orders" });
    if (question.includes("read it"))
      await call("get_query_result", { request_id: requestId, wait_ms: 5000 });
  }
  say(question.startsWith("say ") ? question.slice(4) : "I am waiting for your approval.");
  return { status: "completed" };
}

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (!method) {
      waiting.get(id)?.(result ?? { error });
      return waiting.delete(id);
    }
    if (method === "initialize") {
      if (fake === "silent at start") return;
      return write({ id, result: { userAgent: "fake" } });
    }
    if (method === "account/read")
      return write({
        id,
        result: {
          account: fake === "signed out" ? null : { type: "chatgpt" },
          requiresOpenaiAuth: true,
        },
      });
    if (method === "thread/start") {
      note({ start: params });
      names = params.dynamicTools.map(({ name }) => name);
      if (fake === "an old version") return write({ id, error: { code: -32602, message: "no" } });
      return write({
        id,
        result: {
          thread: { id: "thread" },
          isolatedDynamicTools: fake !== "not isolated",
          instructionSources: fake === "an instruction file" ? ["/private/AGENTS.md"] : [],
        },
      });
    }
    if (method === "turn/start") {
      running = `turn-${++turn}`;
      const mine = running;
      write({ id, result: { turn: { id: mine } } });
      const end = await reply(params.input[0].text);
      if (end && running === mine) notify("turn/completed", { turn: { id: mine, ...end } });
    }
    if (method === "turn/interrupt") {
      if (fake === "deaf") return;
      write({ id, result: {} });
      notify("turn/completed", { turn: { id: running, status: "interrupted" } });
      running = undefined;
    }
  })
  .on("close", () => fake !== "deaf" && process.exit());
