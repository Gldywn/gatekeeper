import wasm from "libpg-query/wasm/libpg-query.wasm?inline";

// The window's content policy refuses every fetch, so the grammar travels inside the bundle. Needs
// Vite: the evaluations load the file from disk.
export function decodeGrammar(base64: string) {
  // A callback per byte delays the first frame in WebKit.
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

export const wasmBytes = decodeGrammar(wasm.slice(wasm.indexOf(",") + 1));
