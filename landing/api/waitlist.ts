import { once } from "node:events";
import * as blob from "@vercel/blob";
import { checkBotId } from "botid/server";

// Ten retries by default can outlive the function and suppress the failure log.
process.env.VERCEL_BLOB_RETRIES = "1";

function validEmail(email: string) {
  const at = email.lastIndexOf("@");
  if (email.length > 254 || at < 1 || at > 64) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).split(".");
  // Keep the address in one Blob path segment and reject spreadsheet formula prefixes.
  return (
    /^(?![+-])[a-z0-9_'+-]+(?:\.[a-z0-9_'+-]+)*$/.test(local) &&
    domain.length > 1 &&
    domain.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export async function signup(
  request: Request,
  store: Pick<typeof blob, "put" | "head">,
  verify = checkBotId,
) {
  // BotID and Blob share the deadline. Blob can still wait up to 2s before a retry.
  const abortSignal = AbortSignal.timeout(8000);
  const timeout = once(abortSignal, "abort").then(() => null);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return new Response(null, { status: 415 });
  }
  const data = await request.json().catch(() => null);
  if (data?.website) return new Response(null, { status: 204 });
  const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return new Response(null, { status: 400 });

  const platform = data.platform === undefined ? "mac" : data.platform;
  if (platform !== "mac" && platform !== "windows") return new Response(null, { status: 400 });

  const verification = verify({
    advancedOptions: { checkLevel: "basic" },
    developmentOptions: { isDevelopment: process.env.NODE_ENV === "development" },
  }).catch(() => null);
  const verdict = await Promise.race([verification, timeout]);
  if (typeof verdict?.isBot !== "boolean") {
    console.error("Waitlist BotID check failed.");
    return new Response(null, { status: 503 });
  }
  if (verdict.isBot) return new Response(null, { status: 403 });

  // Existing Mac signups have no platform in their path. Deduplicate per platform.
  const path = platform === "windows" ? `waitlist/windows/${email}` : `waitlist/${email}`;
  try {
    await store.put(path, new Date().toISOString(), {
      abortSignal,
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "text/plain",
    });
  } catch (error) {
    if (error instanceof blob.BlobServiceRateLimited) return new Response(null, { status: 429 });
    // The SDK has no distinct duplicate error. Check only after a failed write.
    try {
      abortSignal.throwIfAborted();
      const existing = await store.head(path, { abortSignal });
      if (existing.pathname === path) return new Response(null, { status: 204 });
    } catch (lookupError) {
      if (lookupError instanceof blob.BlobServiceRateLimited) {
        return new Response(null, { status: 429 });
      }
    }
    // SDK messages can include the path, which contains the subscriber's address.
    console.error(
      "Waitlist write failed. Check the private Blob connection.",
      error instanceof blob.BlobError ? error.constructor.name : "Unknown error",
    );
    return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 204 });
}

export function POST(request: Request) {
  return signup(request, blob);
}
