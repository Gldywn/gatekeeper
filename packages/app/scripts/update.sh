#!/bin/bash
set -euo pipefail

run=$1
version=$2
archive=Gatekeeper.app.tar.gz
key=${GATEKEEPER_UPDATER_KEY:?Choose the updater signing key}
unset GATEKEEPER_UPDATER_KEY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD TAURI_SIGNING_PRIVATE_KEY_PATH

# Ustar cannot carry extended attributes. Suppress macOS metadata and owner fields too.
COPYFILE_DISABLE=1 tar --format ustar --no-mac-metadata --no-xattrs --no-acls --no-fflags \
  --uid 0 --gid 0 --uname '' --gname '' -czf "$run/$archive" -C "$run" Gatekeeper.app

# Let the signer prompt directly. No password in the shell, argv or environment.
for attempt in 1 2 3; do
  if TAURI_SIGNING_PRIVATE_KEY_PATH="$key" node packages/app/node_modules/@tauri-apps/cli/tauri.js \
    signer sign --app-version "$version" "$run/$archive" >/dev/null; then
    break
  fi
  if [[ $attempt == 3 ]]; then
    echo "Update signing failed after three attempts." >&2
    exit 1
  fi
done
jq -n --arg version "$version" --rawfile signature "$run/$archive.sig" \
  --arg url "https://github.com/Gldywn/gatekeeper/releases/download/v$version/$archive" \
  '{version: $version, platforms: {"darwin-aarch64": {url: $url, signature: $signature}}}' >"$run/latest.json"
