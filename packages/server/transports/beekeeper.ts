import type { Socket } from "node:net";
import { z } from "zod";
import { brokerPort, brokerSocket } from "../src/config.js";
import type { NotifyMode } from "../src/notify.js";
import { startRuntime } from "../src/runtime.js";
import { lines, listenPrivate } from "./private.js";

// Readiness only. No MCP session until the relay and service authenticate each other.
const probe = z.object({ notify: z.enum(["both", "sound", "banner", "off"]) }).strict();

async function answer(socket: Socket, notify: NotifyMode) {
  const deadline = setTimeout(() => socket.destroy(), 5000);
  socket.once("close", () => clearTimeout(deadline));
  const line = (await lines(socket).next()).value;
  if (!line || socket.destroyed) return;
  const requested = probe.parse(JSON.parse(line));
  socket.end(`${JSON.stringify({ notify, notifyMismatch: requested.notify !== notify })}\n`, () =>
    socket.destroy(),
  );
}

export async function startBeekeeper(path: string) {
  // A development proxy owns the port itself. Its socket belongs to the dev launcher.
  const port = brokerPort();
  if (brokerSocket() || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Broker port required.");
  }
  const runtime = await startRuntime();
  const shutdown = () => runtime.close({ drain: true });
  try {
    if (!runtime.brokerOwner) throw new Error("Broker port unavailable.");
    const listener = await listenPrivate(path, (socket) => answer(socket, runtime.notifyMode));
    let closing: Promise<void> | undefined;
    function close() {
      closing ??= listener.close().finally(shutdown);
      return closing;
    }
    // A lost pipe helper leaves no way for a relay to reach this broker.
    const closed = listener.closed.then(async () => {
      const listenerLost = !closing;
      await close();
      return { listenerLost };
    });
    return { close, closed };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
