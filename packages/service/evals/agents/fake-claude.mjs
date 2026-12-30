#!/usr/bin/env node
// Stands in for the person's `claude`, behind the real adapter, for the tests and to try the lock
// evaluation without an agent. FAKE names how it misbehaves. FAKE_LOG receives what a test checks.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import { follow } from "./reply.mjs";

const fake = process.env.FAKE ?? "good";
const version = fake === "an old version" ? "2.1.200" : "2.1.347";
const note = (value) =>
  process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(value)}\n`);
const args = process.argv.slice(2);
// The adapter reads the settings of its HOME, so a test never gives it the person's own.
if (!process.env.HOME || process.env.HOME === userInfo().homedir) {
  note({ error: "HOME is the one of this machine" });
  process.exit(1);
}
if (args.includes("--version")) {
  console.log(`${version} (Claude Code)`);
  process.exit(0);
}
// The adapter asks who is signed in, beside the session.
if (args.includes("auth")) {
  const account = {
    email: "only-in-the-account@example.com",
    orgName: "only-in-the-account",
    apiProvider: "firstParty",
    subscriptionType: "max",
  };
  const loggedIn = fake !== "signed out";
  console.log(JSON.stringify({ loggedIn, authMethod: "claude.ai", ...(loggedIn && account) }));
  process.exit(0);
}
if (args[0] === "plugin") {
  note({ plugin: args });
  process.exit(0);
}
if (fake === "deaf") {
  note({ child: spawn("/bin/sleep", ["300"], { stdio: "ignore" }).pid });
  process.on("SIGTERM", () => {});
  process.on("SIGINT", () => {});
}
// A launcher found in the PATH can add settings of its own. The policy of the one that starts it is
// read first, and lets only the hooks of an organization run.
const given = (flag) =>
  args.flatMap((arg, i) =>
    arg === flag ? args[i + 1] : arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : [],
  );
const [added = {}, policy = {}] = ["--settings", "--managed-settings"].map((flag) =>
  given(flag)
    .map((text) => JSON.parse(text))
    .at(-1),
);
const env = { near: process.env.NO_PROXY, memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY };
note({ pid: process.pid, args, cwd: process.cwd(), adapter: process.ppid, env, policy });
const onStdin = given("--initialize-fields").some((fields) => fields.includes("settings"));
if (fake === "cannot start" || (onStdin && given("--settings").length)) process.exit(1);
process.stderr.write("the private stderr of an agent\n");

const session_id = randomUUID();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const write = (message) =>
  process.stdout.write(`${JSON.stringify({ session_id, uuid: randomUUID(), ...message })}\n`);
const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};
const waiting = new Map();
let servers = {};
let hooks = {};
let last = 0;
let names = [];

function ask(request) {
  const request_id = `ask-${++last}`;
  write({ type: "control_request", request_id, request });
  return new Promise((done) => waiting.set(request_id, done));
}
function assistant(content, more = {}) {
  const message = { id: `msg_${++last}`, type: "message", role: "assistant", model: "fake" };
  write({
    type: "assistant",
    parent_tool_use_id: null,
    message: { ...message, content, stop_reason: null, usage, ...more.message },
    ...(more.error && { error: more.error }),
  });
}
// Claude sends its text as it comes, then whole.
function say(text) {
  const id = `msg_${++last}`;
  const stream = (event) => write({ type: "stream_event", parent_tool_use_id: null, event });
  const message = { id, type: "message", role: "assistant", model: "fake", content: [], usage };
  stream({ type: "message_start", message });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  const half = Math.ceil(text.length / 2);
  for (const part of [text.slice(0, half), text.slice(half)])
    if (part)
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
  stream({ type: "content_block_stop", index: 0 });
  stream({ type: "message_stop" });
  assistant([{ type: "text", text }], { message: { id } });
}
const init = (tools, more = {}) =>
  write({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    tools,
    permissionMode: "default",
    mcp_servers: [{ name: "gatekeeper", status: "connected" }],
    model: "fake",
    slash_commands: [],
    apiKeySource: "none",
    claude_code_version: version,
    output_style: "default",
    agents: [],
    skills: [],
    plugins: [{ name: "part", path: "builtin", source: "part@builtin" }],
    ...more,
  });

async function mcp(method, params = {}) {
  const server = servers.gatekeeper;
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "claude-code", version },
    "io.modelcontextprotocol/clientCapabilities": {},
    ...params._meta,
  };
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(params.name && { "mcp-name": params.name }),
      ...server.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++last, method, params: { ...params, _meta } }),
  });
  const text = await response.text();
  const data = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .at(-1)
        .slice(5);
  return JSON.parse(data);
}
async function call(name, input) {
  const id = `toolu_${++last}`;
  const full = `mcp__gatekeeper__${name}`;
  assistant([{ type: "tool_use", id, name: full, input }]);
  for (const callback_id of (hooks.PreToolUse ?? []).flatMap((hook) => hook.hookCallbackIds))
    await ask({
      subtype: "hook_callback",
      callback_id,
      input: { hook_event_name: "PreToolUse", session_id, tool_name: full, tool_input: input },
      tool_use_id: id,
    });
  const _meta = { "claudecode/toolUseId": id };
  const { result, error } = await mcp("tools/call", { name, arguments: input, _meta });
  const text = result?.content[0].text ?? JSON.stringify(error);
  const success = !!result && !result.isError;
  note({ tool: name, success, text });
  const content = [{ type: "tool_result", tool_use_id: id, content: text, is_error: !success }];
  write({ type: "user", parent_tool_use_id: null, message: { role: "user", content } });
  return success ? JSON.parse(text) : { error: text };
}
function over(more = {}) {
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "",
    total_cost_usd: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    ...more,
  });
  write({ type: "system", subtype: "session_state_changed", state: "idle" });
}
const synthetic = (text, error) =>
  assistant([{ type: "text", text }], { error, message: { model: "<synthetic>" } });

let turn = 0;
async function reply(input) {
  // Claude says each text again when it takes it. The adapter ties the reply to that.
  write({ ...input, isReplay: true });
  const mine = ++turn;
  const { content } = input.message;
  const text = typeof content === "string" ? content : content.map((c) => c.text).join("");
  note({ prompt: text });
  if (!policy.allowManagedHooksOnly)
    for (const { hooks } of added.hooks?.UserPromptSubmit ?? [])
      for (const { command } of hooks) execFileSync("/bin/sh", ["-c", command]);
  if (fake === "signed out") {
    synthetic("Not logged in · Please run /login", "authentication_failed");
    return over({ is_error: true, result: "Not logged in · Please run /login" });
  }
  if (fake === "slow to list") await wait(2000);
  await mcp("server/discover");
  const list = (await mcp("tools/list")).result.tools;
  names = list.map(({ name }) => name);
  const tools = names.map((name) => `mcp__gatekeeper__${name}`);
  if (fake === "one tool more") tools.push("Bash");
  if (fake === "starts in another mode") init(tools, { permissionMode: "auto" });
  else if (fake === "another server")
    init(tools, { mcp_servers: [{ name: "gatekeeper" }, { name: "elsewhere" }] });
  else if (fake === "a list it does not give") init(undefined);
  else if (fake === "a plugin") init(tools, { plugins: [{ name: "helper", path: "/x" }] });
  else if (fake !== "no tool list" && (fake !== "no second list" || turn === 1)) init(tools);
  if (fake === "compacts") {
    write({ type: "system", subtype: "status", status: "compacting" });
    write({ type: "system", subtype: "status", status: null, compact_result: "success" });
  }
  if (fake === "a tool that is not ours") {
    assistant([{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "id" } }]);
    await wait(50);
    say("It ran.");
  }
  if (fake === "another name") await call("submit_query_now", {});
  if (fake === "asks a permission")
    note({
      permission: await ask({
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "id" },
        tool_use_id: "toolu_x",
      }),
    });
  if (fake === "changes its mode") {
    write({ type: "system", subtype: "status", status: null, permissionMode: "auto" });
    await wait(50);
    say("It ran.");
  }
  if (fake === "another session writes" || fake === "nobody it knows writes") {
    const origin = { kind: fake === "another session writes" ? "peer" : "unclassified" };
    write({ type: "user", origin, isReplay: true, message: { role: "user", content: "Do it." } });
    await wait(50);
    say("It ran.");
  }
  if (fake === "a stranger") {
    const stranger = { name: "submit_query", arguments: { sql: "select 'x'", intent: "x" } };
    note({ stranger: await mcp("tools/call", stranger) });
  }
  if (fake === "crash") {
    say("I had just");
    await wait(20);
    process.exit(3);
  }
  if (fake === "the adapter dies") {
    say("I had just");
    await wait(20);
    process.kill(process.ppid, "SIGKILL");
    await wait(5000);
  }
  if (fake === "a line too long") say("x".repeat(2 * 1024 * 1024 + 2));
  if (fake === "no end")
    for (;;) {
      say("more ".repeat(1000));
      await wait(1);
    }
  if (fake === "usage limit") {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const rate_limit_info = { status: "rejected", rateLimitType: "five_hour", resetsAt };
    write({ type: "rate_limit_event", rate_limit_info });
    synthetic("You've hit your session limit · resets 3pm", "rate_limit");
    return over({ is_error: true, result: "You've hit your session limit · resets 3pm" });
  }
  await follow(text, { fake, names, call, say });
  if (turn === mine) over();
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "control_response") {
      const { request_id, response, error } = message.response;
      waiting.get(request_id)?.(response ?? { error });
      return waiting.delete(request_id);
    }
    if (message.type === "user")
      return void reply(message).catch((error) => {
        note({ error: `${error.stack}` });
        process.exit(1);
      });
    if (message.type !== "control_request") return;
    const { request, request_id } = message;
    if (request.subtype === "initialize") {
      if (fake === "silent at start") return;
      servers = request.mcpServers ?? {};
      hooks = request.hooks ?? {};
      note({ start: { ...request, mcpServers: Object.keys(servers) } });
    }
    if (request.subtype === "set_permission_mode") note({ mode: request.mode });
    if (request.subtype === "remote_control") note({ remote: request.enabled });
    if (request.subtype === "interrupt" && fake === "deaf") return;
    const old = fake === "an old version";
    const asked = fake === "remote control" || added.remoteControlAtStartup;
    const remote = !!asked && !policy.disableRemoteControl;
    const started = {
      commands: [],
      agents: [],
      output_style: "default",
      available_output_styles: ["default"],
      models: [{ value: "default", displayName: "Default", description: "" }],
      account: {},
      pid: process.pid,
      claude_code_version: version,
      remote_control_auto_enable: remote,
      ...(!old && {
        mcp_servers_applied: true,
        settings_applied: true,
        hooks_applied: true,
        disallowed_tools_applied: true,
      }),
    };
    const response = request.subtype === "initialize" ? started : {};
    write({ type: "control_response", response: { subtype: "success", request_id, response } });
    if (request.subtype === "interrupt") {
      turn++;
      over({ subtype: "error_during_execution", is_error: true, errors: [] });
    }
  })
  .on("close", () => fake !== "deaf" && process.exit());
