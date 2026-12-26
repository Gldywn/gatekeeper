// What Ask needs from an agent, and nothing about any one of them. The service keeps the
// conversation and the turns. An agent only reads one text and replies.

export type AskEvent =
  | { text: string }
  | { tool: string }
  /** `limit` is the agent's own usage limit. */
  | { end: "done" | "stopped" | "limit" | "failed" };

export interface AskTool {
  name: string;
  description?: string;
  inputSchema: object;
}

/** Ours, the same for every agent. */
export interface AskTools {
  list(): Promise<AskTool[]>;
  call(name: string, input: unknown, signal: AbortSignal): Promise<{ text: string; ok: boolean }>;
}

export interface AskSession {
  /** Throws `AskFailure` if the agent leaves its limits, and any error if its process ends. */
  prompt(text: string): AsyncIterable<AskEvent>;
  /** Returns once the reply has ended, or the process if it did not listen. */
  interrupt(): Promise<void>;
  close(): Promise<void>;
  alive(): boolean;
}

export interface AskStart {
  path: string;
  env: Record<string, string>;
  cwd: string;
  rules: string;
  tools: AskTools;
  signal: AbortSignal;
  /** The command that runs an agent and ends all its processes when descriptor 3 closes. */
  guard?: string[];
}

export interface AskAgent {
  id: string;
  start(options: AskStart): Promise<AskSession>;
}

export class AskFailure extends Error {
  constructor(readonly kind: "signedOut" | "unsupported" | "notClosed") {
    super(kind);
  }
}
