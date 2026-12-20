import { AsyncLocalStorage } from "node:async_hooks";
import {
  isInitializeRequest,
  isJSONRPCRequest,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";

export const MAX_INPUT = 1024 * 1024;

export function supported(msg: unknown) {
  if (!isJSONRPCRequest(msg) || !isInitializeRequest(msg)) return false;
  // The SDK answers an unknown revision with its latest. Check the revision
  // it will select, including after an SDK upgrade.
  const requested = msg.params.protocolVersion;
  const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
  return ["2025-11-25", "2025-06-18"].includes(negotiated);
}

// A response stream can close independently of its MCP session.
export const responseSignal = new AsyncLocalStorage<AbortSignal>();
