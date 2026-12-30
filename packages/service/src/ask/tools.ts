import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ASK_MAX_TEXT } from "../config.js";
import type { AskBinding } from "../queue.js";
import type { ServiceSessions } from "../sessions.js";
import { SERVER_IDENTITY } from "../version.js";
import type { AskTools } from "./agent.js";

// Whole rows only, so that the agent never reads half a value. It learns of the cut from the
// field that already says so when the host cuts a result.
export function cut(reply: {
  terminal?: { rows?: unknown[]; fields?: unknown[]; error?: string };
}) {
  const text = JSON.stringify(reply);
  const { terminal } = reply;
  if (text.length <= ASK_MAX_TEXT || !terminal) return text;
  // Escapes can make even a bounded primary message larger than a delivery.
  if (terminal.error) {
    const short = { ...reply, terminal: { ...terminal, error: "", truncated: true } };
    let room = ASK_MAX_TEXT - JSON.stringify(short).length;
    for (const char of terminal.error) {
      room -= JSON.stringify(char).length - 2;
      if (room < 0) break;
      short.terminal.error += char;
    }
    return JSON.stringify(short);
  }
  if (!terminal.rows) return text;
  const short = { ...reply, terminal: { ...terminal, rows: [] as unknown[], truncated: true } };
  if (JSON.stringify(short).length > ASK_MAX_TEXT) short.terminal.fields = [];
  let room = ASK_MAX_TEXT - JSON.stringify(short).length;
  for (const row of terminal.rows) {
    room -= JSON.stringify(row).length + 1;
    if (room < 0) break;
    short.terminal.rows.push(row);
  }
  return JSON.stringify(short);
}

/** One ordinary MCP session for a conversation, with every check the relay's sessions have. */
export async function openTools(
  sessions: ServiceSessions,
  registrationId: string,
  binding: AskBinding,
): Promise<(AskTools & { sessionId: string; close(): Promise<void> }) | undefined> {
  const [remote, local] = InMemoryTransport.createLinkedPair();
  const session = sessions.open(local, registrationId, binding);
  if (!session) return;
  const client = new Client({ name: "gatekeeper-ask", ...SERVER_IDENTITY });
  await Promise.all([session.connected, client.connect(remote)]);
  return {
    sessionId: session.sessionId,
    close: () => client.close(),
    list: async () =>
      (await client.listTools()).tools.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    async call(name, input, signal) {
      const reply = (await client.callTool(
        { name, arguments: input as Record<string, unknown> },
        undefined,
        { signal },
      )) as CallToolResult;
      const [content] = reply.content;
      const text = content?.type === "text" ? content.text : "";
      return reply.isError ? { text, ok: false } : { text: cut(JSON.parse(text)), ok: true };
    },
  };
}
