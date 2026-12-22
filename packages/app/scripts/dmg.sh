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

mkdir -p "$work/stage"
ditto "$app" "$work/stage/Gatekeeper.app"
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
# Finder can return -10000 for the picture alias on a read-only volume. Check the
# saved icon view and the signed artwork instead. Keeping it in the app leaves no
# extra icon when Finder shows hidden files.
cmp "$scripts/background.png" "$mount/Gatekeeper.app/Contents/Resources/background.png"
for field in backgroundImageAlias background.png; do
  LC_ALL=C grep -aFq "$field" "$mount/.DS_Store" || {
    echo "Missing Finder background in the disk image layout." >&2
    exit 1
  }
done
layout verify
echo "Verified Finder layout on the read-only disk image."
test "$(readlink "$mount/Applications")" = /Applications
diff -qr "$app" "$mount/Gatekeeper.app"
bash "$scripts/sign.sh" "$mount/Gatekeeper.app" --verify
if [[ -n ${GATEKEEPER_SIGNING_IDENTITY:-} && $stapling != --unstapled ]]; then
  xcrun stapler validate "$mount/Gatekeeper.app"
fi
detach
