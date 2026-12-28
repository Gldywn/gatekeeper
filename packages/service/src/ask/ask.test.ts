import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as config from "../config.js";
import { createContext } from "../store/db.js";
import * as requests from "../store/requests.js";
import { decided, rules } from "./rules.js";
import { Conversations, type Message } from "./store.js";
import {
  agent,
  askKey,
  billing,
  boot,
  claims,
  discover,
  folder,
  gone,
  marker,
  quiet,
  talk,
  target,
  until,
  words,
} from "./testing.js";
import { cut } from "./tools.js";

// Short enough for an agent that never answers.
vi.mock("../config.js", async (load) => ({
  ...(await load<typeof config>()),
  ASK_START_MS: 1_500,
  ASK_STOP_MS: 300,
}));

describe("the life of a reply", () => {
  it("ends while requests wait, then tells each decision once, in the order they are taken", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    const first = await chat.say("two queries\nselect 1\nselect 2");
    expect(first.end).toBe("done");
    expect(words(first)).toBe("I am waiting for your approval.");
    const [one, two] = await chat.cards();
    expect(two).toBeTruthy();
    const held = await claims(app);

    await held.get(two)!.run();
    const second = await chat.replied(2);
    expect(words(second)).toContain(marker);
    // The names PostgreSQL gave, as the host sent them.
    expect(words(second)).toContain('"fields":[{"name":"v","typeOid":25}]');
    expect(chat.prompts().at(-1)).toMatch(new RegExp(`^Gatekeeper: .*${two}\\.`));
    await held.get(one)!.refuse("Use the replica");
    expect(words(await chat.replied(3))).toContain("Use the replica");
    await quiet();
    expect(chat.prompts()).toHaveLength(3);
    // The same process and the same session all along.
    expect(chat.notes().filter(({ pid }) => pid)).toHaveLength(1);
    expect((await chat.open()).conversation).toMatchObject({
      agent: "codex-cli",
      title: "Orders last month",
      share: true,
      current: true,
      waiting: 0,
      replying: false,
    });
    expect((await app.ask({ action: "list", profileId: "a" })).conversations).toHaveLength(1);
    const cards = await app.ask({
      action: "requests",
      conversationId: chat.conversationId,
      ids: [one, two, "req_unknown"],
    });
    expect(cards.requests).toMatchObject([
      { id: one, state: "rejected", reason: "Use the replica" },
      { id: two, state: "approved", rowCount: 1, sentCount: 1, kept: true },
    ]);
    expect(app.told).toContain('{"changed":"ask"}');
    await app.send({
      command: "setProfiles",
      profiles: [{ ...billing, destinationRevision: "2" }],
    });
    const older = await app.ask({
      action: "requests",
      conversationId: chat.conversationId,
      ids: [two],
    });
    expect(older).toBeNull();
  });

  it("waits for the host to find the agents, unless the person stops", async () => {
    const app = await boot(folder());
    const { registrationId } = await app.send({ command: "registerAsk", agent });
    const ids = [randomUUID(), randomUUID()];
    for (const conversationId of ids) {
      const grant = { command: "grantAsk", ...target, registrationId, conversationId, share: true };
      const { generation } = await app.send(grant);
      const send = {
        action: "send",
        conversationId,
        registrationId,
        generation,
        text: "say hello",
      };
      expect(await app.ask(send)).toEqual({});
    }
    await app.ask({ action: "stop", conversationId: ids[0] });
    await quiet();
    const ends = async () => {
      const threads = ids.map((conversationId) => app.ask({ action: "open", conversationId }));
      return (await Promise.all(threads)).map(({ messages }) => messages[1].end);
    };
    expect(await ends()).toEqual(["stopped", null]);
    await talk(app, "good", true, { registrationId });
    await until(async () => (await ends())[1], "the reply");
    expect(await ends()).toEqual(["stopped", "done"]);
  });

  it("reads a whole reply that comes at once, and nothing late from an earlier one", async () => {
    const app = await boot(folder());
    const burst = await talk(app, "one burst");
    for (let i = 1; i <= 12; i++) {
      const reply = await burst.say("say hello");
      const text = Array.from({ length: i }, (_, n) => `${n} `).join("");
      expect([words(reply), reply.end]).toEqual([text, "done"]);
    }
    const late = await talk(app, "late from before", true, burst);
    await late.say("say hello");
    expect(words(await late.say("say again"))).toBe("again");
    expect(await late.cards()).toEqual([]);
  });

  it("tells the window when the agents are found, even with nothing else to say", async () => {
    const app = await boot(folder());
    await talk(app);
    await until(async () => {
      await app.ask({ action: "list", profileId: "a" });
      return app.told.length;
    }, "the notice");
    expect(new Set(app.told)).toEqual(new Set(['{"changed":"ask"}']));
  });

  it("ends every reply before the store closes, and survives a look the store refuses", async () => {
    const app = await boot(folder());
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const chat = await talk(app, "deaf");
    await chat.send("wait here");
    await until(() => chat.prompts().length);
    const { db } = app.ctx;
    const prepare = db.prepare.bind(db);
    const refused = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SET told=1 WHERE told!=1")) throw new Error("private");
      return prepare(sql);
    });
    process.emit("SIGCONT");
    await until(() => log.mock.calls.length, "the report");
    refused.mockRestore();
    expect(new Set(log.mock.calls.flat())).toEqual(new Set(["[gatekeeper] Ask look failed"]));
    log.mockClear();
    const { conversationId } = chat;
    expect(await app.ask({ action: "delete", conversationId })).toEqual({});
    await app.close();
    expect(gone(chat.pid())).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("never cuts a character in half", async () => {
    const chat = await talk(await boot(folder()), "signed out");
    await chat.say(`${"x".repeat(79)}🙂 and more`);
    const { question } = (await chat.open()).conversation;
    expect(question).toHaveLength(80);
    expect(question.isWellFormed()).toBe(true);
  });

  it("tells nothing again when the agent read the decision itself", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    expect(await chat.send("read it\nselect 1")).toEqual({});
    const held = await until(async () => {
      const found = await claims(app);
      return found.size ? found : undefined;
    }, "the request");
    await [...held.values()][0].run();
    await chat.replied();
    await quiet();
    expect(chat.prompts()).toHaveLength(1);
    expect(chat.notes().some(({ text }) => text?.includes(marker))).toBe(true);
  });

  it("starts one reply for several decisions that land while it cannot tell them", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("select 1\nselect 2");
    const held = await claims(app);
    expect(await chat.send("wait here")).toEqual({});
    for (const request of held.values()) await request.run();
    await quiet();
    expect(chat.prompts()).toHaveLength(2);
    // Stop drops the two that were about to start.
    await app.ask({ action: "stop", conversationId: chat.conversationId });
    expect((await chat.replied(2)).end).toBe("stopped");
    await quiet();
    expect(chat.prompts()).toHaveLength(2);

    await chat.say("select 3\nselect 4");
    const both = await claims(app);
    // Both commit before the loop turns, so one reply names both.
    const [three, four] = [...both.values()];
    const ready = [await three.approve(), await four.approve()] as const;
    await Promise.all([three.settle(ready[0]), four.settle(ready[1])]);
    await until(() => chat.prompts().length >= 4, "the decisions");
    await quiet();
    const last = chat.prompts().slice(3).join("\n");
    for (const id of both.keys()) expect(last.split(id)).toHaveLength(2);
  });

  it("tells a failure and an unknown outcome, and nothing for an expiry or a bare refusal", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("select 1\nselect 2\nselect 3\nselect 4\nselect 5");
    const [failed, unknown, bare, late, cancelled] = await chat.cards();
    const held = await claims(app);
    await held.get(bare)!.refuse();
    app.ctx.db.prepare("UPDATE requests SET expires_at=0, lease_expires_at=0 WHERE id=?").run(late);
    queueMicrotask(() => requests.settleQueue(app.ctx));
    requests.cancel(app.ctx, cancelled, requests.get(app.ctx, cancelled)!.sessionId);
    await quiet();
    expect(chat.prompts()).toHaveLength(1);
    await held.get(failed)!.run({
      status: "failed",
      error: "The query failed at execution.",
      sqlstate: "42P01",
      databaseMessage: 'relation "orders" does not exist',
    });
    expect(words(await chat.replied(2))).toContain('relation \\"orders\\" does not exist');
    await held.get(unknown)!.run({ status: "failed", error: "execution_unknown" });
    expect(words(await chat.replied(3))).toContain("execution_unknown");
    await quiet();
    expect(chat.prompts()).toHaveLength(3);
  });

  it("follows the switch as it is when the query is sent, and stays silent on what it hides", async () => {
    const app = await boot(folder());
    const chat = await talk(app, "good", false);
    const { conversationId } = chat;
    expect((await chat.say("select 1\nselect 2")) && (await chat.open()).conversation.share).toBe(
      false,
    );
    const [one, two] = await chat.cards();
    const held = await claims(app);
    const running = await held.get(one)!.approve();
    expect(running.withheld).toBe(true);
    // Turned on while it runs: too late for this one.
    expect(await app.ask({ action: "share", conversationId, share: true })).toEqual({});
    await held.get(one)!.settle(running);
    await quiet();
    expect(chat.prompts()).toHaveLength(1);
    await held.get(two)!.run();
    expect(words(await chat.replied(2))).toContain(marker);
    const { requests: cards } = await app.ask({
      action: "requests",
      conversationId,
      ids: [one, two],
    });
    expect(cards[0]).toMatchObject({ id: one, shared: false });
    expect(cards[1]).not.toHaveProperty("shared");
  });

  it("offers only the chosen result to its own conversation for ten minutes from the click", async () => {
    const app = await boot(folder());
    const chat = await talk(app, "good", false);
    const { conversationId } = chat;
    await chat.say("select 1\nselect 2\nselect 3");
    const ids = await chat.cards();
    const [, requestId] = ids;
    for (const claim of (await claims(app)).values()) await claim.run();
    const { db, resultTtl } = app.ctx;
    db.prepare("UPDATE requests SET decided_at=decided_at-?").run(resultTtl + 1);
    const selected = { ...target, conversationId, requestId };
    const archive = { command: "archive", ...selected };
    const result = {
      status: "approved",
      fields: [{ name: "v", typeOid: 25 }],
      rows: [[marker]],
      rowCount: 1,
      truncated: false,
    };
    const share = { action: "shareResult", ...selected, result };
    const other = await talk(app, "good", false, chat);
    await other.say("say hello");
    for (const wrong of [
      { conversationId: other.conversationId },
      { profileId: "b" },
      { destinationRevision: "2" },
    ]) {
      expect(await app.send({ ...archive, ...wrong })).toBeNull();
      expect(await app.ask({ ...share, ...wrong })).toBeNull();
    }
    expect(await app.ask({ ...share, result: { status: "failed", error: marker } })).toBeNull();
    await chat.send("wait here");
    expect(await app.ask(share)).toEqual({ busy: true });
    expect(await app.send(archive)).toEqual(expect.any(String));
    await app.ask({ action: "stop", conversationId });
    await chat.replied(2);
    const { sharedAt } = await app.ask(share);
    expect(words(await chat.replied(3))).toContain(marker);
    expect(chat.prompts().join("")).not.toContain(marker);
    expect(await app.ask(share)).toBeNull();
    expect(await app.send(archive)).toBeNull();
    const { requests } = await app.ask({ action: "requests", conversationId, ids });
    expect(requests.map((r: { sharedAt?: number }) => r.sharedAt)).toEqual([
      undefined,
      sharedAt,
      undefined,
    ]);
    expect((await chat.open()).conversation.share).toBe(false);
    expect(words(await other.say(decided(ids)))).not.toContain(marker);
    expect(words(await chat.say(decided(ids))).split(marker)).toHaveLength(2);
    vi.spyOn(app.ctx, "now").mockReturnValue(sharedAt + resultTtl);
    await app.send({
      command: "attach",
      profiles: [billing],
      agents: { [chat.registrationId]: agent },
    });
    expect(words(await chat.say(decided([requestId])))).not.toContain(marker);
  });

  it("withdraws a shared result before its first read even if access returns", async () => {
    const app = await boot(folder());
    const chat = await talk(app, "reads nothing", false);
    await chat.say("select 1");
    const [[requestId, claim]] = await claims(app);
    await claim.run({ status: "failed" });
    const { conversationId } = chat;
    const result = { status: "failed", error: marker };
    const input = { action: "shareResult", ...target, conversationId, requestId, result };
    expect(await app.ask(input)).toEqual({ sharedAt: expect.any(Number) });
    await until(() => chat.prompts().length === 2);
    const [{ generation }] = (await app.send({ command: "grants" })).grants;
    expect(await app.send({ command: "decide", generation, decision: "withdraw" })).toEqual({});
    expect((await chat.replied(2)).end).toBe("stopped");
    await talk(app, "good", false, chat);
    expect(words(await chat.say(decided([requestId])))).toContain('"status":"rejected"');
  });

  it("forgets the delivery on restart and refuses earlier grants even after access returns", async () => {
    const dir = folder();
    const app = await boot(dir);
    const chat = await talk(app, "good", false);
    await chat.say("select 1\nselect 2");
    const [one, two] = await chat.cards();
    for (const claim of (await claims(app)).values()) await claim.run({ status: "failed" });
    const { conversationId, registrationId } = chat;
    const share = {
      ...target,
      conversationId,
      action: "shareResult",
      requestId: one,
      result: { status: "failed", error: marker },
    };
    const { sharedAt } = await app.ask(share);
    expect(words(await chat.replied(2))).toContain(marker);
    await app.close();
    const next = await boot(dir, { [registrationId]: agent });
    await talk(next, "good", false, chat);
    const { generation } = await next.send(chat.grant);
    expect(
      await next.ask({
        action: "send",
        conversationId,
        registrationId,
        generation,
        text: decided([one]),
      }),
    ).toEqual({});
    const last = await until(async () => {
      const { messages } = await next.ask({ action: "open", conversationId });
      return messages[4]?.end && messages[4];
    });
    expect(words(last)).toContain('"shared":false');
    const { page } = await next.send({ command: "history", ...target });
    expect(page).toContainEqual(expect.objectContaining({ id: one, sharedAt }));
    expect(await next.ask(share)).toBeNull();
    await next.send({ command: "decide", generation, decision: "withdraw" });
    const old = { ...share, requestId: two };
    expect(await next.ask(old)).toBeNull();
    expect((await next.send(chat.grant)).generation).not.toBe(generation);
    expect(await next.ask(old)).toBeNull();
  });

  it("opens the store of the version before, with its conversations, history and access", async () => {
    const dir = folder();
    const app = await boot(dir);
    const chat = await talk(app, "good", false);
    await chat.say("select 1");
    const [requestId] = await chat.cards();
    for (const claim of (await claims(app)).values()) await claim.run({ status: "failed" });
    const before = await chat.open();
    const history = await app.send({ command: "history", ...target });
    await app.close();
    const { db } = createContext({ path: join(dir, "app.sqlite") });
    db.exec(`DROP TABLE last_activation;
      DROP TABLE schema_hints;
      INSERT INTO schema_hint_closed VALUES ('b');
      ALTER TABLE ask_questions RENAME TO new_questions;
      CREATE TABLE ask_questions (
        profile_id TEXT PRIMARY KEY, destination_revision TEXT NOT NULL,
        fingerprint TEXT NOT NULL, attempted_at INTEGER NOT NULL, payload BLOB
      );
      INSERT INTO ask_questions SELECT * FROM new_questions;
      DROP TABLE new_questions;
      DROP INDEX idx_requests_activity;
      CREATE INDEX idx_requests_activity ON requests(profile_id, decided_at DESC, id DESC, session_id)
        WHERE decided_at IS NOT NULL AND released=1;
      PRAGMA user_version = 8`);
    db.close();
    const { conversationId, registrationId, grant } = chat;
    const closed = { ...billing, profileId: "b", name: "Books", schemaAccess: false };
    const next = await boot(dir, { [registrationId]: agent }, [billing, closed]);
    expect(
      next.ctx.db
        .prepare("SELECT destination_revision FROM schema_hints WHERE profile_id='b'")
        .pluck()
        .all(),
    ).toEqual(["1"]);
    expect(next.ctx.db.prepare("SELECT * FROM schema_hint_closed").all()).toEqual([]);
    expect(await next.ask({ action: "open", conversationId })).toEqual(before);
    expect(await next.send({ command: "history", ...target })).toEqual(history);
    await discover(next);
    // The same access as before, so a result from before can still be shared.
    const result = { status: "failed", error: marker };
    const share = { action: "shareResult", ...target, conversationId, requestId, result };
    expect(await next.ask(share)).toEqual({ sharedAt: expect.any(Number) });
    await until(async () => {
      const { messages } = await next.ask({ action: "open", conversationId });
      return messages.at(-1).end && words(messages.at(-1)).includes(marker);
    });
    expect((await next.send({ ...grant, share: false })).generation).toBeTruthy();
    expect(next.ctx.db.pragma("user_version", { simple: true })).toBe(9);
    expect(
      next.ctx.db
        .prepare("SELECT name FROM pragma_index_info('idx_requests_activity') ORDER BY seqno")
        .pluck()
        .all(),
    ).toEqual(["profile_id", "destination_revision", "decided_at", "id", "session_id"]);
    const original = { ...billing, activation: randomUUID(), revisions: ["1", "2"] };
    const other = { ...original, destinationRevision: "2", activation: randomUUID() };
    const open = () => next.ask({ action: "open", conversationId });
    expect(await next.send({ command: "setProfiles", profiles: [original] })).toEqual({});
    const prior = await open();
    expect(
      await next.send({ command: "switchDatabase", expected: original.activation, profile: other }),
    ).toEqual({});
    expect(await open()).toBeNull();
    expect(
      (await next.send({ command: "history", profileId: "a", destinationRevision: "2" })).page,
    ).toEqual([]);
    expect(await next.ask(share)).toBeNull();
    expect(
      await next.send({
        command: "switchDatabase",
        expected: other.activation,
        profile: { ...original, activation: randomUUID() },
      }),
    ).toEqual({});
    expect((await open()).messages).toEqual(prior.messages);
    expect(
      (await next.send({ command: "history", ...target })).page.map(
        (row: { id: string }) => row.id,
      ),
    ).toEqual([requestId]);
    expect(await next.ask(share)).toBeNull();
  });

  it("still tells an unknown outcome with sharing off", async () => {
    const app = await boot(folder());
    const chat = await talk(app, "good", false);
    await chat.say("select 1");
    const [request] = (await claims(app)).values();
    await request.run({ status: "failed", error: "execution_unknown" });
    expect(words(await chat.replied(2))).toContain("execution_unknown");
  });

  it("after a Stop, only a decision of the person starts a reply", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("select 1\nselect 2\nselect 3");
    const [automatic, human, sent] = await chat.cards();
    const held = await claims(app);
    const before = await held.get(sent)!.approve();
    await app.ask({ action: "stop", conversationId: chat.conversationId });
    // Approved before the Stop, so its result was about to start one.
    await held.get(sent)!.settle(before);
    const running = await held.get(automatic)!.approve();
    app.ctx.db
      .prepare(
        "UPDATE requests SET policy_json=json_set(policy_json,'$.approval.source','automatic') WHERE id=?",
      )
      .run(automatic);
    app.ctx.db
      .prepare(
        `UPDATE requests SET state='approved', withheld=0, decided_at=?,
         result_json='{"rows":[[1]],"fields":[]}', lease_id=NULL WHERE id=?`,
      )
      .run(Date.now(), automatic);
    expect(running.withheld).toBe(false);
    process.emit("SIGCONT");
    await quiet();
    expect(chat.prompts()).toHaveLength(1);
    await held.get(human)!.run();
    expect(words(await chat.replied(2))).toContain(marker);
    expect(chat.prompts()).toHaveLength(2);
    expect(chat.prompts()[1]).not.toContain(automatic);
  });

  it("stops the reply and ends the agent when access goes away", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("select 1");
    const pid = chat.pid();
    expect(await chat.send("wait here")).toEqual({});
    await until(() => chat.prompts().length === 2);
    const [{ generation }] = (await app.send({ command: "grants" })).grants;
    expect(await app.send({ command: "decide", generation, decision: "withdraw" })).toEqual({});
    expect((await chat.replied(2)).end).toBe("stopped");
    await until(() => gone(pid), "the agent to leave");
    await quiet();
    expect(chat.prompts()).toHaveLength(2);
    // The next Send gives access again, to a new process that knows what was said.
    expect((await chat.say("say again")).end).toBe("done");
    expect(chat.prompts().at(-1)).toMatch(/^Gatekeeper: this conversation started earlier/);
    expect(chat.prompts().at(-1)).toContain("Person: select 1\nYou proposed: select 1\nYou: ");
    const next = chat.pid();
    await app.send({ command: "revoke", registrationId: chat.registrationId });
    await until(() => gone(next), "the agent to leave");
    expect(await chat.open()).toMatchObject({ conversation: { replying: false } });
  });

  it("loses no decision and no text across a restart, and starts nothing twice", async () => {
    const dir = folder();
    const app = await boot(dir);
    const previous = { ...agent, project: "Codex in Ask" };
    const chat = await talk(app, "good", true, undefined, previous);
    await chat.say("select 1\nselect 2");
    const [one, two] = await chat.cards();
    const held = await claims(app);
    await chat.send("wait here");
    await until(async () => words((await chat.messages()).at(-1)!) === "Working");
    const pid = chat.pid();
    // Decided while a reply runs, so nobody has told the agent yet.
    await held.get(two)!.run();
    await app.close();
    expect(gone(pid)).toBe(true);

    const agents = { [chat.registrationId]: agent };
    const next = await boot(dir, agents);
    const open = async () =>
      (await next.ask({ action: "open", conversationId: chat.conversationId }))
        .messages as Message[];
    expect((await open()).map(({ end }) => end)).toEqual([null, "done", null, "stopped"]);
    expect(words((await open()).at(-1)!)).toBe("Working");
    await quiet();
    // No agent can start until the host has looked for them.
    expect(await open()).toHaveLength(4);
    const again = await talk(next, "good", true, chat);
    await until(() => again.prompts().length, "the decision");
    expect(again.prompts()[0]).toContain(`decided: ${two}.`);
    expect(
      words(await until(async () => (await open()).find((m) => m.id === 5 && m.end))),
    ).toContain(marker);
    const late = await claims(next);
    await late.get(one)!.run();
    await until(async () => (await open()).filter((m) => m.end).length === 4);
    await quiet();
    expect(again.prompts()).toHaveLength(2);
    await again.say("select 3");
    const [three] = await again.cards();
    const fresh = await claims(next);
    await fresh.get(three)!.run();
    const { page } = await next.send({ command: "history", ...target });
    expect(page).toContainEqual(expect.objectContaining({ id: two, project: previous.project }));
    expect(page).toContainEqual(expect.objectContaining({ id: three, project: agent.project }));
  });

  it("tells again a decision that a restart cut before the agent read it", async () => {
    const dir = folder();
    const app = await boot(dir);
    const chat = await talk(app, "reads nothing");
    await chat.say("select 1");
    const [request] = (await claims(app)).values();
    await request.run();
    await until(() => chat.prompts().length === 2);
    await app.close();
    const next = await boot(dir, { [chat.registrationId]: agent });
    const again = await talk(next, "good", true, chat);
    await until(() => again.notes().some(({ text }) => text?.includes(marker)), "the read");
    await quiet();
    expect(again.prompts()).toHaveLength(1);
  });
});

describe("the limits", () => {
  it.each([
    ["a tool that is not ours", "notClosed"],
    ["another name", "notClosed"],
    ["an instruction file", "notClosed"],
    ["not isolated", "unsupported"],
    ["an old version", "unsupported"],
    ["silent at start", "failed"],
    ["refuses the folder", "failed"],
    ["a broken call", "failed"],
    ["signed out", "signedOut"],
    ["a line too long", "failed"],
    ["crash", "failed"],
    ["no end", "tooLong"],
    ["usage limit", "limit"],
  ])("ends the reply and the process on %s", async (fake, end) => {
    const app = await boot(folder());
    const chat = await talk(app, fake);
    const reply = await chat.say("say hello");
    expect(reply.end).toBe(end);
    expect(words(reply)).not.toContain("It ran.");
    if (fake === "crash") expect(words(reply)).toBe("I had just");
    expect(Buffer.byteLength(words(reply))).toBeLessThanOrEqual(config.ASK_MAX_REPLY);
    if (end !== "limit" && end !== "tooLong") await until(() => gone(chat.pid()), "its end");
    const { agents } = await app.ask({ action: "list", profileId: "a" });
    expect(agents).toEqual({
      claude: "notFound",
      "codex-cli": end === "signedOut" || end === "unsupported" ? end : "found",
    });
  });

  it("refuses every permission", async () => {
    const chat = await talk(await boot(folder()), "asks a permission");
    expect((await chat.say("say hello")).end).toBe("done");
    expect(chat.notes().find(({ permission }) => permission)).toEqual({
      permission: { error: { code: -32601, message: "Not available" } },
    });
  });

  it("kills an agent that ignores Stop and the end of its input, with what it started", async () => {
    const app = await boot(folder());
    const chat = await talk(app, "deaf");
    await chat.send("wait here");
    await until(() => chat.prompts().length);
    await app.ask({ action: "stop", conversationId: chat.conversationId });
    expect((await chat.replied()).end).toBe("stopped");
    const child = chat.notes().find((note) => note.child).child;
    await until(() => gone(chat.pid()) && gone(child), "both to leave");
    // The next question gets a new process.
    await chat.send("wait here");
    await until(() => chat.prompts().length === 2);
    await app.close();
    expect(gone(chat.pid())).toBe(true);
  });

  it("stops at 20 queries for one question", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    const sql = Array.from({ length: 21 }, (_, i) => `select ${i}`).join("\n");
    expect((await chat.say(sql)).end).toBe("tooLong");
    expect(await chat.cards()).toHaveLength(config.ASK_MAX_QUERIES);
    // The person writes again, so the count starts again.
    expect((await chat.say("say hello")).end).toBe("done");
  });

  it("keeps four agents, and gives the place of one that waits", async () => {
    const app = await boot(folder());
    const access = await app.send({ command: "registerAsk", agent });
    const chats: Awaited<ReturnType<typeof talk>>[] = [];
    for (let i = 0; i < 5; i++) {
      const chat = await talk(app, "good", true, access);
      chats.push(chat);
      if (i === 4) break;
      await chat.send("wait here");
      await until(() => chat.prompts().length, "its start");
    }
    expect(await chats[4].send("say hello")).toEqual({ busy: true });
    expect(await chats[4].open()).toBeNull();
    expect(await chats[0].send("say hello")).toEqual({ busy: true });
    await app.ask({ action: "stop", conversationId: chats[0].conversationId });
    await chats[0].replied();
    // The refused Send left no question, so the person can still change the choice to share.
    expect(await app.send({ ...chats[4].grant, share: false })).toBeTruthy();
    const { generation } = await app.send(chats[4].grant);
    const { conversationId, registrationId } = chats[4];
    const send = { action: "send", conversationId, registrationId, generation, text: "say hello" };
    expect(await app.ask(send)).toEqual({});
    expect((await chats[4].replied()).end).toBe("done");
    await app.send({ ...chats[4].grant, share: true });
    expect((await chats[4].open()).conversation.share).toBe(false);
    await app.ask({ action: "share", conversationId, share: true });
    expect((await chats[4].open()).conversation.share).toBe(true);
    await app.send({ ...chats[4].grant, share: false });
    expect((await chats[4].open()).conversation.share).toBe(false);
    await until(() => gone(chats[0].pid()), "the oldest to leave");
  });

  it("ends an agent after five minutes without a reply or an open request", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("select 1");
    const pid = chat.pid();
    const later = Date.now() + config.ASK_IDLE_MS;
    const clock = vi.spyOn(app.ctx, "now").mockImplementation(() => later);
    // The lease would have ended too: a host renews it.
    await app.send({
      command: "attach",
      profiles: [billing],
      agents: { [chat.registrationId]: agent },
    });
    process.emit("SIGCONT");
    await quiet();
    expect(gone(pid)).toBe(false);
    const [open] = await chat.cards();
    requests.cancel(app.ctx, open, requests.get(app.ctx, open)!.sessionId);
    process.emit("SIGCONT");
    await until(() => gone(pid), "the idle agent to leave");
    clock.mockRestore();
  });

  it("cuts a result at 40,000 characters, on whole rows, and says so", () => {
    const message = cut({ terminal: { error: "\u0001".repeat(12_000) } });
    expect(message.length).toBeLessThanOrEqual(config.ASK_MAX_TEXT);
    expect(JSON.parse(message).terminal.truncated).toBe(true);
    const rows = Array.from({ length: 3000 }, (_, i) => [i, "x".repeat(20)]);
    const reply = {
      requestId: "r",
      terminal: { status: "approved", rows, fields: [], rowCount: 3000 },
    };
    const text = cut(reply);
    expect(text.length).toBeLessThanOrEqual(config.ASK_MAX_TEXT);
    const { terminal } = JSON.parse(text);
    expect(terminal).toMatchObject({ truncated: true, rowCount: 3000 });
    expect(terminal.rows).toEqual(rows.slice(0, terminal.rows.length));
    expect(terminal.rows.length).toBeGreaterThan(1000);
    const small = { requestId: "r", terminal: { rows: [[1]], truncated: false } };
    expect(JSON.parse(cut(small))).toEqual(small);
    expect(JSON.parse(cut({ terminal: { rows: [["x".repeat(50_000)]] } })).terminal.rows).toEqual(
      [],
    );
  });
});

describe("what is kept", () => {
  it("seals the text, and logs nothing of the agent, its environment or its errors", async () => {
    const dir = folder();
    const app = await boot(dir);
    const logs = (["error", "log", "warn"] as const).map((level) => vi.spyOn(console, level));
    const chat = await talk(app);
    const question = "a very private question";
    await chat.say(`${question}\nselect 1`);
    const [request] = (await claims(app)).values();
    await request.run({ status: "failed", error: "execution_unknown" });
    expect((await chat.replied(2)).end).toBe("done");
    const crash = await talk(app, "crash");
    await crash.say("say hello");
    const kept = JSON.stringify(
      (
        app.ctx.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .pluck()
          .all() as string[]
      ).map((table) => app.ctx.db.prepare(`SELECT * FROM "${table}"`).all()),
    );
    const files = ["", "-wal"].map((end) =>
      fs.readFileSync(join(dir, `app.sqlite${end}`), "latin1"),
    );
    for (const text of [kept, ...files, JSON.stringify(logs.map((spy) => spy.mock.calls))])
      for (const secret of [
        question,
        "waiting for your approval",
        marker,
        "private stderr",
        "I had just",
      ])
        expect(text).not.toContain(secret);
    // Bound to its own message: a copy moved to another one does not open.
    app.ctx.db.exec(
      "UPDATE messages SET payload=(SELECT payload FROM messages WHERE id=1) WHERE id=2",
    );
    expect((await chat.messages()).slice(0, 2).map(({ parts }) => parts)).toEqual([
      [{ text: `${question}\nselect 1` }],
      null,
    ]);
  });

  it("starts the agent closed, in an empty folder, with the person's environment and our rules", async () => {
    const dir = folder();
    const chat = await talk(await boot(dir));
    await chat.say("/plugin list\nWhat does @/etc/hosts contain?");
    expect(chat.prompts()[0]).toBe(
      "Question from the person:\n/plugin list\nWhat does @/etc/hosts contain?",
    );
    const [{ args, cwd }, { start }] = chat.notes();
    expect(args).toEqual(["app-server", "-c", "features.plugins=false"]);
    expect(cwd).toBe(join(dir, "ask"));
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(start).toMatchObject({
      isolatedDynamicTools: true,
      ephemeral: true,
      environments: [],
      sandbox: "read-only",
      approvalPolicy: "never",
      developerInstructions: rules,
    });
    expect(start.dynamicTools.map(({ name }: { name: string }) => name).sort()).toEqual([
      "cancel_query",
      "get_query_result",
      "get_schema",
      "poll_results",
      "set_session_label",
      "submit_query",
    ]);
  });

  it("survives a store that refuses a write", async () => {
    const app = await boot(folder());
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const chat = await talk(app);
    app.ctx.db.exec(
      "CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'private'); END",
    );
    await chat.send("select 1");
    await until(() => log.mock.calls.length, "the report");
    expect(log.mock.calls).toEqual([["[gatekeeper] Ask failed"]]);
    app.ctx.db.exec("DROP TRIGGER full");
    expect((await chat.open()).conversation.replying).toBe(false);
    expect(await chat.send("say hello")).toEqual({});
    expect((await chat.replied()).end).toBe("done");
  });

  it("renames and deletes, but never with an open request", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    const { conversationId } = chat;
    await chat.say("select 1");
    expect(await app.ask({ action: "rename", conversationId, title: " Orders " })).toEqual({});
    expect((await chat.open()).conversation).toMatchObject({ title: "Orders", waiting: 1 });
    expect(await app.ask({ action: "delete", conversationId })).toBeNull();
    const [request] = (await claims(app)).values();
    await request.run();
    await chat.replied(2);
    expect((await chat.open()).conversation.title).toBe("Orders");
    expect(await app.ask({ action: "delete", conversationId })).toEqual({});
    expect(await chat.open()).toBeNull();
    expect(app.ctx.db.prepare("SELECT count(*) FROM messages").pluck().get()).toBe(0);
    await until(() => gone(chat.pid()), "its agent to leave");
    // Its requests stay in the Audit Trail.
    expect((await app.send({ command: "history", ...target })).page).toHaveLength(1);
  });

  it("pages a long conversation, returns only what changed and gives a new process a short past", async () => {
    const dir = folder();
    const app = await boot(dir);
    const chat = await talk(app);
    await chat.say("say hello");
    const { conversationId } = chat;
    const past = new Conversations(app.ctx, askKey);
    for (let i = 0; i < 40; i++)
      past.add(conversationId, "person", [{ text: `${i} ${"x".repeat(config.ASK_MAX_TEXT - 5)}` }]);
    const last = await chat.open();
    expect(last.more).toBe(true);
    const list = await app.ask({ action: "list", profileId: "a" });
    expect(list.conversations[0].lastQuestion).toBe(`39 ${"x".repeat(77)}`);
    const older = await app.ask({ action: "open", conversationId, before: last.messages[0].id });
    expect(older.more).toBe(false);
    expect(older.messages.length + last.messages.length).toBe(42);
    const from = last.messages.at(-1).id;
    expect((await app.ask({ action: "open", conversationId, from })).messages).toHaveLength(1);
    const text = past.earlier(conversationId, from + 1);
    expect(text).toHaveLength(config.ASK_MAX_TEXT);
    expect(text).toMatch(/39 x+$/);
  });

  it("answers nothing for a stale grant, another agent or a connection that is gone", async () => {
    const app = await boot(folder());
    const chat = await talk(app);
    await chat.say("say hello");
    const { conversationId, registrationId } = chat;
    const send = { action: "send", conversationId, registrationId, text: "say hello" };
    expect(await app.ask({ ...send, generation: randomUUID() })).toBeNull();
    // Without the choice to share, a Send starts no conversation.
    const other = { ...chat.grant, conversationId: randomUUID() };
    expect(await app.send(other)).toBeNull();
    await app.send({
      command: "setProfiles",
      profiles: [{ ...billing, destinationRevision: "2" }],
    });
    expect(await chat.open()).toBeNull();
    expect(await app.send(chat.grant)).toBeNull();
    await app.send({ command: "setProfiles", profiles: [] });
    expect(await chat.open()).toBeNull();
  });
});
