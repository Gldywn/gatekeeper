import { once } from "node:events";
import { chmodSync, lstatSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { MAX_INPUT } from "./protocol.js";
import { MAX_SESSIONS_PER_TRANSPORT } from "./sessions.js";

export async function* lines(socket: Readable, limit = MAX_INPUT) {
  let buffer: Buffer | undefined;
  let length = 0;
  for await (const chunk of socket) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (length + end - start > limit) throw new Error();
      if (!length && newline >= 0) {
        yield chunk.toString("utf8", start, end);
        start = end + 1;
        continue;
      }
      buffer ??= Buffer.allocUnsafe(limit);
      length += chunk.copy(buffer, length, start, end);
      if (newline < 0) break;
      yield buffer.toString("utf8", 0, length);
      length = 0;
      start = end + 1;
    }
  }
}

export function requirePrivateDir(path: string) {
  const dir = lstatSync(path);
  if (!isAbsolute(path) || !dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw new Error("Private directory required.");
}

export async function listenPrivate(path: string, handle: (socket: Socket) => Promise<void>) {
  requirePrivateDir(dirname(path));
  if (Buffer.byteLength(path) >= 104) throw new Error("Socket path too long.");
  const streams = new Map<Socket, Promise<void>>();
  const listener = createServer((socket) => {
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const finished = handle(socket).catch(() => {
      socket.destroy();
    });
    streams.set(socket, finished);
    void Promise.all([closed, finished]).then(() => streams.delete(socket));
  });
  listener.maxConnections = MAX_SESSIONS_PER_TRANSPORT;
  listener.listen(path);
  await once(listener, "listening");
  // A transient accept error must not take down existing sessions.
  listener.on("error", () => console.error("[gatekeeper] relay accept failed"));
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    listener.close();
    throw error;
  }
  return {
    async close() {
      const closed = once(listener, "close");
      listener.close();
      for (const stream of streams.keys()) stream.destroy();
      await Promise.all([closed, ...streams.values()]);
    },
  };
}
