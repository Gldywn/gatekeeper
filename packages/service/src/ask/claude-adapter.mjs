// Speaks the Agent Client Protocol for the person's own Claude Code. This does what the command of
// the package does around its public entry, without the log file, the other commands and the second
// version of the protocol.
import { serveAcp } from "@agentclientprotocol/claude-agent-acp";

// Only the protocol goes to the standard output.
console.log = console.info = console.warn = console.debug = console.error;
process.on("unhandledRejection", () => {});
const acp = serveAcp(undefined, { protocols: "v1" });
const leave = () => acp.dispose().finally(() => process.exit(0));
acp.closed.then(leave, leave);
process.on("SIGTERM", leave);
process.stdin.resume();
