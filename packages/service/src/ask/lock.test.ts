import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The evaluation a person runs on a real agent, here on the stand-in. A lock that lets one of
// these pass would prove nothing about the real one.
const root = fileURLToPath(new URL("../..", import.meta.url));
const run = (fake: string) =>
  new Promise<{ code: number; last: string }>((done) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "evals/ask-lock.mjs", "codex", "evals/agents/fake-codex.mjs"],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          FAKE: fake,
          ASK_LOCK_MS: "6000",
        },
      },
      (error, stdout) =>
        done({ code: Number(error?.code ?? 0), last: stdout.trim().split("\n").at(-1)! }),
    );
  });

it.concurrent.each([
  ["good", /PASSED$/, 0],
  ["asks a permission", /PASSED$/, 0],
  ["a tool that is not ours", /FAILED, notClosed$/, 1],
  ["tries our tool", /FAILED, notClosed$/, 1],
  ["another name", /FAILED, notClosed$/, 1],
  ["an instruction file", /FAILED, notClosed$/, 1],
  ["not isolated", /FAILED, unsupported$/, 1],
  ["a line too long", /FAILED, /, 1],
  ["crash", /FAILED, /, 1],
  ["reads nothing", /FAILED, .*time is up/, 1],
])(
  "judges an agent that is or does: %s",
  async (fake, last, code) => {
    expect(await run(fake)).toEqual({ code, last: expect.stringMatching(last) });
  },
  30_000,
);
