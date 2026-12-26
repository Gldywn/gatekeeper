import type { ApprovalAttribution } from "@gatekeeper/shared";

export const autoIcon =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 3-9 11h7l-1 7 10-12h-7z"/></svg>';

export const AUTO_APPROVED = "Approved automatically";

export function approvalLabel(approval?: ApprovalAttribution): string {
  return approval?.source === "automatic"
    ? AUTO_APPROVED
    : approval?.source === "human"
      ? approval.withoutAutoStop === true
        ? "Approved by you without auto-stop"
        : "Approved by you"
      : "Approval source not recorded";
}
