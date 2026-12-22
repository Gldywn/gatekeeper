#!/bin/bash
# Build, sign and notarize the release disk image. --local stops before notarization: macOS
# opens that image on the Mac that built it, because nothing marked it as downloaded.
set -Eeuo pipefail

cd "$(dirname "$0")/../../.."
: "${GATEKEEPER_SIGNING_IDENTITY:?Choose a Developer ID Application identity}"
mode=$*
if [[ $GATEKEEPER_SIGNING_IDENTITY == - || ! $mode =~ ^(--upload|--local)?$ ]]; then
  echo "Release requires Developer ID signing. Usage: release.sh [--upload | --local]" >&2
  exit 1
fi
if [[ $mode != --local ]]; then
  : "${GATEKEEPER_NOTARY_PROFILE:?Choose a notarytool keychain profile}"
fi
profile=${GATEKEEPER_NOTARY_PROFILE:-}
unset GATEKEEPER_NOTARY_PROFILE
revision=$(git rev-parse HEAD)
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
mkdir -p .orch
name=release
image=Gatekeeper.dmg
if [[ $mode == --local ]]; then
  name=local
  image="Gatekeeper-local-${revision:0:7}-not-notarized.dmg"
fi
run=$(mktemp -d ".orch/$name.XXXXXX")
echo "Release log: $run/release.log"
exec 3>&1 >"$run/release.log"
trap 'echo "Release failed at line $LINENO. See $run/release.log" >&2' ERR
app="$run/Gatekeeper.app"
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

echo "$revision"
sw_vers
xcodebuild -version
if [[ $mode != --local ]]; then
  xcrun notarytool --version
fi
rustc --version
cargo --version
node --version
echo "Service Node $(cat packages/app/src-tauri/service-node-version)"
pnpm --version
pnpm --filter @gatekeeper/app exec tauri --version

# The signing and verification scripts both read this exact output directory.
CARGO_TARGET_DIR="$PWD/packages/app/src-tauri/target" pnpm --filter @gatekeeper/app run bundle >&3
node packages/app/src-tauri/check-bundle.mjs --signed
check_source
# Keep the release separate from subsequent builds while Apple processes the submission.
ditto packages/app/src-tauri/target/release/bundle/macos/Gatekeeper.app "$app"
codesign --verify --strict --deep --verbose=2 "$app" 2>&1
if [[ $mode != --local ]]; then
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
echo "Verified $dmg"
echo "Verified $dmg" >&3

if [[ $mode == --upload ]]; then
  repo=Gldywn/gatekeeper
  tag="v$(jq -er .version package.json)"
  tagged=$(gh api "repos/$repo/commits/$tag" --jq .sha)
  if [[ $tagged != "$revision" ]] ||
    ! gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft | grep -Fxq true; then
    echo "Expected a draft release for $tag at $revision." >&2
    exit 1
  fi
  gh release upload "$tag" --repo "$repo" "$dmg" "$run/manifest.json" "$plugin"
  echo "Attached the disk image and Beekeeper plugin to draft $tag." >&3
fi
