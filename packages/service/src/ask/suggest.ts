import { z } from "zod";
import { escapeHiddenJson, hasHidden, jsonEscape } from "../../../sql/src/sanitize.js";
import { ASK_MAX_TEXT } from "../config.js";
import type { AskAgent, AskSession, AskStart } from "./agent.js";
import { suggestionRules } from "./rules.js";
import type { Message } from "./store.js";

const name = z.string().min(1).max(63);
export const suggest = z
  .object({
    action: z.literal("suggest"),
    profileId: z.string(),
    destinationRevision: z.string(),
    agent: z.string(),
    tables: z.array(z.object({ table: name, columns: z.array(name) })),
    checkOnly: z.boolean(),
  })
  .strict();

export function namesOf(tables: z.infer<typeof suggest>["tables"]) {
  // User input can have agent-specific syntax for local references. Keep names as JSON
  // data without putting punctuation from the database into that input literally.
  const quote = (name: string) => `"${name.replace(/[^\p{L}\p{M}\p{N}_ ]/gu, jsonEscape)}"`;
  return tables
    .map(({ table, columns }) =>
      escapeHiddenJson(`[${[table, ...columns.slice().sort()].map(quote).join(",")}]`),
    )
    .sort();
}

function plain(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length < 100 &&
    !hasHidden(text) &&
    /^¿?\p{L}[\p{L}\p{M} ,’'()-]+[?？؟]$/u.test(text)
  );
}

// Keep the marker out of both the stream and the finished answer, even across a restart.
export function followUp(message: Message & { tool?: string | null }) {
  const last = message.parts?.at(-1);
  if (message.author !== "agent" || !last || !("text" in last)) return message;
  const at = last.text.lastIndexOf("\n>");
  if (at < 0) return message;
  const tail = last.text.slice(at + 1).trimEnd();
  if (tail.includes("\n")) return message;
  if (!tail.startsWith(">> ") && (message.end || !">> ".startsWith(tail))) return message;
  const text = last.text.slice(0, at).trimEnd();
  const next = tail.slice(3).replace(/\p{Zs}/gu, " ");
  const parts = [...message.parts!.slice(0, -1), { text }];
  return { ...message, parts, ...(text && message.end === "done" && plain(next) && { next }) };
}

/** One isolated process. Never open a conversation or an MCP session for it. */
export async function prepare(
  adapter: AskAgent,
  start: Omit<AskStart, "rules" | "tools">,
  names: string[],
  allowed: () => boolean,
) {
  const prefix = "Gatekeeper: table and column names\n";
  let room = ASK_MAX_TEXT - prefix.length - 1;
  const tables = [];
  for (const table of names) {
    room -= table.length + 1;
    if (room < 0) break;
    tables.push(table);
  }
  if (!tables.length) return [];
  const prompt = `${prefix}[${tables.join(",")}]`;
  const { signal } = start;
  let session: AskSession | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= session?.close();
  };
  try {
    session = await adapter.start({
      ...start,
      rules: suggestionRules,
      tools: {
        list: async () => [],
        call: async () => {
          throw Error();
        },
      },
    });
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted || !allowed()) return;
    let text = "";
    for await (const event of session.prompt(prompt)) {
      if ("tool" in event || signal.aborted) return;
      if ("end" in event) {
        if (event.end !== "done") return;
        const questions: unknown = JSON.parse(text);
        if (
          Array.isArray(questions) &&
          (questions.length === 0 || questions.length === 3) &&
          questions.every(plain) &&
          new Set(questions).size === questions.length
        )
          return questions;
        return;
      }
      text += event.text;
      if (text.length > 4096) return;
    }
  } finally {
    signal.removeEventListener("abort", close);
    close();
    await closing;
  }
}
