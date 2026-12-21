// Fetches the pinned helper inputs, or with --models the files kev:check --model and kev:proof
// read, and keeps a file only if its length and SHA-256 match. It contacts only the hosts below,
// without credentials, and no redirect leaves them.
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { crates } from "./crates.mjs";
import { INPUTS, inputs, KEV, MODELS, matches } from "./inputs.mjs";

const mode = process.argv.slice(2).join(" ");
if (mode !== "" && mode !== "--models") throw Error("usage: kev:prepare [--models]");

const HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "api.github.com",
  "files.pythonhosted.org",
  "static.crates.io",
]);
// The app's own rule for model files: the Hub and its download hosts.
const hub = (host) => host === "huggingface.co" || host.endsWith(".hf.co");

// A crate archive's size is not in the SBOM: its digest pins it, this only bounds the transfer.
const CRATE_LIMIT = 64 * 1024 * 1024;

function allowed(url) {
  const u = new URL(url);
  const known = mode === "--models" ? hub(u.hostname) : HOSTS.has(u.hostname);
  if (u.protocol !== "https:" || u.username || u.password || !known || u.port)
    throw Error(`refused destination: ${u.protocol}//${u.host}`);
  return u;
}

async function open(url) {
  let target = allowed(url);
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(target, {
      redirect: "manual",
      // The largest model file is 5.3 GB.
      signal: AbortSignal.timeout((mode ? 240 : 15) * 60 * 1000),
      headers: {
        "user-agent": "gatekeeper-kev-prepare",
        // Only the Contents API needs this, to answer with the file itself rather than JSON.
        ...(target.hostname === "api.github.com" && { accept: "application/vnd.github.raw" }),
      },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      // Signed redirect URLs carry credentials in the query: only the host is ever printed.
      target = allowed(new URL(response.headers.get("location") ?? "", target));
      continue;
    }
    if (response.status !== 200) throw Error(`HTTP ${response.status} from ${target.host}`);
    return response;
  }
  throw Error(`too many redirects for ${new URL(url).host}`);
}

async function fetchInput(input, path) {
  const part = `${path}.part`;
  const response = await open(input.url);
  const fd = openSync(part, "w", 0o600);
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > (input.size ?? CRATE_LIMIT)) throw Error(`${input.file} is longer than pinned`);
      hash.update(chunk);
      writeSync(fd, chunk);
    }
    if (input.size != null && size !== input.size)
      throw Error(`${input.file} is ${size} bytes, pinned ${input.size}`);
    if (hash.digest("hex") !== input.sha256) throw Error(`${input.file} does not match its digest`);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
  renameSync(part, path);
}

async function ensure(input, folder = INPUTS) {
  const path = join(folder, input.file);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (await matches(path, input)) return 0;
  rmSync(path, { force: true });
  await fetchInput(input, path);
  console.log(`verified ${input.file}`);
  return 1;
}

process.umask(0o077);
if (mode === "--models") {
  const { files } = JSON.parse(readFileSync(join(KEV, "models.json"), "utf8"));
  let fetched = 0;
  for (const f of files) {
    console.log(`${f.path}, ${(f.size / 1e6).toFixed(1)} MB`);
    fetched += await ensure({ ...f, file: f.path }, MODELS);
  }
  console.log(`${files.length} model files verified, ${fetched} fetched, in ${MODELS}`);
  process.exit();
}
const list = inputs();
let fetched = 0;
for (const input of list) fetched += await ensure(input);
// The verified wheels' SBOMs name the crate archives and pin their digests.
const wheels = list.filter((i) => i.file.startsWith("wheels/")).map((i) => join(INPUTS, i.file));
const archives = crates(wheels);
for (const input of archives) fetched += await ensure(input);
console.log(
  `${list.length} inputs and ${archives.length} crate archives verified, ${fetched} fetched, in ${INPUTS}`,
);
