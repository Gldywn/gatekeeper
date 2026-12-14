#!/usr/bin/env node
// The npm `bin` entry points at the compiled dist/index.js; tsc preserves this
// shebang, so `npx @gldywn/gatekeeper-mcp-server` execs it directly.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startRuntime } from "./runtime.js";

async function main(): Promise<void> {
  const runtime = await startRuntime();
  const { server } = runtime.createSession();

  // With stdio the process belongs to its only client.
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    try {
      await server.close();
    } finally {
      runtime.close();
      process.exit(0);
    }
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  console.error("[gatekeeper] MCP server ready on stdio");
}

main().catch((err) => {
  console.error("[gatekeeper] fatal:", err);
  process.exit(1);
});
