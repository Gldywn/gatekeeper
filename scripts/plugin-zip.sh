#!/usr/bin/env bash
# The release zip's file set. Beekeeper's plugin manager finds it by the manifest's version.
set -euo pipefail

[ $# -eq 1 ] || { echo "Usage: $0 <output directory>" >&2; exit 2; }
root="$(cd "$(dirname "$0")/.." && pwd)"
plugin="$root/legacy/beekeeper-plugin"

(
  cd "$plugin"
  shasum -a 256 -c --quiet SHA256SUMS
  # A checksum list alone would let an extra file or link ship inside dist.
  diff <(cut -d' ' -f3 SHA256SUMS) \
    <(find . ! -type d ! -path ./SHA256SUMS ! -path ./README.md | sed 's|^\./||' | LC_ALL=C sort)
)
version="$(jq -er 'select(.id == "gatekeeper" and .version == "1.3.2") | .version' "$plugin/manifest.json")"
out="$(cd "$1" && pwd)/gatekeeper-$version.zip"

stage="$(mktemp -d "${TMPDIR:-/tmp}/plugin-zip.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
cp -R "$plugin/dist" "$plugin/manifest.json" "$plugin/README.md" "$stage/"
cp "$root/LICENSE" "$stage/"

rm -f "$out"
(cd "$stage" && zip -qrX "$out" dist/ manifest.json LICENSE README.md)
unzip -tq "$out"
unzip -p "$out" manifest.json | cmp - "$plugin/manifest.json"
