import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as blob from "@vercel/blob";
import { checkBotId } from "botid/server";
import { databases, systems } from "../src/survey-options.js";

// As on the waitlist, keep retries inside the function deadline.
process.env.VERCEL_BLOB_RETRIES = "1";

function answers(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  if (Object.keys(input).some((key) => key !== "os" && key !== "databases")) return;
  const { os, databases: selected = [] } = input as Record<string, unknown>;
  if (os !== undefined && (typeof os !== "string" || !systems.includes(os))) return;
  if (!Array.isArray(selected) || selected.length > databases.length) return;
  if (!os && !selected.length) return;
  // Rebuild from the menu so unknown or repeated choices cannot reach the store.
  const choices = databases.filter((name) => selected.includes(name));
  if (choices.length === selected.length) return { os, databases: choices };
}

export async function collect(
  request: Request,
  store: Pick<typeof blob, "put">,
  verify = checkBotId,
) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/api/survey") {
    return new Response(null, { status: 404 });
  }
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return new Response(null, { status: 415 });
  }
  if (Number(request.headers.get("content-length")) > 512)
    return new Response(null, { status: 413 });
  const body = await request.arrayBuffer().catch(() => null);
  if (!body) return new Response(null, { status: 400 });
  if (body.byteLength > 512) return new Response(null, { status: 413 });
  let response: ReturnType<typeof answers>;
  try {
    response = answers(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!response) return new Response(null, { status: 400 });

  const abortSignal = AbortSignal.timeout(8000);
  const verification = verify({
    advancedOptions: { checkLevel: "basic" },
    developmentOptions: { isDevelopment: process.env.NODE_ENV === "development" },
  }).catch(() => null);
  const verdict = await Promise.race([verification, once(abortSignal, "abort").then(() => null)]);
  if (typeof verdict?.isBot !== "boolean") {
    console.error("Survey BotID check failed.");
    return new Response(null, { status: 503 });
  }
  if (verdict.isBot) return new Response(null, { status: 403 });

  try {
    await store.put(`survey/v1/${randomUUID()}.json`, JSON.stringify(response), {
      abortSignal,
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "application/json",
    });
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof blob.BlobServiceRateLimited) return new Response(null, { status: 429 });
    console.error("Survey write failed.");
    return new Response(null, { status: 503 });
  }
}

export function POST(request: Request) {
  return collect(request, blob);
}
