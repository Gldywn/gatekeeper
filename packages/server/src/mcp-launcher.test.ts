import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawn, primaryRoot, statSync } = vi.hoisted(() => ({
  spawn: vi.fn(),
  primaryRoot: vi.fn(),
  statSync: vi.fn(),
}));
vi.mock("node:child_process", async (actual) => ({
  ...(await actual<typeof import("node:child_process")>()),
  spawn,
}));
vi.mock("node:fs", async (actual) => ({
  ...(await actual<typeof import("node:fs")>()),
  statSync,
}));
vi.mock("../../../scripts/servers.mjs", () => ({ primaryRoot }));

const launcher = fileURLToPath(new URL("../../../scripts/mcp-server.mjs", import.meta.url));
const root = dirname(dirname(launcher));
const child = { on: vi.fn(), kill: vi.fn() };
const gitDir = (isDir: boolean) => statSync.mockReturnValue({ isDirectory: () => isDir });

async function launch(): Promise<NodeJS.ProcessEnv> {
  vi.resetModules();
  spawn.mockClear();
  await import(launcher);
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    [join("packages", "server", "dist", "index.js")],
    expect.objectContaining({ argv0: "node", cwd: root, stdio: "inherit" }),
  );
  return spawn.mock.calls[0][2].env;
}

beforeEach(() => {
  vi.clearAllMocks();
  spawn.mockReturnValue(child);
  primaryRoot.mockReturnValue(root);
  gitDir(true);
  vi.spyOn(process, "on").mockReturnValue(process);
  // What a session could inherit from a shell set up for the shared install, or a dev server.
  vi.stubEnv("GATEKEEPER_DB", "/home/me/.gatekeeper/requests.db");
  vi.stubEnv("GATEKEEPER_TOKEN", "shared");
  vi.stubEnv("GATEKEEPER_BROKER_PORT", "9999");
  vi.stubEnv("GATEKEEPER_BROKER_SOCKET", "/tmp/gk-dev-x/broker.sock");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("project MCP launcher", () => {
  it("runs the primary checkout's build with the environment it was given", async () => {
    expect(await launch()).toEqual({ ...process.env });
    expect(statSync).toHaveBeenCalledWith(join(root, ".git"));
  });

  it.each([
    ["a linked worktree", () => primaryRoot.mockReturnValue("/elsewhere/main")],
    ["a checkout whose .git is not a directory", () => gitDir(false)],
    [
      "a checkout whose primary cannot be told",
      () =>
        primaryRoot.mockImplementation(() => {
          throw new Error("not a git repository");
        }),
    ],
  ])("gives %s its own database, token and port", async (_, setup) => {
    setup();
    const env = await launch();
    expect(env.GATEKEEPER_DB).toBe(join(root, ".gatekeeper", "requests.db"));
    expect(env.GATEKEEPER_TOKEN).toMatch(/^[\w-]{43}$/);
    expect(env.GATEKEEPER_NOTIFY).toBe("off");
    expect(env.GATEKEEPER_BROKER_SOCKET).toBeUndefined();
    const port = Number(env.GATEKEEPER_BROKER_PORT);
    expect(port).toBeGreaterThanOrEqual(10000);
    expect(port).toBeLessThan(20000);
    const again = await launch();
    expect(again.GATEKEEPER_BROKER_PORT).toBe(env.GATEKEEPER_BROKER_PORT);
    expect(again.GATEKEEPER_TOKEN).not.toBe(env.GATEKEEPER_TOKEN);
  });

  it("passes signals to the server and exits with it", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await launch();
    const onSignal = vi.mocked(process.on).mock.calls.find(([sig]) => sig === "SIGTERM")?.[1];
    (onSignal as () => void)();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    const onExit = child.on.mock.calls.find(([event]) => event === "exit")?.[1];
    onExit(3, null);
    expect(exit).toHaveBeenCalledWith(3);
  });
});

describe("primary checkout detection", () => {
  it("tells the primary checkout from its linked worktrees", async () => {
    const { primaryRoot: real } = await vi.importActual<{ primaryRoot: (root: string) => string }>(
      "../../../scripts/servers.mjs",
    );
    // An inherited GIT_DIR (a test run from a git hook) would point every call below at the
    // developer's own repository.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
    }
    // Real paths, since git answers with them (macOS's /var is a link to /private/var).
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "gk-primary-")));
    const main = join(tmp, "main");
    const wt = join(tmp, "wt");
    const other = join(tmp, "other");
    try {
      // No hooks and no signing: a developer's global settings must not reach a throwaway repo.
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
            ...args,
          ],
          { stdio: "ignore" },
        );
      git("init", "-q", main);
      git("-C", main, "commit", "-q", "--allow-empty", "-m", "init");
      git("-C", main, "worktree", "add", "-q", "-b", "wt", wt);
      git("init", "-q", other);
      // What a session started from a git hook in another repository inherits.
      vi.stubEnv("GIT_DIR", join(other, ".git"));
      expect(real(main)).toBe(main);
      expect(real(wt)).toBe(main);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
