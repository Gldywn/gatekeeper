import { EventEmitter, once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { toUSVString } from "node:util";
import { z } from "zod";
import {
  ASK_IDLE_MS,
  ASK_MAX_AGENTS,
  ASK_MAX_QUERIES,
  ASK_MAX_REPLY,
  ASK_MAX_TEXT,
} from "../config.js";
import { MAX_INPUT } from "../protocol.js";
import { askTarget } from "../queue.js";
import { result } from "../review.js";
import type { ServiceSessions } from "../sessions.js";
import { listRequests } from "../store/audit.js";
import { queueTransaction, type StoreContext } from "../store/db.js";
import { getForSession } from "../store/requests.js";
import { toTicket } from "../ticket.js";
import { type AskAgent, AskFailure, type AskSession } from "./agent.js";
import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { decided, earlier, question, rules } from "./rules.js";
import { type Conversation, Conversations, type End, type Part } from "./store.js";
import { followUp, namesOf, prepare, suggest } from "./suggest.js";
import { cut, openTools } from "./tools.js";

const exact = (text: string) => !text.includes("\0") && toUSVString(text) === text;
const conversationId = z.string().uuid();
const messageId = z.number().int().positive();
const shareResult = z
  .object({
    action: z.literal("shareResult"),
    conversationId,
    requestId: z.string().min(1).max(200),
    profileId: z.string(),
    destinationRevision: z.string(),
    result: z.union([
      result,
      z
        .object({
          status: z.literal("failed"),
          error: z
            .string()
            .min(1)
            .max(16 * 1024),
        })
        .strict(),
    ]),
  })
  .strict();
type Share = z.infer<typeof shareResult>;
export const askCommand = z
  .object({
    command: z.literal("ask"),
    input: z.discriminatedUnion("action", [
      suggest,
      // The person's own environment. It can hold a sign-in, so it stays in memory.
      z
        .object({
          action: z.literal("agents"),
          paths: z.record(z.string().nullable()),
          env: z.record(z.string()),
          guard: z.array(z.string()),
        })
        .strict(),
      z
        .object({
          action: z.literal("list"),
          profileId: z.string(),
          before: z.object({ at: z.number().int(), id: conversationId }).strict().optional(),
        })
        .strict(),
      z
        .object({
          action: z.literal("open"),
          conversationId,
          from: messageId.optional(),
          before: messageId.optional(),
        })
        .strict(),
      z
        .object({
          action: z.literal("requests"),
          conversationId,
          ids: z.array(z.string().max(200)).max(64),
        })
        .strict(),
      z
        .object({
          action: z.literal("send"),
          conversationId,
          registrationId: z.string().uuid(),
          generation: z.string().uuid(),
          text: z
            .string()
            .max(ASK_MAX_TEXT)
            .refine((text) => !!text.trim() && exact(text)),
        })
        .strict(),
      z.object({ action: z.literal("stop"), conversationId }).strict(),
      z
        .object({
          action: z.literal("rename"),
          conversationId,
          title: z.string().trim().min(1).max(200).refine(exact),
        })
        .strict(),
      z.object({ action: z.literal("share"), conversationId, share: z.boolean() }).strict(),
      shareResult,
      z.object({ action: z.literal("delete"), conversationId }).strict(),
    ]),
  })
  .strict();
type Input = z.infer<typeof askCommand>["input"];
type Agents = Omit<Extract<Input, { action: "agents" }>, "action">;

const adapters: Record<string, AskAgent> = { [codex.id]: codex, [claude.id]: claude };

// A store that refuses a write must not end the service.
function detached(work: Promise<unknown>) {
  work.catch(() => console.error("[gatekeeper] Ask failed"));
}

interface Reply {
  id: number;
  parts: Part[];
  size: number;
  /** The decisions this reply is about. */
  telling: string[];
  /** The tool the agent uses now, for the window. */
  tool: string | null;
  saved: number;
  end: End | null;
}

interface Access {
  registrationId: string;
  generation: string;
}

/** A conversation with an agent process, or about to have one. */
interface Live extends Access {
  id: string;
  agent: string;
  start: AbortController;
  session?: AskSession;
  tools?: Awaited<ReturnType<typeof openTools>>;
  /** Present while a reply runs. */
  reply?: Reply;
  /** Why we ended the reply ourselves. */
  halted?: End;
  sent: number;
  idle: number;
}

export class Ask {
  /** Tells the host that a conversation changed. */
  ring?: () => void;
  private readonly live = new Map<string, Live>();
  private readonly shared = new Map<
    string,
    { conversationId: string; generation: string; until: number; text: string }
  >();
  private readonly preparing = new Map<
    string,
    {
      fingerprint: string;
      stop: AbortController;
      allowed(): boolean;
      agent: string;
    }
  >();
  /** The last process of a conversation, until it has gone. The next one takes its session. */
  private readonly leaving = new Map<string, Promise<unknown>>();
  /** Replies until their last write, even in a conversation that is already gone. */
  private readonly runs = new Set<Promise<void>>();
  private readonly conversations: Conversations;
  private readonly cwd: string;
  private readonly states: Record<string, "found" | "notFound" | "signedOut" | "unsupported"> = {};
  // The host looks for them on the first look at Ask, so a question can come before the answer.
  private agents?: Agents;
  private readonly found = new EventEmitter();
  private looking = false;
  private telling?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly ctx: StoreContext,
    private readonly ready: () => boolean,
    private readonly sessions: ServiceSessions,
    key: Buffer,
    stateDir: string,
  ) {
    this.conversations = new Conversations(ctx, key);
    // Empty and private, so that no file of the person's is near an agent.
    this.cwd = join(stateDir, "ask");
    mkdirSync(this.cwd, { recursive: true, mode: 0o700 });
    ctx.decided = this.wake;
  }

  command(input: Input): object | null {
    if (input.action === "agents") return this.find(input);
    if (input.action === "list") return this.list(input);
    if (input.action === "suggest") return this.suggest(input);
    const conversation = this.conversations.get(input.conversationId);
    if (!conversation) return null;
    const { id } = conversation;
    switch (input.action) {
      case "open":
        return this.open(id, input);
      case "requests":
        return { requests: listRequests(this.ctx, conversation.profileId, id, input.ids) };
      case "send":
        return this.send(conversation, input);
      case "stop":
        this.conversations.hush(id);
        detached(this.halt(this.live.get(id), "stopped"));
        return {};
      case "rename":
        this.set(id, "title", input.title);
        return {};
      case "share":
        this.set(id, "share_results", Number(input.share));
        return {};
      case "shareResult":
        return this.share(conversation, input);
      case "delete": {
        if (this.conversations.open(id)) return null;
        // Its tools stop answering with the row, before the process ends.
        this.ctx.db.prepare("DELETE FROM conversations WHERE id=?").run(id);
        for (const [request, copy] of this.shared)
          if (copy.conversationId === id) this.shared.delete(request);
        const live = this.live.get(id);
        if (live) detached(this.release(live));
        return {};
      }
    }
  }

  private set(id: string, column: "title" | "share_results", value: string | number) {
    this.ctx.db.prepare(`UPDATE conversations SET ${column}=? WHERE id=?`).run(value, id);
  }

  private find({ paths, env, guard }: Agents) {
    this.agents = { paths, env, guard };
    this.found.emit("agents");
    for (const [id, path] of Object.entries(paths)) {
      if (!path) this.states[id] = "notFound";
      else if (this.states[id] === "notFound" || !this.states[id]) this.states[id] = "found";
    }
    this.tell();
    this.wake();
    return {};
  }

  private list({ profileId, before }: Extract<Input, { action: "list" }>) {
    const page = this.conversations.list({ profileId, before });
    return {
      agents: this.states,
      preparing: this.preparing.get(profileId)?.agent,
      conversations: page.slice(0, 100).map((row) => ({
        ...this.summary(row),
        lastQuestion: this.conversations.question(row.id, true),
      })),
      more: page.length > 100,
    };
  }

  private suggest(input: z.infer<typeof suggest>) {
    const { profileId, destinationRevision, agent, tables, checkOnly } = input;
    const allowed = () =>
      !this.closed &&
      this.ready() &&
      !!this.ctx.db
        .prepare(
          "SELECT 1 FROM profiles WHERE profile_id=? AND destination_revision=? AND schema_access",
        )
        .get(profileId, destinationRevision);
    if (!allowed()) return null;
    const names = namesOf(tables);
    const fingerprint = this.conversations.fingerprint(input, names);
    const previous = this.preparing.get(profileId);
    if (previous?.fingerprint === fingerprint) return { preparing: previous.agent };
    if (previous && !checkOnly) {
      previous.stop.abort();
      this.preparing.delete(profileId);
    }
    const questions = this.conversations.questions(fingerprint, profileId);
    if (questions) return { questions };
    const path = this.agents?.paths[agent];
    if (
      checkOnly ||
      !names.length ||
      !path ||
      this.states[agent] !== "found" ||
      !Object.hasOwn(adapters, agent) ||
      this.live.size + this.preparing.size >= ASK_MAX_AGENTS
    )
      return {};

    this.write(() => this.conversations.keepQuestions(input, fingerprint));
    const stop = new AbortController();
    const job = { stop, fingerprint, allowed, agent };
    this.preparing.set(profileId, job);
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]);
    const start = { path, env: this.agents!.env, guard: this.agents!.guard, cwd: this.cwd, signal };
    const run = prepare(adapters[agent], start, names, allowed)
      .then((result) => {
        if (result && !signal.aborted && allowed())
          this.write(() => this.conversations.keepQuestions(input, fingerprint, result));
      })
      .catch((error) => {
        if (!signal.aborted && error instanceof AskFailure && error.kind !== "notClosed")
          this.states[agent] = error.kind;
      })
      .finally(() => {
        if (this.preparing.get(profileId) === job) this.preparing.delete(profileId);
        this.runs.delete(run);
        this.tell();
        this.wake();
      });
    this.runs.add(run);
    detached(run);
    return { preparing: agent };
  }

  private summary(row: ReturnType<Conversations["list"]>[number]) {
    return {
      ...row,
      // Until the agent gives a title. It is not stored as one: titles are not sealed.
      ...(!row.title && { question: this.conversations.question(row.id) }),
      share: !!row.share,
      current: !!row.current,
      replying: !!this.live.get(row.id)?.reply,
    };
  }

  private open(id: string, { from = 0, before }: { from?: number; before?: number }) {
    const [row] = this.conversations.list({ id });
    if (!row) return null;
    const reply = this.live.get(id)?.reply;
    const messages = [];
    let room = MAX_INPUT - 4096;
    let more = false;
    for (const message of this.conversations.messages(id, before)) {
      if (message.id < from) break;
      const shown = followUp(
        message.id === reply?.id ? { ...message, parts: reply.parts, tool: reply.tool } : message,
      );
      room -= Buffer.byteLength(JSON.stringify(shown)) + 1;
      more = room < 0;
      if (more) break;
      messages.unshift(shown);
    }
    return { conversation: this.summary(row), messages, more };
  }

  private send(
    conversation: Conversation,
    { registrationId, generation, text }: Extract<Input, { action: "send" }>,
  ) {
    const { id, agent } = conversation;
    if (!askTarget(this.ctx, registrationId, { conversationId: id, generation }, agent))
      return null;
    if (this.live.get(id)?.reply || !this.room(id)) return { busy: true };
    this.begin(conversation, { registrationId, generation }, question(text), { text });
    return {};
  }

  // Unlike the person's history, sharing requires the request's original grant and destination.
  // Check before the host opens the copy and again when it comes back.
  shareTarget({
    conversationId,
    requestId,
    profileId,
    destinationRevision,
  }: Omit<Share, "action" | "result">) {
    return this.ctx.db
      .prepare(`SELECT t.registration_id AS registrationId, t.generation,
        s.session_id AS sessionId, r.state
      FROM current_targets t JOIN requests r ON r.id=t.request_id
      JOIN sessions s ON s.session_id=r.session_id JOIN conversations c ON c.id=s.conversation_id
      JOIN results k ON k.request_id=r.id
      WHERE r.id=? AND c.id=? AND t.channel='ask' AND t.allowed AND s.harness=c.agent
        AND t.profile_id=? AND t.destination_revision=?
        AND c.profile_id=t.profile_id AND c.destination_revision=t.destination_revision
        AND r.withheld=1 AND r.state IN ('approved','failed') AND r.result_json IS NULL
        AND json_extract(r.policy_json,'$.sharedAt') IS NULL`)
      .get(requestId, conversationId, profileId, destinationRevision) as
      | (Access & { sessionId: string; state: string })
      | undefined;
  }

  private share(conversation: Conversation, input: Share) {
    const target = this.shareTarget(input);
    // Once shared it cannot be shared again, so an agent that is not there leaves it private.
    if (this.states[conversation.agent] === "notFound") return null;
    if (!target || target.state !== input.result.status) return null;
    const { conversationId, requestId, result } = input;
    if (this.live.get(conversationId)?.reply || !this.room(conversationId)) return { busy: true };
    const request = getForSession(this.ctx, requestId, target.sessionId);
    // The ten minutes start now, even for an old decision. Keep only the bounded delivery.
    const text = cut(toTicket({ ...request, result }, 0));
    const sharedAt = this.ctx.now();
    this.begin(conversation, target, decided([requestId]), { share: { requestId, sharedAt } });
    this.shared.set(requestId, {
      conversationId,
      generation: target.generation,
      until: sharedAt + this.ctx.resultTtl,
      text,
    });
    return { sharedAt };
  }

  // Four agents at most. One that waits for nobody leaves its place: it can start again later.
  private room(id: string) {
    if (this.live.has(id) || this.live.size + this.preparing.size < ASK_MAX_AGENTS) return true;
    // A person's question takes precedence over suggestions.
    const first = this.preparing.entries().next().value;
    if (first) {
      first[1].stop.abort();
      this.preparing.delete(first[0]);
      return true;
    }
    const [oldest] = [...this.live.values()]
      .filter(({ reply }) => !reply)
      .sort((a, b) => a.idle - b.idle);
    if (oldest) detached(this.release(oldest));
    return !!oldest;
  }

  // Our own rows are no news for the host's queue.
  private write<T>(action: () => T) {
    const { ctx } = this;
    const count = ctx.db.prepare("SELECT total_changes()").pluck();
    const before = count.get() as number;
    const result = queueTransaction(ctx, action);
    ctx.written += (count.get() as number) - before;
    return result;
  }

  private begin(
    { id, agent }: Conversation,
    access: Access,
    prompt: string,
    {
      text,
      telling = [],
      share,
    }: { text?: string; telling?: string[]; share?: { requestId: string; sharedAt: number } },
  ) {
    let live = this.live.get(id);
    if (live && (live.generation !== access.generation || !live.session?.alive())) {
      detached(this.release(live));
      live = undefined;
    }
    const [asked, reply] = this.write(() => {
      if (share)
        this.ctx.db
          .prepare(
            "UPDATE requests SET policy_json=json_set(policy_json,'$.sharedAt',?) WHERE id=?",
          )
          .run(share.sharedAt, share.requestId);
      return [
        text === undefined ? undefined : this.conversations.add(id, "person", [{ text }]),
        this.conversations.add(id, "agent", []),
      ] as const;
    });
    live ??= { id, agent, ...access, start: new AbortController(), sent: 0, idle: 0 };
    live.sent = this.conversations.sent(id);
    live.halted = undefined;
    live.reply = {
      id: reply,
      parts: [],
      size: 0,
      telling,
      tool: null,
      saved: this.ctx.now(),
      end: null,
    };
    this.live.set(id, live);
    const run = this.run(live, live.reply, prompt, asked ?? reply);
    this.runs.add(run);
    detached(run.finally(() => this.runs.delete(run)));
    this.tell();
  }

  private async run(live: Live, reply: Reply, prompt: string, before: number) {
    let end: End = "failed";
    try {
      if (!live.session) {
        live.session = await this.connect(live);
        const text = this.conversations.earlier(live.id, before);
        if (text) prompt = earlier(text, prompt);
      }
      if (live.halted) throw Error();
      for await (const event of live.session.prompt(prompt)) {
        if ("end" in event) end = event.end;
        else if ("tool" in event) reply.tool = event.tool;
        else this.append(live, reply, event.text);
        this.tell();
      }
    } catch (error) {
      if (error instanceof AskFailure) end = error.kind;
    }
    if (live.halted && end !== "notClosed") end = live.halted;
    reply.end = end;
    live.reply = undefined;
    live.idle = this.ctx.now();
    this.write(() => {
      this.save(live, reply);
      // Told once, whatever the agent did with it. Only a service that leaves in the middle keeps
      // a decision nobody has read, for the next one to tell.
      if (!this.closed) this.conversations.told(reply.telling);
    });
    if (!live.session?.alive()) await this.release(live);
    this.tell();
    this.wake();
  }

  private async connect(live: Live) {
    const { id, agent, registrationId, generation } = live;
    const adapter = adapters[agent];
    const { signal } = live.start;
    if (!this.agents) await once(this.found, "agents", { signal });
    const path = this.agents?.paths[agent];
    if (!adapter || !path) throw Error();
    await this.leaving.get(id);
    signal.throwIfAborted();
    const tools = await openTools(this.sessions, registrationId, {
      conversationId: id,
      generation,
    });
    if (!tools) throw Error();
    if (signal.aborted) {
      await tools.close();
      signal.throwIfAborted();
    }
    live.tools = tools;
    // The session of an earlier process, or of an earlier launch, had the same label.
    const title = this.conversations.get(id)?.title;
    if (title) await tools.call("set_session_label", { label: title }, signal);
    try {
      const session = await adapter.start({
        path,
        env: this.agents!.env,
        guard: this.agents!.guard,
        cwd: this.cwd,
        rules,
        signal,
        tools: {
          list: tools.list,
          call: (name, input, stop) => this.call(live, name, input, stop),
        },
      });
      this.states[agent] = "found";
      return session;
    } catch (error) {
      if (error instanceof AskFailure && error.kind !== "notClosed")
        this.states[agent] = error.kind;
      throw error;
    }
  }

  private async call(live: Live, name: string, input: unknown, signal: AbortSignal) {
    const { reply, tools } = live;
    const unavailable = { ok: false, text: "Session unavailable." };
    if (!reply || !tools || live.halted) return unavailable;
    if (name === "submit_query" && ++live.sent > ASK_MAX_QUERIES) {
      detached(this.halt(live, "tooLong"));
      return unavailable;
    }
    // A query that has left is in the queue, so a Stop must not lose its place in the text.
    const waits = name === "submit_query" ? new AbortController().signal : signal;
    const answer = await tools.call(name, input, waits);
    if (!answer.ok) return answer;
    const data = JSON.parse(answer.text);
    this.write(() => {
      const { requestId, terminal } = data;
      const shown = reply.parts.some((part) => "request" in part && part.request === requestId);
      if (name === "submit_query" && !shown) {
        reply.parts.push({ request: requestId });
        this.save(live, reply);
      }
      // A retry of a request that is over answers like a read.
      if (terminal) this.conversations.told([requestId]);
      if (name === "set_session_label")
        this.ctx.db
          .prepare(`UPDATE conversations SET title=(SELECT session_label FROM sessions
            WHERE session_id=?) WHERE id=? AND title IS NULL`)
          .run(tools.sessionId, live.id);
    });
    this.tell();
    // Only a successful read in this session can return a withheld ticket. Never substitute
    // for a poll, a submission retry, or a request whose grant has been withdrawn.
    if (name === "get_query_result" && data.terminal?.shared === false) {
      const copy = this.shared.get(data.requestId);
      if (
        copy &&
        copy.conversationId === live.id &&
        copy.generation === live.generation &&
        copy.until > this.ctx.now() &&
        this.live.get(live.id) === live &&
        live.reply === reply &&
        !live.halted
      )
        return { ok: true, text: copy.text };
    }
    return answer;
  }

  private append(live: Live, reply: Reply, text: string) {
    if (live.halted) return;
    // As the window receives it, escapes included.
    reply.size += Buffer.byteLength(JSON.stringify(text));
    if (reply.size > ASK_MAX_REPLY) {
      detached(this.halt(live, "tooLong"));
      return;
    }
    reply.tool = null;
    const last = reply.parts.at(-1);
    if (last && "text" in last) last.text += text;
    else reply.parts.push({ text });
    if (this.ctx.now() - reply.saved >= 1000) this.write(() => this.save(live, reply));
  }

  private save(live: Live, reply: Reply) {
    this.conversations.save(live.id, reply.id, reply.parts, reply.end);
    reply.saved = this.ctx.now();
  }

  private async halt(live: Live | undefined, end: End) {
    if (!live?.reply || live.halted) return;
    live.halted = end;
    live.start.abort();
    try {
      this.write(() => this.conversations.hush(live.id));
    } finally {
      await live.session?.interrupt();
    }
  }

  private async release(live: Live) {
    const { id } = live;
    if (this.live.get(id) === live) this.live.delete(id);
    if (live.reply) live.halted ??= "stopped";
    live.start.abort();
    const left = Promise.allSettled([
      this.leaving.get(id),
      live.session?.close(),
      live.tools?.close(),
    ]);
    this.leaving.set(id, left);
    await left;
    if (this.leaving.get(id) === left) this.leaving.delete(id);
    // A decision may wait for the place.
    this.wake();
  }

  // After every decision, change of access and reply, and on the service's own clock, for idle
  // agents and a host that comes back from sleep. Never inside the transaction that woke it.
  readonly wake = () => {
    if (this.looking || this.closed) return;
    this.looking = true;
    setImmediate(() => {
      this.looking = false;
      try {
        this.look();
      } catch {
        console.error("[gatekeeper] Ask look failed");
      }
    });
  };

  retire(profileId: string) {
    this.preparing.get(profileId)?.stop.abort();
    this.preparing.delete(profileId);
    this.retireStale();
  }

  private retireStale() {
    for (const job of this.preparing.values()) if (!job.allowed()) job.stop.abort();
    const now = this.ctx.now();
    for (const [id, copy] of this.shared)
      if (
        now >= copy.until ||
        !this.ctx.db
          .prepare("SELECT 1 FROM current_targets WHERE request_id=? AND generation=? AND allowed")
          .get(id, copy.generation)
      )
        this.shared.delete(id);
    if (this.closed || !this.ready()) return;
    for (const live of this.live.values()) {
      const { id, agent, registrationId, generation, reply } = live;
      const lost = !askTarget(this.ctx, registrationId, { conversationId: id, generation }, agent);
      // An agent that waits for a decision stays as long as the request.
      if (lost || (!reply && now - live.idle >= ASK_IDLE_MS && !this.conversations.open(id)))
        detached(this.release(live));
    }
  }

  private look() {
    this.retireStale();
    if (this.closed || !this.ready() || !this.agents) return;
    const due = new Map<string, ReturnType<Conversations["due"]>>();
    for (const row of this.write(() => this.conversations.due())) {
      const rows = due.get(row.conversation);
      if (rows) rows.push(row);
      else due.set(row.conversation, [row]);
    }
    for (const [id, rows] of due) {
      const conversation = this.conversations.get(id);
      if (!conversation || this.live.get(id)?.reply || !this.room(id)) continue;
      const telling = rows.map((row) => row.request);
      this.begin(conversation, rows[0], decided(telling), { telling });
    }
  }

  private tell() {
    this.telling ??= setTimeout(() => {
      this.telling = undefined;
      this.ring?.();
    }, 100).unref();
  }

  async close() {
    this.closed = true;
    this.shared.clear();
    clearTimeout(this.telling);
    for (const job of this.preparing.values()) job.stop.abort();
    for (const live of this.live.values()) detached(this.release(live));
    // The store closes after this.
    await Promise.allSettled([...this.runs, ...this.leaving.values()]);
  }
}
