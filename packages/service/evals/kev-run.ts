import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import type { Duplex } from "node:stream";
import { kev, kevId } from "../src/kev.js";
import { prove } from "./kev.js";

// What macOS itself opens in the process. Metal keeps compiled shaders in a cache named after
// the helper, about 11 MB, which stays on the Mac after a run.
const system = [
  /^\/System\//,
  /^\/usr\/(lib|share\/icu)\//,
  /^\/dev\//,
  /^\/Library\/Preferences\/Logging\//,
  /^\/private\/var\/db\/analyticsd\/events\.allowlist$/,
  /^\/private\/var\/folders\/[^/]+\/[^/]+\/0\/com\.apple\.LaunchServices\.dv\//,
  /^\/private\/var\/folders\/[^/]+\/[^/]+\/C\/dev\.trygatekeeper\.\w+\.kev\/com\.apple\.metal\//,
];

async function run(executable: string, models: string) {
  const started = performance.now();
  const child = spawn(executable, [], {
    cwd: "/",
    env: {},
    stdio: ["ignore", "ignore", "inherit", "pipe"],
  });
  const exited = once(child, "exit");
  const channel = child.stdio[3] as Duplex;
  channel.write(`${JSON.stringify({ model: models })}\n`);
  const [line] = await Promise.race([
    once(channel, "data"),
    exited.then(() => Promise.reject(Error("the helper stopped before it was ready"))),
  ]);
  const ready = JSON.parse(String(line));
  console.log(`ready in ${Math.round(performance.now() - started)} ms`, ready);
  const result = await prove(kev(channel, channel));
  console.log(JSON.stringify({ model: kevId, ...result }, null, 2));

  // Everything the process has open or mapped, after it loaded and scored.
  const open = execFileSync("/usr/sbin/lsof", ["-n", "-P", "-p", String(child.pid), "-Ftn"], {
    encoding: "utf8",
  });
  const own = [
    realpathSync(executable).replace(/\/Contents\/MacOS\/.*$/, ""),
    realpathSync(models),
  ];
  const paths = [...open.matchAll(/^n(\/.+)$/gm)].map((m) => m[1]);
  const foreign = paths.filter(
    (path) => !own.some((dir) => path.startsWith(`${dir}/`)) && !system.some((s) => s.test(path)),
  );
  const network = /^tIPv[46]$/m.test(open);
  console.log({ openFiles: paths.length, foreign, network });
  console.log(
    execFileSync("/usr/bin/vmmap", ["-summary", String(child.pid)], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.startsWith("Physical footprint"))
      .join("\n"),
  );
  channel.end();
  const [code] = await exited;
  console.log(`exit ${code} after the socket closed`);
  return result.ok && ready.protocol === 1 && !foreign.length && !network && code === 0;
}

const [executable, models] = process.argv.slice(2);
process.exitCode = (await run(executable, models)) ? 0 : 1;
