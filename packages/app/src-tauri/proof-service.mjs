import { once } from "node:events";
import { createServer } from "node:http";

// Only the proof bundle starts here. Exercise the adapter's real HTTP code
// without a configurable endpoint or network access outside loopback.
const request = fetch;
globalThis.fetch = async (url, options) => {
  const path = new URL(url).pathname;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "GET" && req.url === "/v1/models" && !body)
      return res.end(JSON.stringify({ models: [{ name: "jev-1.13.0" }] }));
    if (req.method !== "POST" || req.url !== "/v1/systemone") return res.writeHead(400).end();
    const { state, questions, model } = JSON.parse(body);
    if (!/^SELECT (marker|email) FROM public \. invoices WHERE id = \$1$/.test(state.sql))
      return res.writeHead(400).end();
    const answers = Object.fromEntries(
      Object.keys(questions).map((id) => [
        id,
        { type: "noul", noul: state.sql.includes("email") && id === "personal_disclosure" ? 1 : 0 },
      ]),
    );
    res.end(JSON.stringify({ model, answers }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const reply = await request(`http://127.0.0.1:${server.address().port}${path}`, options);
    return new Response(await reply.arrayBuffer(), { status: reply.status });
  } finally {
    server.closeAllConnections();
    server.close();
  }
};
await import("../../server/app-only/child.ts");
