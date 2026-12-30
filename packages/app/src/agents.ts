export const clients = {
  "codex-cli": "Codex CLI",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  other: "Other",
};

/** The agents of Ask by their harness, in the order of the menu. */
export const askAgents: Record<string, string> = {
  "codex-cli": clients["codex-cli"],
  claude: clients["claude-code"],
};
