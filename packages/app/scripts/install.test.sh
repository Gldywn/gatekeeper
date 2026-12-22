#!/bin/bash
set -euo pipefail

tool=${0##*/}
if [[ $tool != install.test.sh ]]; then echo "$tool $*" >> calls; fi
case $tool in
  security)
    test "$*" = "find-identity -v -p codesigning"
    echo '  1) 1111111111111111111111111111111111111111 "Apple Development: Example (ABCDEFGHIJ)"'
    if [[ $scenario != none ]]; then
      echo '  2) 2222222222222222222222222222222222222222 "Developer ID Application: Example (ABCDEFGHIJ)"'
    fi
    if [[ $scenario == multiple ]]; then
      echo '  3) 3333333333333333333333333333333333333333 "Developer ID Application: Example (ZZZZZZZZZZ)"'
    fi
    exit 0 ;;
  git)
    case $1 in
      rev-parse) echo "$head" ;;
      status) ;;
      merge-base) test "$*" = "merge-base --is-ancestor $base $head" ;;
      *) exit 1 ;;
    esac
    exit ;;
  pnpm)
    test "$GATEKEEPER_SIGNING_IDENTITY" = 2222222222222222222222222222222222222222
    test "$GATEKEEPER_LOCAL_COMMIT" = "${head:0:7}"
    test "$GATEKEEPER_REVISION" = "$head"
    test "$CARGO_NET_OFFLINE" = true
    exit ;;
  ditto)
    mkdir -p "$2/Contents"
    echo "$head" >"$2/Contents/Info.plist"
    if [[ $scenario == partial ]]; then exit 1; fi
    exit 0 ;;
  codesign)
    if [[ $* == *-R=* ]]; then
      [[ $* == *'certificate leaf[subject.OU] = "ABCDEFGHIJ" and identifier "dev.trygatekeeper.desktop"'* ]] || exit 1
      test ! -f "${!#}/foreign"
    fi
    exit ;;
  plutil)
    case $2 in
      CFBundleIdentifier)
        if [[ $scenario == wrong-id ]]; then echo dev.example.other; else echo dev.trygatekeeper.desktop; fi ;;
      CFBundleShortVersionString) echo 0.1.0 ;;
      GatekeeperRevision)
        if [[ $scenario == original && $4 == "$PWD/Applications/Gatekeeper.app/"* ]]; then exit 1; fi
        cat "$4" ;;
      *) exit 1 ;;
    esac
    exit ;;
  swift)
    test "$3" = "$PWD/Applications/Gatekeeper.app"
    if [[ $scenario == busy ]]; then echo "Gatekeeper did not quit."; exit 2; fi
    # Exercise the actual filesystem operation on fixtures. No app uses this identifier or path.
    if [[ $scenario == swap ]]; then mv "$5" "$5.missing"; fi
    if [[ $scenario == changed ]]; then set -- "$1" "$2" "$3" 1 "$5"; fi
    exec "$PWD/swap" "dev.trygatekeeper.fixture.$$" "$3" "$4" "$5" ;;
  open)
    test "$1" = "$PWD/Applications/Gatekeeper.app"
    test "$(cat "$1/Contents/Info.plist")" = "$head"
    test "$scenario" != open-fails
    exit ;;
esac

scripts=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-install.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
swiftc -module-cache-path "$work/modules" "$scripts/install.swift" -o swap
mkdir -p bin Applications packages/app/scripts packages/app/src-tauri node_modules/.pnpm
cp "$scripts/release.sh" "$scripts/developer-id.sh" packages/app/scripts/
sed 's|^applications=/Applications$|applications=$PWD/Applications|' "$scripts/install.sh" >packages/app/scripts/install.sh
grep -Fxq 'applications=$PWD/Applications' packages/app/scripts/install.sh
touch packages/app/src-tauri/service-node-version pnpm-lock.yaml node_modules/.pnpm/lock.yaml
for tool in git security codesign pnpm ditto plutil swift open; do
  ln -s "$scripts/install.test.sh" "bin/$tool"
done
for tool in dirname cmp mkdir mktemp cat sed stat rm mv; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
for tool in sw_vers xcodebuild rustc cargo node; do
  ln -s /usr/bin/true "bin/$tool"
done

base=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
next=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
app=Applications/Gatekeeper.app
plist=$app/Contents/Info.plist
run() {
  : > calls
  env -i PATH="$work/bin" scenario="$1" head="$2" base="$base" \
    /bin/bash packages/app/scripts/release.sh --install >terminal 2>&1
}
refuse() {
  if run "$@"; then echo "Unexpected success for $1"; exit 1; fi
}
refuse none "$base"
grep -Fx 'A valid Developer ID Application identity is required.' terminal
refuse multiple "$base"
grep 'multiple Developer ID' terminal
run first "$base"
grep -Fx 'Installed Gatekeeper 0.1.0 (aaaaaaa).' terminal
grep '^open ' calls
run same "$base"
grep 'already at' terminal
if grep -E '^(pnpm|ditto|swift|open) ' calls; then exit 1; fi
touch "$app/foreign"
refuse foreign "$next"
grep 'selected team' terminal
if grep '^swift ' calls; then exit 1; fi
rm "$app/foreign"
refuse wrong-id "$next"
grep 'selected team' terminal
if grep '^pnpm ' calls; then exit 1; fi
for case_name in partial busy swap changed; do
  refuse "$case_name" "$next"
  if [[ $case_name == partial ]]; then grep -q '^ditto ' calls; else grep -q '^swift ' calls; fi
  test "$(cat "$plist")" = "$base"
  if grep '^open ' calls; then exit 1; fi
  test "$(ls -A Applications)" = Gatekeeper.app
done
run replace "$next"
test "$(cat "$plist")" = "$next"
refuse older "$base"
grep 'newer' terminal
if grep -E '^(pnpm|swift|open) ' calls; then exit 1; fi
run original "$next"
grep '^open ' calls
echo "$base" >"$plist"
refuse open-fails "$next"
grep 'installed but could not open' terminal
test "$(cat "$plist")" = "$next"
echo "Local install checks passed."
