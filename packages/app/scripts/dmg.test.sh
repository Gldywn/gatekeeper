#!/bin/bash
set -euo pipefail

case ${0##*/} in
  ditto) cp -R "$1" "$2"; exit ;;
  hdiutil)
    if [[ $1 == attach && $3 != -readonly ]]; then
      cp -R "${6%/*}/stage" "$6"
    fi
    exit 0 ;;
  osascript)
    if [[ $3 == configure ]]; then
      printf '\0backgroundImageAlias\0%s\0' "$picture" >"$2/.DS_Store"
    else
      test "$positions" = correct
    fi
    exit ;;
esac

scripts=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-layout.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p bin Gatekeeper.app/Contents/Resources
cp "$scripts/dmg.sh" "$scripts/background.png" .
cp background.png Gatekeeper.app/Contents/Resources/
touch sign.sh
for tool in hdiutil ditto osascript; do
  ln -s "$scripts/dmg.test.sh" "bin/$tool"
done
for tool in dirname mktemp mkdir rm cp ln cmp grep readlink diff bash sleep; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
run() {
  env -i PATH="$work/bin" TMPDIR="$work" picture="$1" positions="$2" /bin/bash dmg.sh Gatekeeper.app test.dmg
}
run background.png correct
if run other.png correct; then exit 1; fi
if run background.png wrong; then exit 1; fi
echo changed >> Gatekeeper.app/Contents/Resources/background.png
if run background.png correct; then exit 1; fi
echo "Disk image checks passed."
