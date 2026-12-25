// Test only. The binary and its command protocol are absent from the app bundle.
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Executor, ExecutorConfig, RunOutcome, RunRequest } from "./contract.ts";

const binary = fileURLToPath(
  new URL("../../app/src-tauri/target/debug/examples/conformance", import.meta.url),
);
export function nativeFacts(config: ExecutorConfig, name: string) {
  return nativeStructure(config, [{ schema: null, name }]);
}
export function nativeStructure(config: ExecutorConfig, structure: object | "health") {
  const { host, port, user, database, tls, password } = config;
  const result = spawnSync(binary, ["--test-connection"], {
    env: { TMPDIR: process.env.TMPDIR },
    encoding: "utf8",
    timeout: 10000,
    input: JSON.stringify({
      fields: { name: "test", host, port, user, database, tls: tls.mode },
      password,
      ca: null,
      structure,
    }),
  });
  if (result.status !== 0) throw Error("Native inspection failed");
  return JSON.parse(result.stdout);
}
const refused: RunOutcome = {
  ok: false,
  kind: "refused",
  message: "The run request is invalid.",
  dispatched: false,
};

// The native host's explicit call for a change the service bound to write or destructive.
// The contract's run never takes one.
export type ChangeRequest = Omit<RunRequest, "access"> & { access: "write" | "destructive" };

export function native(
  config: Omit<ExecutorConfig, "tls"> & {
    tls: ExecutorConfig["tls"] | { mode: "require" };
    changeUser?: string;
  },
  lease?: number,
  shortCommit = false,
  temporary = process.env.TMPDIR,
): Executor & {
  probe(): Promise<boolean>;
  form(check: "read" | "proof" | "chosen"): Promise<unknown>;
  change(request: ChangeRequest): Promise<RunOutcome>;
} {
  const child = spawn(binary, shortCommit ? ["--short-commit"] : [], {
    env: {
      TMPDIR: temporary,
      PGHOST: "ignored.invalid",
      PGOPTIONS: "-c application_name=ignored",
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map<number, (reply: unknown) => void>();
  let serial = 0;
  let closing: Promise<void> | undefined;
  let ended = false;
  const exited = new Promise<void>((resolve) => {
    child.once("close", () => {
      ended = true;
      for (const finish of pending.values()) finish(undefined);
      pending.clear();
      resolve();
    });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, reply } = JSON.parse(line);
    pending.get(id)?.(reply);
    pending.delete(id);
  });
  function send<T>(body: object, missing: T): Promise<T> {
    if (ended) return Promise.resolve(missing);
    const id = ++serial;
    return new Promise((resolve) => {
      pending.set(id, (value) => resolve(value === undefined ? missing : (value as T)));
      child.stdin.write(`${JSON.stringify({ ...body, id })}\n`);
    });
  }
  const { host, port, user, database, tls, password } = config;
  const connection = {
    fields: { name: "", host, port, user, database, tls: tls.mode },
    change_user: config.changeUser,
    password,
    ca: tls.mode === "verify-full" && tls.ca ? { name: "ca.pem", pem: tls.ca } : null,
  };
  async function call(method: string, request: RunRequest | ChangeRequest) {
    if (
      closing ||
      !request ||
      typeof request.attemptId !== "string" ||
      !request.attemptId.isWellFormed() ||
      typeof request.sql !== "string" ||
      !request.sql.isWellFormed()
    )
      return refused;
    return send<RunOutcome>(
      { method, request, lease, connection },
      { ok: false, kind: "connection", message: "The connection was lost.", dispatched: true },
    );
  }
  return {
    probe() {
      return send({ method: "probe", connection }, false);
    },
    // A test in the connection form, through the process that starts and cleans up the child.
    form(check) {
      return send({ method: check, connection }, null);
    },
    run(request) {
      return call("run", request);
    },
    change(request) {
      return call("change", request);
    },
    async cancel({ attemptId }) {
      if (closing) return { kind: "notFound" };
      return send({ method: "cancel", attemptId }, { kind: "notFound" });
    },
    close() {
      closing ??= send({ method: "close" }, null).then(() => exited);
      return closing;
    },
  };
}
