import { BROKER_HOST, brokerOff, brokerPort } from "./config.js";
import type { RequestStore } from "./store.js";

// A type alias, not an interface: the SDK's tool-result parameter carries an index
// signature that only an alias satisfies structurally.
type ToolFailure = {
  content: { type: "text"; text: string }[];
  isError: true;
};

export function pairingUrl(): string {
  return `http://${BROKER_HOST}:${brokerPort()}/pair`;
}

function failure(error: Record<string, string>): ToolFailure {
  return {
    content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }],
    isError: true,
  };
}

// Every tool is gated on this: an agent that cannot reach a human's approval queue has
// nothing useful to do, and failing on the first call is what sends the human to the page.
export function checkPairing(store: RequestStore): ToolFailure | null {
  if (brokerOff()) {
    return failure({
      code: "ISOLATED",
      message:
        "GATEKEEPER ISOLATED. No plugin can approve queries from this session. Tell the human, and do not call Gatekeeper tools again.",
    });
  }
  if (store.pairedAt() !== null) {
    return null;
  }
  return failure({
    code: "NOT_PAIRED",
    message:
      "PAIRING REQUIRED. Give the human only the pairing_url link in your reply. Never open or fetch the page yourself. Do not investigate it, and do not call this tool again until the human confirms they have entered the code.",
    pairing_url: pairingUrl(),
  });
}
