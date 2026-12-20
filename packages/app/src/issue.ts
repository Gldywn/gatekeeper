import type { FeedbackDraft } from "../../shared/src/feedback";

type Fields = Omit<FeedbackDraft, "id" | "agent">;

export function issue(fields: Fields, versions: string) {
  const { kind, title, description, includeVersions } = fields;
  const body =
    kind === "Bug report" && includeVersions ? `${description}\n\n${versions}` : description;
  // URLSearchParams and the native URL builder both produce ASCII form encoding.
  const query = new URLSearchParams({ title, body });
  const overflow = `https://github.com/Gldywn/gatekeeper/issues/new?${query}`.length > 1800;
  return { title, body, overflow, text: `${title}\n\n${body}` };
}
