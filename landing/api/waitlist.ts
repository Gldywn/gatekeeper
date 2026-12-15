import * as blob from "@vercel/blob";

function validEmail(email: string) {
  const at = email.lastIndexOf("@");
  if (email.length > 254 || at < 1 || at > 64) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).split(".");
  // The address must also fit in a single, unescaped Blob path segment.
  return (
    local.split(".").every((part) => /^[a-z0-9!$&'*+=^_`{|}~-]+$/.test(part)) &&
    domain.length > 1 &&
    domain.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export async function signup(request: Request, store: Pick<typeof blob, "put" | "head">) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return new Response(null, { status: 415 });
  }
  const data = await request.json().catch(() => null);
  if (data?.website) return new Response(null, { status: 204 });
  const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return new Response(null, { status: 400 });

  const path = `waitlist/${email}`;
  try {
    await store.put(path, new Date().toISOString(), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "text/plain",
    });
  } catch (error) {
    if (error instanceof blob.BlobServiceRateLimited) return new Response(null, { status: 429 });
    // The SDK has no distinct duplicate error. Check only after a failed write.
    try {
      const existing = await store.head(path);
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
