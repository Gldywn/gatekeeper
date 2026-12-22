#!/bin/bash
set -euo pipefail

# Make splits MAKEFILES on whitespace and silently ignores missing files.
if [[ $PWD$HOME == *[[:space:]]* ]]; then
  echo "Build the app with checkout and home paths free of whitespace." >&2
  exit 1
fi
# Panic locations in dependencies can otherwise record the builder's home directory.
remaps="--remap-path-prefix=$HOME=~ --remap-path-prefix=$(cd ../.. && pwd)=. -Cstrip=symbols"
if [[ -n ${CARGO_ENCODED_RUSTFLAGS+x} ]]; then
  sep=$'\x1f'
  export CARGO_ENCODED_RUSTFLAGS="${CARGO_ENCODED_RUSTFLAGS:+$CARGO_ENCODED_RUSTFLAGS$sep}${remaps// /$sep}"
else
  export RUSTFLAGS="${RUSTFLAGS:-} $remaps"
fi
export MAKEFILES="$PWD/scripts/openssl.mk"
tauri build --no-sign "$@" --bundles app -- --locked
profile=release
for arg in "$@"; do
  if [[ $arg == --debug ]]; then profile=debug; fi
done
app="src-tauri/target/$profile/bundle/macos/Gatekeeper.app"
if [[ -n ${GATEKEEPER_LOCAL_COMMIT:-} ]]; then
  main=$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")
  LC_ALL=C grep -aFq "$GATEKEEPER_LOCAL_COMMIT" "$app/Contents/MacOS/$main" ||
    { echo "The built executable does not match the checkout." >&2; exit 1; }
fi
if [[ -n ${GATEKEEPER_REVISION:-} ]]; then
  plutil -insert GatekeeperRevision -string "$GATEKEEPER_REVISION" "$app/Contents/Info.plist"
fi
# Tauri would sign every executable with the same entitlements.
bash scripts/sign.sh "$app"
