// Minimal reader for a verified .tar.zst or .tar.gz input. macOS tar has no zstd, Node does.
import { readFileSync } from "node:fs";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

const text = (b, from, to) => b.toString("latin1", from, to).replace(/\0.*$/s, "");
const octal = (b, from, to) => Number.parseInt(text(b, from, to).trim() || "0", 8);

// Yields { name, type, data } for every entry. type is "file", "dir", "link" or "other".
// A pax or GNU long name applies to the next entry; global pax headers are skipped.
export function* entries(path) {
  const packed = readFileSync(path);
  const tar =
    packed[0] === 0x1f && packed[1] === 0x8b ? gunzipSync(packed) : zstdDecompressSync(packed);
  let long = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    if (head.every((byte) => byte === 0)) break;
    const size = octal(head, 124, 136);
    const flag = String.fromCharCode(head[156]);
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (flag === "x") {
      long = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1] ?? null;
      continue;
    }
    if (flag === "L") {
      long = text(data, 0, data.length);
      continue;
    }
    if (flag === "g") continue;
    const prefix = text(head, 345, 500);
    const name = long ?? (prefix ? `${prefix}/${text(head, 0, 100)}` : text(head, 0, 100));
    long = null;
    const type =
      flag === "0" || flag === "\0"
        ? "file"
        : flag === "5"
          ? "dir"
          : "12".includes(flag)
            ? "link"
            : "other";
    yield { name, type, data };
  }
}

// Usage: node kev/tar.mjs <archive> [entry]: lists the entries, or prints one entry.
if (import.meta.url === `file://${process.argv[1]}`)
  for (const e of entries(process.argv[2]))
    if (!process.argv[3]) console.log(`${e.type} ${e.data.length} ${e.name}`);
    else if (e.name === process.argv[3]) process.stdout.write(e.data);
