import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { MAX_INPUT } from "./protocol.js";
import { MAX_SESSIONS_PER_TRANSPORT } from "./sessions.js";

export async function* lines(socket: Socket) {
  let buffer: Buffer | undefined;
  let length = 0;
  for await (const chunk of socket) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (length + end - start > MAX_INPUT) throw new Error();
      if (!length && newline >= 0) {
        yield chunk.toString("utf8", start, end);
        start = end + 1;
        continue;
      }
      buffer ??= Buffer.allocUnsafe(MAX_INPUT);
      length += chunk.copy(buffer, length, start, end);
      if (newline < 0) break;
      yield buffer.toString("utf8", 0, length);
      length = 0;
      start = end + 1;
    }
  }
}

async function unixSocket(path: string, accept: (socket: Socket) => void) {
  const dir = lstatSync(dirname(path));
  if (
    !isAbsolute(path) ||
    Buffer.byteLength(path) >= 104 ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    (dir.mode & 0o077) !== 0
  )
    throw new Error("Private socket directory required.");

  const listener = createServer(accept);
  listener.maxConnections = MAX_SESSIONS_PER_TRANSPORT;
  listener.listen(path);
  await once(listener, "listening");
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    listener.close();
    throw error;
  }
  return {
    closed: new Promise<void>((resolve) => listener.once("close", () => resolve())),
    stop: () => listener.close(),
  };
}

const pipePrefix = "\\\\.\\pipe\\gatekeeper-";

async function namedPipe(path: string, accept: (socket: Socket) => void) {
  const id = path.slice(pipePrefix.length);
  if (!path.startsWith(pipePrefix) || !/^[a-f0-9-]{36}$/.test(id))
    throw new Error("Invalid pipe name.");

  // libuv uses the default pipe descriptor. Windows grants read access to Everyone
  // under that descriptor, so the helper sets the ACL when it creates both ends.
  const exe = fileURLToPath(new URL("./pipe.exe", import.meta.url));
  const child = spawn(exe, [id], {
    env: { SystemRoot: process.env.SystemRoot },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = () => child.kill();
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(stop, 5000);
  try {
    await once(child, "spawn");
    if ((await input.next()).value !== "ready") throw new Error("Private pipe unavailable.");
  } catch (error) {
    stop();
    await closed;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  async function connect() {
    for await (const name of input) {
      if (child.killed || child.exitCode !== null || !/^[a-f0-9]{32}$/.test(name)) break;
      accept(createConnection(pipePrefix + name));
    }
  }
  void connect().then(stop, stop);
  return { closed, stop };
}

export async function listenPrivate(path: string, handle: (socket: Socket) => Promise<void>) {
  const streams = new Map<Socket, Promise<void>>();
  const accept = (socket: Socket) => {
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const finished = handle(socket).catch(() => {
      socket.destroy();
    });
    streams.set(socket, finished);
    void Promise.all([closed, finished]).then(() => streams.delete(socket));
  };
  const { closed, stop } =
    process.platform === "win32" ? await namedPipe(path, accept) : await unixSocket(path, accept);
  return {
    closed,
    async close() {
      stop();
      for (const stream of streams.keys()) stream.destroy();
      await Promise.all([closed, ...streams.values()]);
    },
  };
}
