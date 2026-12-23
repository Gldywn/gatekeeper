#!/bin/bash
# --local builds a disk image for this Mac. --install puts the signed app straight
# into Applications. Neither local mode submits anything for notarization.
set -Eeuo pipefail

updater_key=${GATEKEEPER_UPDATER_KEY:-}
unset GATEKEEPER_UPDATER_KEY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH TAURI_SIGNING_PRIVATE_KEY_PASSWORD
cd "$(dirname "$0")/../../.."
mode=$*
if [[ $mode == --install ]]; then
  exec </dev/null
  export CARGO_NET_OFFLINE=true
  source packages/app/scripts/install.sh
  lock_install
  choose_identity
fi
: "${GATEKEEPER_SIGNING_IDENTITY:?Choose a Developer ID Application identity}"
if [[ $GATEKEEPER_SIGNING_IDENTITY == - || ! $mode =~ ^(--upload|--local|--install)?$ ]]; then
  echo "Release requires Developer ID signing. Usage: release.sh [--upload | --local | --install]" >&2
  exit 1
fi
unset GATEKEEPER_LOCAL_COMMIT
revision=$(git rev-parse HEAD)
export GATEKEEPER_REVISION=$revision
if [[ $mode == --local || $mode == --install ]]; then
  export GATEKEEPER_LOCAL_COMMIT=$revision
else
  version=$(jq -er .version package.json)
  app_version=$(cargo metadata --format-version 1 --offline --locked --no-deps \
    --manifest-path packages/app/src-tauri/Cargo.toml |
    jq -er '.packages[] | select(.name == "gatekeeper-app") | .version')
  if [[ $app_version != "$version" ]]; then
    echo "Cargo.toml ($app_version) and package.json ($version) must have the same version." >&2
    exit 1
  fi
  : "${GATEKEEPER_NOTARY_PROFILE:?Choose a notarytool keychain profile}"
  if [[ ! -f $updater_key || ! -r $updater_key ]]; then
    echo "Set GATEKEEPER_UPDATER_KEY to a readable signing key file." >&2
    exit 1
  fi
  tag="v$version"
  repo=Gldywn/gatekeeper
fi
profile=${GATEKEEPER_NOTARY_PROFILE:-}
unset GATEKEEPER_NOTARY_PROFILE
check_source() {
  local changes
  changes=$(git status --porcelain --untracked-files=normal)
  if [[ -n $changes || $(git rev-parse HEAD) != "$revision" ]]; then
    echo "Build the release from a clean checkout of one commit." >&2
    exit 1
  fi
}
check_source
if ! cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml; then
  echo "The installed dependencies must match pnpm-lock.yaml." >&2
  exit 1
fi
if [[ $mode == --install ]]; then
  clean_stages
  check_installed
  check_cargo_config
fi
mkdir -p .scratch
name=release
image=Gatekeeper.dmg
if [[ -n ${GATEKEEPER_LOCAL_COMMIT:-} ]]; then
  name=local
  image="Gatekeeper-local-${revision:0:7}-not-notarized.dmg"
fi
run=$(mktemp -d ".scratch/$name.XXXXXX")
echo "Release log: $run/release.log"
exec 3>&1 >"$run/release.log"
trap 'echo "Release failed at line $LINENO. See $run/release.log" >&2' ERR
app="$run/Gatekeeper.app"
if [[ $mode == --install ]]; then
  export CARGO_HOME="$PWD/$run/cargo"
  trap 'cleanup_install' EXIT
  node packages/app/scripts/install-cargo.mjs || exit 1
  cargo metadata --format-version 1 --offline --locked --filter-platform aarch64-apple-darwin \
    --manifest-path packages/app/src-tauri/Cargo.toml 2>&1 >/dev/null ||
    stop "A required Cargo archive is missing or invalid. See $run/release.log."
  # Stage on the destination volume so even a checkout on another disk can swap atomically.
  stage=$(mktemp -d "$applications/.gatekeeper.XXXXXX")
  app="$stage/Gatekeeper.app"
fi
dmg="$run/$image"

notarize() {
  local archive=$1 report="$1.notary.json" response id summary status=0
  echo "Submitting $archive" >&3
  response=$(xcrun notarytool submit "$archive" --keychain-profile "$profile" --output-format json)
  id=$(jq -er '.id | select(type == "string" and length > 0)' <<<"$response")
  test -n "$id"
  echo "$archive submission $id"
  echo "Submission $id. Waiting for Apple." >&3
  # A rejected submission can make wait exit nonzero. Fetch Apple's explanation first.
  response=$(xcrun notarytool wait "$id" --keychain-profile "$profile" --output-format json) || status=$?
  xcrun notarytool log "$id" --keychain-profile "$profile" >"$report"
  summary=$(jq '{status, statusCode, statusSummary, issues}' "$report")
  echo "$summary"
  if [[ $status != 0 ]] || ! jq -e '.status == "Accepted"' <<<"$response" >/dev/null ||
    ! jq -e '.status == "Accepted" and has("issues") and (.issues == null or .issues == [])' "$report" >/dev/null; then
    echo "$summary" >&3
    return 1
  fi
}

assess() {
  local assessment
  echo "spctl $*"
  assessment=$(spctl -a -vv "$@" 2>&1) || { echo "Assessment failed for $*" >&2; exit 1; }
  # spctl also prints the certificate holder's name.
  grep -Fx 'source=Notarized Developer ID' <<<"$assessment"
}

check_draft() {
  local tagged
  tagged=$(gh api "repos/$repo/commits/$tag" --jq .sha)
  if [[ $tagged != "$revision" ]] ||
    ! gh release view "$tag" --repo "$repo" --json isDraft,assets |
      jq -e '.isDraft == true and .assets == []' >/dev/null; then
    echo "Expected an empty draft release for $tag at $revision." >&2
    exit 1
  fi
}

make_update() {
  GATEKEEPER_UPDATER_KEY="$updater_key" bash packages/app/scripts/update.sh "$1" "$version"
  packages/app/src-tauri/target/debug/examples/verify-update "$1"
}

if [[ $mode == --upload ]]; then check_draft; fi
echo "$revision"
sw_vers
xcodebuild -version
if [[ -z ${GATEKEEPER_LOCAL_COMMIT:-} ]]; then
  xcrun notarytool --version
fi
rustc --version
cargo --version
node --version
echo "Service Node $(cat packages/app/src-tauri/service-node-version)"
pnpm --version
pnpm --filter @gatekeeper/app exec tauri --version

# The signing and verification scripts both read this exact output directory.
if [[ $mode == --install ]]; then
  rm -rf packages/app/src-tauri/target/release
else
  rm -rf packages/app/src-tauri/target/release/bundle
fi
CARGO_TARGET_DIR="$PWD/packages/app/src-tauri/target" pnpm --filter @gatekeeper/app run bundle >&3
node packages/app/src-tauri/check-bundle.mjs --signed
check_source
# Keep the release separate from subsequent builds while Apple processes the submission.
ditto packages/app/src-tauri/target/release/bundle/macos/Gatekeeper.app "$app"
codesign --verify --strict --deep --verbose=2 "$app" 2>&1
if [[ $mode == --install ]]; then
  install_app
  exit
fi
if [[ $mode != --local ]]; then
  source packages/app/scripts/developer-id.sh
  identifier=$(jq -er .identifier packages/app/src-tauri/tauri.conf.json)
  team=$(codesign -dv "$app" 2>&1 | sed -n 's/^TeamIdentifier=//p')
  [[ $team =~ ^[A-Z0-9]{10}$ ]] || exit 1
  requirement="$(developer_id "$team") and identifier \"$identifier\""
  codesign --verify --strict --deep -R="$requirement" "$app"
  test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = "$identifier"
  test "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
  unexpected=$(find "$app" ! -type d \( ! -type f -o -links +1 -o -name '._*' \) -print)
  test -z "$unexpected"
  # Exercise the signer and the configured public key before waiting for Apple.
  cargo build --locked --offline --manifest-path packages/app/src-tauri/Cargo.toml \
    --target-dir packages/app/src-tauri/target --example verify-update
  mkdir -p "$run/probe/Gatekeeper.app"
  echo "Checking the updater key." >&3
  make_update "$run/probe"
  rm -rf "$run/probe"
  check_source
  # This local check can give a generic rejection even when strict verification passes.
  # Apple must still accept the submission and the stapled app must pass distribution.
  if ! syspolicy_check notary-submission "$app" 2>&1 | tee /dev/fd/3; then
    echo "Local notarization check failed. Continuing to Apple's checks. See $run/release.log" >&3
  fi
fi
# Ask for automation access after third-party build steps and before the first upload.
if ! osascript packages/app/scripts/layout.applescript preflight; then
  echo "Allow this terminal to control Finder, then run the script again." >&2
  exit 1
fi
if [[ $mode != --local ]]; then
  ditto -c -k --keepParent "$app" "$run/Gatekeeper.zip"
  notarize "$run/Gatekeeper.zip"
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  codesign --verify --strict --deep --verbose=2 "$app" 2>&1
  assess -t exec "$app"
  syspolicy_check distribution "$app" 2>&1
fi

# The first submission can take hours. The image still reads scripts and artwork.
check_source
if [[ $mode == --local ]]; then
  bash packages/app/scripts/dmg.sh "$app" "$dmg" --unstapled
else
  bash packages/app/scripts/dmg.sh "$app" "$dmg"
fi
check_source
id=$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")
codesign --sign "$GATEKEEPER_SIGNING_IDENTITY" --timestamp --identifier "$id.dmg" "$dmg"
if [[ $mode == --local ]]; then
  codesign --verify --strict --verbose=2 "$dmg" 2>&1
  shasum -a 256 "$dmg"
  check_source
  echo "Signed, not notarized. For this Mac only. Do not share it:" >&3
  echo "$PWD/$dmg" >&3
  exit
fi
notarize "$dmg"
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
codesign --verify --strict --verbose=2 "$dmg" 2>&1
assess -t open --context context:primary-signature "$dmg"
shasum -a 256 "$dmg"
check_source
scripts/plugin-zip.sh "$run"
cp legacy/beekeeper-plugin/manifest.json "$run/manifest.json"
plugin="$run/gatekeeper-$(jq -er .version "$run/manifest.json").zip"
check_source
echo "Signing the app update." >&3
make_update "$run"
copy="$run/unpacked/Gatekeeper.app"
diff -qr "$app" "$copy"
test "$(plutil -extract CFBundleIdentifier raw "$copy/Contents/Info.plist")" = "$identifier"
test "$(plutil -extract CFBundleShortVersionString raw "$copy/Contents/Info.plist")" = "$version"
codesign --verify --strict --deep -R="$requirement" "$copy"
xcrun stapler validate "$copy"
assess -t exec "$copy"
syspolicy_check distribution "$copy" 2>&1
check_source
echo "Verified $dmg"
echo "Verified $dmg (Team ID $team)" >&3

if [[ $mode == --upload ]]; then
  check_draft
  # gh can upload files concurrently. Never advertise an incomplete set.
  gh release upload "$tag" --repo "$repo" "$dmg" "$plugin" "$run/Gatekeeper.app.tar.gz"
  gh release upload "$tag" --repo "$repo" "$run/manifest.json"
  gh release upload "$tag" --repo "$repo" "$run/latest.json"
  echo "Attached the disk image, Beekeeper plugin and update to draft $tag." >&3
fi
