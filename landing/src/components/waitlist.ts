export function subscribe(data: FormData) {
  return post("/api/waitlist", {
    email: data.get("email"),
    website: data.get("website"),
    platform: data.get("platform") ?? undefined,
  });
}

export function sendAnswers(data: FormData) {
  return post("/api/survey", {
    os: data.get("os") ?? undefined,
    databases: data.getAll("databases"),
  });
}

async function post(path: string, fields: object) {
  try {
    const signal = AbortSignal.timeout(15000);
    // BotID waits for its challenge before native fetch can observe the signal.
    const timeout = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const request = fetch(path, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fields),
      signal,
    });
    const response = await Promise.race([request, timeout]);
    if (response.status === 204) return "success";
    if (response.status === 400) return "invalid";
    if (response.status === 429) return "limited";
  } catch {
    // Keep the form intact for retry.
  }
  return "error";
}
