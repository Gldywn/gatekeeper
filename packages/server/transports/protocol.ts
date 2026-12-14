import { isInitializeRequest, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

export const MAX_INPUT = 1024 * 1024;

export function supported(msg: unknown) {
  return (
    isJSONRPCRequest(msg) &&
    isInitializeRequest(msg) &&
    ["2025-11-25", "2025-06-18"].includes(msg.params.protocolVersion)
  );
}
