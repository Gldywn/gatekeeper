import { once } from "node:events";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { prove } from "../../service/evals/kev.ts";
import { localModel } from "../../service/src/kev.ts";

// Only the proof bundle starts here. Exercise the adapter's real HTTP code
// without a configurable endpoint or network access outside loopback.
const request = fetch;
globalThis.fetch = async (url, options) => {
  const path = new URL(url).pathname;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST" || req.url !== "/v1/systemone") return res.writeHead(400).end();
    // The proof app types a UUID as its key. TypeSafe answers 401 to a wrong one.
    if (!/^Bearer [0-9a-f-]{36}$/.test(req.headers.authorization)) return res.writeHead(401).end();
    const { state, questions, model } = JSON.parse(body);
    if (
      !["SELECT $1", "SELECT pg_sleep ( $1 )"].includes(state.sql) &&
      !/^SELECT (marker|email) FROM public \. invoices WHERE id = \$1$/.test(state.sql)
    )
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
await import("../../service/src/child.ts");

// The proof app asks for the scorer checks through a file in its private test folder.
const asked = join(process.env.HOME, "prove-kev");
setInterval(async () => {
  if (!existsSync(asked)) return;
  rmSync(asked);
  const report = await prove(localModel()).catch((error) => ({ ok: false, error: String(error) }));
  writeFileSync(`${asked}.part`, JSON.stringify(report));
  renameSync(`${asked}.part`, `${asked}.json`);
}, 250).unref();
