export async function subscribe(formId: string, data: FormData) {
  if (!formId || formId.startsWith("<")) return "error";
  if (data.get("website")) return "success";
  const email = data.get("email");
  if (typeof email !== "string" || !email.trim()) return "invalid";

  try {
    const response = await fetch(`https://app.loops.so/api/newsletter-form/${formId}`, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: email.trim() }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 429) return "limited";
    const result = await response.json();
    if (response.ok && result?.success === true) return "success";
    if (response.status === 400 && /email/i.test(result?.message)) return "invalid";
  } catch {
    // Network failures and unreadable responses both leave the address available for retry.
  }
  return "error";
}
