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
      rev-parse)
        if [[ $scenario == moved && -f built ]]; then echo "$base"; else echo "$head"; fi ;;
      status) if [[ $scenario == dirty ]]; then echo ' M README.md'; fi ;;
      merge-base) test "$*" = "merge-base --is-ancestor $base $head" ;;
      *) exit 1 ;;
    esac
    exit ;;
  pnpm)
    test "$GATEKEEPER_SIGNING_IDENTITY" = 2222222222222222222222222222222222222222
    test "$GATEKEEPER_LOCAL_COMMIT" = "$head"
    test "$GATEKEEPER_REVISION" = "$head"
    test "$CARGO_NET_OFFLINE" = true
    test "$CARGO_HOME" != "$HOME/.cargo"
    if [[ $* == *'run bundle' ]]; then
      test ! -e packages/app/src-tauri/target/release
      touch built
    fi
    exit ;;
  node)
    if [[ $1 == *install-cargo.mjs ]]; then exec real-node "$scripts/install-cargo.mjs"; fi
    exit 0 ;;
  cargo)
    if [[ $1 == metadata ]]; then
      test -f "$CARGO_HOME/registry/cache/$registry/abc-1.0.0.crate"
      test ! -e "$CARGO_HOME/registry/src"
    fi
    exit ;;
  rm)
    if [[ $scenario == cleanup && $* == *'.gatekeeper.abcdef' ]]; then exit 1; fi
    exec /bin/rm "$@" ;;
  ditto)
    mkdir -p "$2/Contents/MacOS"
    echo "$head" >"$2/Contents/Info.plist"
    echo "$head" >"$2/Contents/MacOS/main"
    if [[ $scenario == bad-mark ]]; then echo "$base" >"$2/Contents/Info.plist"; fi
    if [[ $scenario == stale ]]; then echo "$base" >"$2/Contents/MacOS/main"; fi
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
      CFBundleExecutable) echo main ;;
      GatekeeperRevision)
        if [[ $scenario == original && $4 == "$PWD/Applications/Gatekeeper.app/"* ]]; then exit 1; fi
        cat "$4" ;;
      *) exit 1 ;;
    esac
    exit ;;
  swift)
    test "$3" = "$PWD/Applications/Gatekeeper.app"
    if [[ $scenario == swap && $# == 5 ]]; then mv "$5" "$5.missing"; fi
    if [[ $scenario == changed ]]; then set -- "$1" "$2" "$3" 1 "$5"; fi
    if [[ $scenario == interrupt ]]; then kill -TERM "$$"; fi
    exec "$PWD/swap" dev.trygatekeeper.fixture "${@:3}" ;;
esac

scripts=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-install.XXXXXX")
root=$(cd "$root" && pwd -P)
work=$root/checkout
mkdir "$work" "$root/.cargo"
trap 'if [[ $? != 0 ]]; then cat terminal calls; fi; rm -rf "$root"' EXIT
cd "$work"
swiftc -typecheck -module-cache-path "$work/modules" "$scripts/install.swift"
sed -e 's/^import AppKit$/import Foundation/' -e 's/addingTimeInterval(30)/addingTimeInterval(0.1)/' \
  -e 's/^func relayParent()/func unusedRelayParent()/' "$scripts/install.swift" >main.swift
swiftc -module-cache-path "$work/modules" main.swift "$scripts/install.test.swift" -o swap
mkdir -p bin Applications packages/app/scripts packages/app/src-tauri node_modules/.pnpm
cp "$scripts/release.sh" "$scripts/developer-id.sh" packages/app/scripts/
sed 's|^applications=/Applications$|applications=$PWD/Applications|' "$scripts/install.sh" >packages/app/scripts/install.sh
grep -Fxq 'applications=$PWD/Applications' packages/app/scripts/install.sh
touch packages/app/src-tauri/service-node-version pnpm-lock.yaml node_modules/.pnpm/lock.yaml
for tool in git security codesign pnpm ditto plutil swift rm cargo node; do
  ln -s "$scripts/install.test.sh" "bin/$tool"
done
for tool in dirname cmp mkdir mktemp cat sed stat mv grep touch lockf; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
for tool in sw_vers xcodebuild rustc; do
  ln -s /usr/bin/true "bin/$tool"
done
ln -s "$(command -v node)" bin/real-node
registry=index.crates.io-1949cf8c6b5b557f
archive=.cargo/registry/cache/$registry/abc-1.0.0.crate
mkdir -p ".cargo/registry/cache/$registry" ".cargo/registry/index/$registry/.cache/3/a" .cargo/registry/src
touch ".cargo/registry/index/$registry/.cache/3/a/abc"
printf abc >"$archive"
cat >packages/app/src-tauri/Cargo.lock <<'EOF'
[[package]]
name = "abc"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
EOF

base=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
next=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
app=Applications/Gatekeeper.app
plist=$app/Contents/Info.plist
run() {
  : > calls
  rm -f built
  env -i HOME="$work" PATH="$work/bin" scenario="$1" head="$2" base="$base" scripts="$scripts" registry="$registry" \
    /bin/bash packages/app/scripts/release.sh --install >terminal 2>&1
}
refuse() {
  if run "$@"; then echo "Unexpected success for $1"; exit 1; else result=$?; fi
}
refuse none "$base"
grep -Fx 'A valid Developer ID Application identity is required.' terminal
refuse multiple "$base"
grep 'multiple Developer ID' terminal
refuse dirty "$base"
grep 'clean checkout' terminal
echo mismatch >pnpm-lock.yaml
refuse lockfile "$base"
grep 'installed dependencies' terminal
: >pnpm-lock.yaml
for config in "$root/.cargo/config" "$root/.cargo/config.toml"; do
  touch "$config"
  refuse settings "$base"
  grep -Fx "Cannot build with Cargo settings at $config. Move the file aside or use a clone outside the folder containing .cargo." terminal
  if grep '^cargo ' calls; then exit 1; fi
  rm "$config"
done
printf wrong >"$archive"
refuse corrupt "$base"
grep 'does not match Cargo.lock' terminal
rm "$archive"
refuse missing "$base"
grep 'required Cargo archive' terminal
printf abc >outside
ln -s "$work/outside" "$archive"
refuse link "$base"
grep 'Could not prepare' terminal
rm "$archive"
printf abc >"$archive"
mkdir -p packages/app/src-tauri/target/release/bundle
run first "$base"
grep -Fx 'Installed Gatekeeper 0.1.0 (aaaaaaa).' terminal
grep 'open requested' terminal
run same "$base"
grep 'already at' terminal
if grep -E '^(pnpm|ditto) ' calls || grep 'requested' terminal; then exit 1; fi
refuse same-unavailable "$base"
unavailable='Gatekeeper or its service is unavailable. Answer any Keychain prompt, then run this command again.'
grep -Fx "$unavailable" terminal
(
  exec 8>"$work/Library/Caches/dev.trygatekeeper.desktop.install.lock"
  lockf -st 0 8
  refuse locked "$next"
  grep 'in progress' terminal
  test ! -s calls
)
mkdir Applications/.gatekeeper.abcdef
ln -s "$work" Applications/.gatekeeper.linked
run cleanup "$base"
grep 'Could not remove .*abcdef' terminal
run same "$base"
test ! -e Applications/.gatekeeper.abcdef
test -L Applications/.gatekeeper.linked
rm Applications/.gatekeeper.linked
touch "$app/foreign"
refuse foreign "$next"
grep 'selected team' terminal
if grep '^swift ' calls; then exit 1; fi
rm "$app/foreign"
refuse wrong-id "$next"
grep 'selected team' terminal
refuse original "$next"
unknown='The installed build has no known revision. Quit Gatekeeper, move it out of Applications and run this command again.'
grep -Fx "$unknown" terminal
echo malformed >"$plist"
refuse malformed "$next"
grep -Fx "$unknown" terminal
echo "$base" >"$plist"
for case_name in partial bad-mark stale moved busy swap changed updated other unexpected killed; do
  refuse "$case_name" "$next"
  case $case_name in
    partial) grep -q '^ditto ' calls ;;
    bad-mark|stale) grep 'signed app does not match' terminal ;;
    moved) grep 'clean checkout' terminal ;;
    busy)
      test "$result" = 2
      grep -Fx 'Gatekeeper is still open, so nothing was installed. Quit when ready, then run this command again.' terminal ;;
    swap|updated|unexpected|killed)
      grep 'open requested' terminal
      grep 'reopened' terminal
      if grep 'Previous copy kept' terminal; then exit 1; fi ;;
    changed|other) grep -E 'installed app changed|Close the other copy' terminal
      if grep 'quit requested' terminal; then exit 1; fi ;;
  esac
  test "$(cat "$plist")" = "$base"
  if ! [[ $case_name =~ ^(swap|updated|unexpected|killed)$ ]] && grep 'open requested' terminal; then exit 1; fi
  test "$(ls -A Applications)" = Gatekeeper.app
done
run interrupt "$next"
grep 'quit requested' terminal
grep 'open requested' terminal
test "$(cat "$plist")" = "$next"
refuse older "$base"
grep 'newer' terminal
if grep -E '^(pnpm|swift) ' calls; then exit 1; fi
echo "$base" >"$plist"
run late-service "$next"
test "$(grep -c 'relay probe' terminal)" = 3
grep 'Installed Gatekeeper' terminal
for case_name in open-fails never-starts crash no-service other-service lost-service killed-after; do
  echo "$base" >"$plist"
  refuse "$case_name" "$next"
  grep 'Previous copy kept' terminal
  if [[ $case_name == killed-after ]]; then
    grep 'reopened' terminal
  else
    grep -Fx "$unavailable" terminal
  fi
  if grep 'Installed Gatekeeper' terminal; then exit 1; fi
  backup=$(sed -n 's/^.*Previous copy kept at \(.*\)\.$/\1/p' terminal)
  test "$(cat "$plist")" = "$next"
  test "$(cat "$backup/Contents/Info.plist")" = "$base"
  run retry "$next"
  grep -F "Saved copy at $backup." terminal
  grep 'open requested' terminal
  grep 'already at' terminal
  test -d "$backup"
done
echo "Local install checks passed."
