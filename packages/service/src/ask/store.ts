import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { ASK_MAX_TEXT } from "../config.js";
import { OPEN_STATES, type StoreContext } from "../store/db.js";
import type { Destination } from "../store/types.js";
import type { AskEvent, AskFailure } from "./agent.js";

export type Part = { text: string } | { request: string };
/** `tooLong` is one of our own bounds, `limit` the agent's. */
export type End = Extract<AskEvent, { end: unknown }>["end"] | AskFailure["kind"] | "tooLong";

export interface Message {
  id: number;
  author: "person" | "agent";
  at: number;
  /** Null when the key that sealed the text is gone. */
  parts: Part[] | null;
  /** Null on a question, and on a reply that still runs. */
  end: End | null;
}

export type Conversation = Destination & { id: string; agent: string; title: string | null };

const OPEN = `SELECT count(*) FROM requests r JOIN sessions s USING (session_id)
  WHERE r.state IN ${OPEN_STATES} AND s.conversation_id=`;

// What the agent can learn from a decision: rows or an error it may read, or the person's words.
const READABLE = `r.result_json IS NOT NULL AND (r.state IN ('approved','failed') OR (r.state='rejected'
  AND json_extract(r.policy_json,'$.declinedBy')='human'
  AND json_extract(r.result_json,'$.typedReason') IS NOT NULL))`;

// Conversations, their sealed messages, and the decisions no reply has told the agent about.
export class Conversations {
  constructor(
    private readonly ctx: StoreContext,
    private readonly key: Buffer,
  ) {
    // A reply cannot outlive the service that ran it.
    ctx.db.exec("UPDATE messages SET end='stopped' WHERE author='agent' AND end IS NULL");
  }

  // Nonce, tag, text. A copy opens only as the same message of the same conversation.
  private seal(conversation: string, id: number, parts: Part[]) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(`${conversation}/${id}`));
    const text = Buffer.concat([cipher.update(JSON.stringify(parts), "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), text]);
  }

  private unseal(conversation: string, id: number, sealed: Buffer): Part[] | null {
    try {
      const open = createDecipheriv("aes-256-gcm", this.key, sealed.subarray(0, 12), {
        authTagLength: 16,
      });
      open.setAAD(Buffer.from(`${conversation}/${id}`)).setAuthTag(sealed.subarray(12, 28));
      return JSON.parse(
        `${open.update(sealed.subarray(28), undefined, "utf8")}${open.final("utf8")}`,
      );
    } catch {
      return null;
    }
  }

  // The key covers the entire visible set even when only a prefix fits in a prompt.
  fingerprint({ profileId, destinationRevision }: Destination, names: string[]) {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([profileId, destinationRevision, names]))
      .digest("hex");
  }

  questions(fingerprint: string, profileId: string) {
    const row = this.ctx.db
      .prepare(
        "SELECT attempted_at, payload FROM ask_questions WHERE profile_id=? AND fingerprint=?",
      )
      .get(profileId, fingerprint) as { attempted_at: number; payload: Buffer | null } | undefined;
    if (!row) return;
    if (!row.payload) return this.ctx.now() - row.attempted_at < 86_400_000 ? [] : undefined;
    return this.unseal(fingerprint, 0, row.payload)?.flatMap((p) => ("text" in p ? [p.text] : []));
  }

  keepQuestions(
    { profileId, destinationRevision }: Destination,
    fingerprint: string,
    questions?: string[],
  ) {
    // Reserve the attempt before starting. A crash must not spend quota again on every launch.
    const payload = questions
      ? this.seal(
          fingerprint,
          0,
          questions.map((text) => ({ text })),
        )
      : null;
    this.ctx.db
      .prepare("INSERT OR REPLACE INTO ask_questions VALUES (?,?,?,?,?)")
      .run(profileId, destinationRevision, fingerprint, this.ctx.now(), payload);
  }

  get(id: string) {
    return this.ctx.db
      .prepare(`SELECT id,agent,title,profile_id AS profileId,destination_revision AS destinationRevision
        FROM conversations WHERE id=?`)
      .get(id) as Conversation | undefined;
  }

  /** Newest first. One that never got a question is not a conversation yet. */
  list(where: { id: string } | { profileId: string; before?: { at: number; id: string } }) {
    const [filter, args] =
      "id" in where
        ? ["c.id=?", [where.id]]
        : [
            "c.profile_id=? AND (c.active_at,c.id)<(?,?)",
            [where.profileId, where.before?.at ?? Number.MAX_SAFE_INTEGER, where.before?.id ?? ""],
          ];
    return this.ctx.db
      .prepare(`SELECT c.id,c.agent,c.title,c.share_results AS share,c.active_at AS at,
        EXISTS (SELECT 1 FROM profiles p WHERE p.profile_id=c.profile_id
          AND p.destination_revision=c.destination_revision) AS current,
        (${OPEN}c.id) AS waiting FROM conversations c
        WHERE ${filter} AND c.active_at>0 AND c.profile_id IN (SELECT profile_id FROM profiles)
        ORDER BY c.active_at DESC,c.id DESC LIMIT 101`)
      .all(...args) as (Pick<Conversation, "id" | "agent" | "title"> & {
      share: number;
      at: number;
      current: number;
      waiting: number;
    })[];
  }

  /** Read the preview from the sealed question. Never copy it into the title column. */
  question(conversation: string, latest = false) {
    const row = this.ctx.db
      .prepare(
        `SELECT id,payload FROM messages WHERE conversation_id=? AND author='person' ORDER BY id ${latest ? "DESC" : "ASC"} LIMIT 1`,
      )
      .get(conversation) as { id: number; payload: Buffer };
    const [part] = this.unseal(conversation, row.id, row.payload) ?? [];
    return part && "text" in part ? part.text.trim().slice(0, 80).toWellFormed() : null;
  }

  *messages(conversation: string, before = Number.MAX_SAFE_INTEGER): Generator<Message> {
    const next = this.ctx.db.prepare(`SELECT id,author,created_at AS at,payload,end FROM messages
      WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT 1`);
    for (;;) {
      const row = next.get(conversation, before) as
        | (Omit<Message, "parts"> & { payload: Buffer })
        | undefined;
      if (!row) return;
      const { payload, ...message } = row;
      yield { ...message, parts: this.unseal(conversation, row.id, payload) };
      before = row.id;
    }
  }

  add(conversation: string, author: Message["author"], parts: Part[]) {
    const { db } = this.ctx;
    const id = db.prepare("SELECT coalesce(max(id),0)+1 FROM messages").pluck().get() as number;
    const at = this.ctx.now();
    db.prepare(
      "INSERT INTO messages (id,conversation_id,author,created_at,payload) VALUES (?,?,?,?,?)",
    ).run(id, conversation, author, at, this.seal(conversation, id, parts));
    db.prepare("UPDATE conversations SET active_at=? WHERE id=?").run(at, conversation);
    return id;
  }

  save(conversation: string, id: number, parts: Part[], end: End | null) {
    this.ctx.db
      .prepare("UPDATE messages SET payload=?, end=? WHERE id=? AND conversation_id=?")
      .run(this.seal(conversation, id, parts), end, id, conversation);
  }

  /** The end of the conversation before this message, as text for a new agent process. */
  earlier(conversation: string, before: number) {
    const sql = this.ctx.db.prepare("SELECT sql FROM requests WHERE id=?").pluck();
    let text = "";
    for (const { author, parts } of this.messages(conversation, before)) {
      const lines = (parts ?? []).map((part) =>
        "request" in part
          ? `You proposed: ${sql.get(part.request)}`
          : `${author === "person" ? "Person" : "You"}: ${part.text}`,
      );
      text = `${[...lines, text].filter(Boolean).join("\n")}`;
      if (text.length >= ASK_MAX_TEXT) return text.slice(-ASK_MAX_TEXT).toWellFormed();
    }
    return text;
  }

  open(conversation: string) {
    return this.ctx.db.prepare(`${OPEN}?`).pluck().get(conversation) as number;
  }

  /** Requests sent since the person last wrote. */
  sent(conversation: string) {
    return this.ctx.db
      .prepare(`SELECT count(*) FROM requests r JOIN sessions s USING (session_id)
        WHERE s.conversation_id=@id AND r.created_at>=(SELECT max(created_at) FROM messages
          WHERE conversation_id=@id AND author='person')`)
      .pluck()
      .get({ id: conversation }) as number;
  }

  /** Decisions to tell, oldest first. One the agent can no longer read is settled here. */
  due() {
    const { db, now, resultTtl } = this.ctx;
    const cutoff = now() - resultTtl;
    db.prepare("UPDATE requests SET told=1 WHERE told!=1 AND decided_at<=?").run(cutoff);
    return db
      .prepare(`SELECT r.id AS request,s.conversation_id AS conversation,
        t.registration_id AS registrationId,t.generation
        FROM requests r JOIN sessions s USING (session_id) JOIN current_targets t ON t.request_id=r.id
        WHERE r.told!=1 AND r.decided_at>? AND t.allowed AND ${READABLE}
        AND (r.told=0 OR r.state='rejected' OR json_extract(r.policy_json,'$.approval.source')='human')
        ORDER BY r.decided_at`)
      .all(cutoff) as {
      request: string;
      conversation: string;
      registrationId: string;
      generation: string;
    }[];
  }

  told(requests: string[]) {
    this.ctx.db
      .prepare("UPDATE requests SET told=1 WHERE id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(requests));
  }

  /** After a Stop only a decision the person takes themselves starts a reply again. */
  hush(conversation: string) {
    this.ctx.db
      .prepare(`UPDATE requests SET told=iif(state IN ('pending','leased'),2,1) WHERE told!=1
        AND session_id IN (SELECT session_id FROM sessions WHERE conversation_id=?)`)
      .run(conversation);
  }
}
