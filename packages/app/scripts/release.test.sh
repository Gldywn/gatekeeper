#!/bin/bash
set -euo pipefail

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
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p bin packages/app/scripts packages/app/src-tauri node_modules/.pnpm
cp "$scripts/release.sh" packages/app/scripts/
touch packages/app/src-tauri/service-node-version pnpm-lock.yaml node_modules/.pnpm/lock.yaml
ln -s "$scripts/release.test.sh" bin/xcrun
ln -s "$scripts/release.test.sh" bin/spctl
# Never fall back to the real Apple tools if a stub is missing.
for tool in dirname cmp mkdir mktemp cat jq grep tee; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
for tool in git sw_vers xcodebuild rustc cargo node pnpm ditto codesign syspolicy_check osascript bash plutil shasum; do
  ln -s /usr/bin/true "bin/$tool"
done

run() {
  env -i PATH="$work/bin" result="$1" GATEKEEPER_SIGNING_IDENTITY=test \
    GATEKEEPER_NOTARY_PROFILE=test-profile /bin/bash packages/app/scripts/release.sh >terminal 2>&1
}
if run Rejected; then exit 1; fi
grep -F 'Team is not yet configured for notarization.' terminal
grep -F '"statusCode": 7000' .orch/release.*/release.log
jq -e '.statusCode == 7000' .orch/release.*/Gatekeeper.zip.notary.json
if run Warning; then exit 1; fi
grep -F 'Test warning' terminal
run Accepted
grep -F 'test-zip. Waiting for Apple.' terminal
grep -F 'test-dmg. Waiting for Apple.' terminal
grep -F 'Verified ' terminal
jq -e '.status == "Accepted" and .issues == []' .orch/release.*/Gatekeeper.dmg.notary.json
