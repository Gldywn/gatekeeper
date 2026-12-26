// What both stand-ins do with a text. The question says it, so that a test reads as one conversation.
export async function follow(text, { fake, names, call, say }) {
  if (fake === "reads nothing" && text.startsWith("Gatekeeper: ")) await new Promise(() => {});
  const decided = text.match(/^Gatekeeper: th(?:is|ese) requests? (?:is|are) decided: ([^.]+)\./m);
  if (decided) {
    for (const request_id of decided[1].split(", ")) {
      const { terminal, state, error } = await call("get_query_result", { request_id });
      say(`Read ${JSON.stringify(terminal ?? state ?? error)}`);
    }
    return;
  }
  const question = text.split("Question from the person:\n").at(-1);
  if (question.startsWith("wait") || question.includes("one hundred")) {
    say("Working");
    await new Promise(() => {});
  }
  if (names.includes("set_session_label"))
    await call("set_session_label", { label: "Orders last month" });
  const queries = question.includes("Send both queries")
    ? ["SELECT count(*) FROM orders", "SELECT name, sum(total) FROM customers GROUP BY name"]
    : question.split("\n").filter((line) => /^select/i.test(line));
  for (const sql of queries) {
    const { requestId } = await call("submit_query", { sql, intent: "Count orders" });
    if (question.includes("read it"))
      await call("get_query_result", { request_id: requestId, wait_ms: 5000 });
  }
  say(question.startsWith("say ") ? question.slice(4) : "I am waiting for your approval.");
}
