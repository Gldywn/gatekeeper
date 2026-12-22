import { join } from "node:path";
import { BUILD } from "./inputs.mjs";

// With --proof, the copy for the proof app: the same files, under an identifier only that app may
// start.
export const PROOF = process.argv.includes("--proof");
export const OUT = join(BUILD, PROOF ? "out-proof" : "out");
export const IDENTIFIER = `dev.trygatekeeper.${PROOF ? "proof" : "desktop"}.kev`;
