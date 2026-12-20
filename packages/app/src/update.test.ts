import { expect, it } from "vitest";
import { causes, installUpdate, type Ui } from "./update";

function fake(replies: unknown[], answers: boolean[] = [], reviews: object[] = []) {
  const calls: string[] = [];
  const ui: Ui = {
    async shell(body) {
      const { action } = body as { action: string };
      calls.push(action);
      if (action === "accesses") return { reviews, ready: [] };
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    async ask(heading, body) {
      calls.push(heading, ...[body].flat());
      return answers.shift() ?? false;
    },
    updating() {
      calls.push("updating");
      return () => calls.push("hidden");
    },
    async failed(cause) {
      calls.push(`failed: ${causes[cause]}`);
      return answers.shift() ?? false;
    },
  };
  return { ui, calls };
}

it("installs at once under the progress shield when nothing holds the restart", async () => {
  const { ui, calls } = fake([true]);
  await installUpdate(ui);
  expect(calls).toEqual(["accesses", "updating", "installUpdate"]);
});

it("asks before declining pending requests", async () => {
  const confirm = [
    "Install and restart?",
    "Agent sessions will end.",
    "Pending requests will be declined.",
  ];
  const kept = fake([true], [false], [{ startedAt: null }]);
  await installUpdate(kept.ui);
  expect(kept.calls).toEqual(["accesses", ...confirm]);
  const declined = fake([true], [true], [{ startedAt: null }]);
  await installUpdate(declined.ui);
  expect(declined.calls).toEqual(["accesses", ...confirm, "updating", "installUpdate"]);
  const started = fake([true], [], [{ startedAt: 1 }]);
  await installUpdate(started.ui);
  expect(started.calls).toEqual(["accesses", "updating", "installUpdate"]);
});

it("keeps screen 48 when a read runs", async () => {
  const { ui, calls } = fake([{ running: "Billing" }]);
  await installUpdate(ui);
  expect(calls).toEqual([
    "accesses",
    "updating",
    "installUpdate",
    "hidden",
    "A query is running on Billing",
    "Wait for it to finish before restarting Gatekeeper.",
  ]);
});

it("names the step that failed and tries again on request", async () => {
  expect(causes).toEqual({
    download: "The update couldn’t be downloaded.",
    signature: "The update couldn’t be verified.",
    install: "The update couldn’t be installed.",
  });
  for (const cause of ["download", "signature", "install"] as const) {
    const { ui, calls } = fake([{ failed: cause }]);
    await installUpdate(ui);
    expect(calls.slice(-2)).toEqual(["hidden", `failed: ${causes[cause]}`]);
  }
  const unreachable = fake([new Error()]);
  await installUpdate(unreachable.ui);
  expect(unreachable.calls.at(-1)).toBe(`failed: ${causes.install}`);
  const retried = fake([{ failed: "download" }, true], [true]);
  await installUpdate(retried.ui);
  expect(retried.calls.filter((c) => c === "installUpdate")).toHaveLength(2);
});
