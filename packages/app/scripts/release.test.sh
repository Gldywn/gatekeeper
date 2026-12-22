#!/bin/bash
set -euo pipefail

tool=${0##*/}
# A local build stops before every one of these.
if [[ ${result:-} == Local && $tool =~ ^(xcrun|spctl|syspolicy_check|gh|zip)$ ]]; then
  echo "$tool $*" >> forbidden
  exit 1
fi
case $tool in
  pnpm)
    if [[ $result == Local ]]; then
      test "$GATEKEEPER_LOCAL_COMMIT" = test-commit
    else
      test -z "${GATEKEEPER_LOCAL_COMMIT+x}"
    fi
    exit ;;
  dmg.sh)
    if [[ $result == Local ]]; then test "$3" = --unstapled; else test $# = 2; fi
    touch "$2"
    exit 0 ;;
  node|codesign) echo "$tool $*" >> calls; exit 0 ;;
  syspolicy_check) exit 0 ;;
  git)
    if [[ $1 == rev-parse ]]; then echo test-commit; fi
    if [[ $1 == status && -n ${dirty:-} ]]; then echo "$dirty"; fi
    exit 0 ;;
  gh)
    case "$1 $2" in
      'api repos/Gldywn/gatekeeper/commits/v1.4.0') echo "$tagged" ;;
      'release view')
        [[ $3 == v1.4.0 && $4 == --repo && $5 == Gldywn/gatekeeper ]]
        echo "$draft" ;;
      'release upload')
        [[ $3 == v1.4.0 && $4 == --repo && $5 == Gldywn/gatekeeper && $# == 8 ]]
        mkdir attached
        cp "$6" "$7" "$8" attached/ ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
esac

if [[ ${0##*/} == spctl ]]; then
  echo 'source=Notarized Developer ID'
  exit 0
fi

# Stand in for xcrun on PATH. The wait call must see the ID on the terminal already.
if [[ ${0##*/} == xcrun ]]; then
  case "$1 $2" in
    'notarytool --version'|stapler\ *) exit 0 ;;
    'notarytool submit')
      [[ $* != *--wait* && $4 == --keychain-profile && $5 == test-profile ]]
      printf '{"id":"test-%s"}\n' "${3##*.}" ;;
    'notarytool wait')
      grep -q "$3.*Waiting for Apple" terminal
      if [[ $result == Rejected ]]; then
        echo '{"status":"Rejected"}'
        exit 1
      fi
      echo '{"status":"Accepted"}' ;;
    'notarytool log')
      [[ $3 == test-zip || $3 == test-dmg ]]
      case "$result" in
        Rejected) echo '{"status":"Rejected","statusCode":7000,"statusSummary":"Team is not yet configured for notarization.","issues":null}' ;;
        Warning) echo '{"status":"Accepted","issues":[{"message":"Test warning"}]}' ;;
        Accepted) echo '{"status":"Accepted","issues":[]}' ;;
      esac ;;
    *) exit 1 ;;
  esac
  exit 0
fi

scripts=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-release.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p bin packages/app/scripts packages/app/src-tauri node_modules/.pnpm legacy scripts
cp "$scripts/release.sh" packages/app/scripts/
cp "$scripts/../../../scripts/plugin-zip.sh" scripts/
cp -R "$scripts/../../../legacy/beekeeper-plugin" legacy/
cp "$scripts/../../../LICENSE" .
echo '{"version":"1.4.0"}' > package.json
touch packages/app/src-tauri/service-node-version pnpm-lock.yaml node_modules/.pnpm/lock.yaml
ln -s "$scripts/release.test.sh" packages/app/scripts/dmg.sh
for tool in git gh xcrun spctl syspolicy_check node codesign pnpm; do
  ln -s "$scripts/release.test.sh" "bin/$tool"
done
# Never fall back to the real Apple tools if a stub is missing.
for tool in dirname cmp mkdir mktemp cat jq grep tee bash cp touch rm diff cut find sed sort zip unzip shasum; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
for tool in sw_vers xcodebuild rustc cargo ditto osascript plutil; do
  ln -s /usr/bin/true "bin/$tool"
done

run() {
  env -i PATH="$work/bin" result="$1" draft="${draft:-true}" tagged="${tagged:-test-commit}" \
    dirty="${changes:-}" GATEKEEPER_SIGNING_IDENTITY="${identity-test}" GATEKEEPER_LOCAL_COMMIT=stale \
    GATEKEEPER_NOTARY_PROFILE="${profile-test-profile}" \
    /bin/bash packages/app/scripts/release.sh "${@:2}" >terminal 2>&1
}
# A local build needs no notary profile and leaves the disk image as its only product.
profile='' run Local --local
image=$(tail -n 1 terminal)
[[ $image == "$(pwd -P)"/.scratch/local.*/Gatekeeper-local-test-co-not-notarized.dmg && -f $image ]] || exit 1
test "$(ls "$(dirname "$image")")" = "$(printf '%s\n' "${image##*/}" release.log)"
test ! -e forbidden
grep -Fx 'node packages/app/src-tauri/check-bundle.mjs --signed' calls
grep -E '^codesign --sign test --timestamp .*-not-notarized\.dmg$' calls
if grep -F Verified terminal; then exit 1; fi
refuse() {
  if "$@"; then echo "Not refused: $*" >&2; exit 1; fi
}
refuse run Local --local --upload
refuse run Local --upload --local
identity=- refuse run Local --local
identity='' refuse run Local --local
changes=' M README.md' refuse run Local --local
grep -F 'clean checkout' terminal
profile='' refuse run Local
test ! -e forbidden
test "$(echo .scratch/*)" = .scratch/local.*
if run Rejected; then exit 1; fi
grep -F 'Team is not yet configured for notarization.' terminal
grep -F '"statusCode": 7000' .scratch/release.*/release.log
jq -e '.statusCode == 7000' .scratch/release.*/Gatekeeper.zip.notary.json
if run Warning; then exit 1; fi
grep -F 'Test warning' terminal
run Accepted
grep -F 'test-zip. Waiting for Apple.' terminal
grep -F 'test-dmg. Waiting for Apple.' terminal
grep -F 'Verified ' terminal
jq -e '.status == "Accepted" and .issues == []' .scratch/release.*/Gatekeeper.dmg.notary.json
test ! -e attached
if draft=false run Accepted --upload; then exit 1; fi
if tagged=other-commit run Accepted --upload; then exit 1; fi
test ! -e attached
run Accepted --upload
test -f attached/Gatekeeper.dmg
cmp legacy/beekeeper-plugin/manifest.json attached/manifest.json
unzip -q attached/gatekeeper-1.3.2.zip -d extracted
cmp extracted/manifest.json attached/manifest.json
(cd extracted && shasum -a 256 -c --quiet ../legacy/beekeeper-plugin/SHA256SUMS)
mv attached verified
touch legacy/beekeeper-plugin/dist/extra
if run Accepted --upload; then exit 1; fi
grep -F dist/extra .scratch/release.*/release.log
test ! -e attached
mv legacy/beekeeper-plugin/dist/extra .
echo changed >> legacy/beekeeper-plugin/dist/index.html
if run Accepted --upload; then exit 1; fi
grep -F 'dist/index.html: FAILED' .scratch/release.*/release.log
test ! -e attached
