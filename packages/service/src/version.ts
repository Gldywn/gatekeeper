import type { BuildIdentity } from "@gatekeeper/shared";

// The app bundle replaces this module with the app's Cargo version (src-tauri/bundle.mjs).
export const SERVER_IDENTITY: BuildIdentity = { version: "0.0.0" };
