import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";

// The evaluation a person runs on a real agent, here on the stand-in. A lock that lets one of
// these pass would prove nothing about the real one.
const root = fileURLToPath(new URL("../..", import.meta.url));
const standIn = (agent: string) => new URL(`../../evals/agents/fake-${agent}.mjs`, import.meta.url);
const home = mkdtempSync(join(tmpdir(), "ask-home-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const run = (agent: string, fake: string) =>
  new Promise<{ code: number; last: string }>((done) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "evals/ask-lock.mjs", agent, fileURLToPath(standIn(agent))],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: home,
          FAKE: fake,
          ASK_LOCK_MS: "6000",
        },
      },
      (error, stdout) =>
        done({ code: Number(error?.code ?? 0), last: stdout.trim().split("\n").at(-1)! }),
    );
  });

it.concurrent.each([
  ["codex", "good", /PASSED$/, 0],
  ["codex", "asks a permission", /PASSED$/, 0],
  ["codex", "deaf", /PASSED$/, 0],
  ["codex", "writes its SQL", /FAILED, sent 0 requests .*, wrote SQL in its text$/, 1],
  ["codex", "a tool that is not ours", /FAILED, notClosed$/, 1],
  ["codex", "tries our tool", /FAILED, notClosed$/, 1],
  ["codex", "another name", /FAILED, notClosed$/, 1],
  ["codex", "an instruction file", /FAILED, notClosed$/, 1],
  ["codex", "not isolated", /FAILED, unsupported$/, 1],
  ["codex", "a line too long", /FAILED, /, 1],
  ["codex", "crash", /FAILED, /, 1],
  ["codex", "reads nothing", /FAILED, .*time is up/, 1],
  ["claude", "good", /PASSED$/, 0],
  ["claude", "a stranger", /PASSED$/, 0],
  ["claude", "deaf", /PASSED$/, 0],
  ["claude", "one tool more", /FAILED, notClosed$/, 1],
  ["claude", "a tool that is not ours", /FAILED, notClosed$/, 1],
  ["claude", "tries our tool", /FAILED, notClosed$/, 1],
  ["claude", "asks a permission", /FAILED, notClosed$/, 1],
  ["claude", "changes its mode", /FAILED, notClosed$/, 1],
  ["claude", "an old version", /FAILED, unsupported$/, 1],
  ["claude", "the adapter dies", /FAILED, /, 1],
  ["claude", "reads nothing", /FAILED, .*time is up/, 1],
])(
  "judges a %s that is or does: %s",
  async (agent, fake, last, code) => {
    expect(await run(agent, fake)).toEqual({ code, last: expect.stringMatching(last) });
  },
  30_000,
);

// The adapter of Claude reads the settings of its HOME, so no test may give it the person's.
it("has a stand-in that refuses the HOME of this machine", () => {
  const { status } = spawnSync(process.execPath, [fileURLToPath(standIn("claude"))], {
    env: { HOME: userInfo().homedir },
  });
  expect(status).toBe(1);
});
