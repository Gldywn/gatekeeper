export async function subscribe(data: FormData) {
  try {
    const response = await fetch("/api/waitlist", {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: data.get("email"), website: data.get("website") }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 204) return "success";
    if (response.status === 400) return "invalid";
    if (response.status === 429) return "limited";
  } catch {
    // A timeout or connection failure leaves the address available for retry.
  }
  return "error";
}
