#!/bin/bash
set -euo pipefail

app=${1:?Missing app bundle}
dmg=${2:?Missing output path}
stapling=${3:-}
scripts=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-image.XXXXXX")
mount="$work/Gatekeeper"
mounted=no
detach() {
  # Finder can keep the volume busy briefly after closing its window.
  local pause
  for pause in 0 1 2 4; do
    sleep "$pause"
    if hdiutil detach "$mount"; then
      mounted=no
      return 0
    fi
  done
  return 1
}
cleanup() {
  if [[ $mounted == yes ]]; then detach || return 1; fi
  rm -rf "$work"
}
trap cleanup EXIT
layout() {
  if ! osascript "$scripts/layout.applescript" "$mount" "$1"; then
    echo "Finder could not $1 the disk image layout. Check Finder automation access." >&2
    exit 1
  fi
}

mkdir -p "$work/stage/.background"
ditto "$app" "$work/stage/Gatekeeper.app"
cp "$scripts/background.png" "$work/stage/.background/"
ln -s /Applications "$work/stage/Applications"
hdiutil create -quiet -fs HFS+ -format UDRW -volname Gatekeeper -srcfolder "$work/stage" "$work/edit.dmg"

# Resolve the volume by mount point even if another Gatekeeper image is open.
hdiutil attach -quiet -noautoopen -nobrowse -mountpoint "$mount" "$work/edit.dmg"
mounted=yes
layout configure
detach
hdiutil convert -quiet "$work/edit.dmg" -format UDZO -o "$dmg"

# Finder writes the layout asynchronously. Read it back from the compressed image.
hdiutil attach -quiet -readonly -noautoopen -nobrowse -mountpoint "$mount" "$dmg"
mounted=yes
test -s "$mount/.DS_Store"
layout verify
echo "Verified Finder layout on the read-only disk image."
test "$(readlink "$mount/Applications")" = /Applications
cmp "$scripts/background.png" "$mount/.background/background.png"
diff -qr "$app" "$mount/Gatekeeper.app"
bash "$scripts/sign.sh" "$mount/Gatekeeper.app" --verify
if [[ -n ${GATEKEEPER_SIGNING_IDENTITY:-} && $stapling != --unstapled ]]; then
  xcrun stapler validate "$mount/Gatekeeper.app"
fi
detach
