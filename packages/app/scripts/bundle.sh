#!/bin/bash
set -euo pipefail

# Panic locations in dependencies can otherwise record the builder's home directory.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=~ --remap-path-prefix=$(cd ../.. && pwd)=. -Cstrip=symbols"
export MAKEFILES="$PWD/scripts/openssl.mk"
tauri build --no-sign "$@" --bundles app -- --locked
profile=release
for arg in "$@"; do
  if [[ $arg == --debug ]]; then profile=debug; fi
done
app="src-tauri/target/$profile/bundle/macos/Gatekeeper.app"
# Tauri would re-sign every executable with the same entitlements.
codesign --force -s - "$app/Contents/MacOS/gatekeeper-relay"
codesign --force -s - "$app"
