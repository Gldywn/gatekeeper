#!/bin/bash
set -euo pipefail

tool=${0##*/}
# A local build stops before every one of these.
if [[ ${result:-} == Local && $tool =~ ^(xcrun|spctl|syspolicy_check|gh|zip)$ ]]; then
  echo "$tool $*" >> forbidden
  exit 1
fi
case $tool in
  cargo)
    if [[ $1 == metadata ]]; then
      printf '{"packages":[{"name":"gatekeeper-app","version":"%s"}]}\n' "$app_version"
    fi
    exit 0 ;;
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
  node)
    if [[ $1 == */tauri.js ]]; then
      test -n "$TAURI_SIGNING_PRIVATE_KEY_PATH"
      test -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+x}${TAURI_SIGNING_PRIVATE_KEY+x}"
      echo signer >>calls
      if [[ $6 != */probe/* ]]; then
        if [[ $fault == fail ]]; then exit 1; fi
        if [[ $fault == retry && ! -e retried ]]; then touch retried; exit 1; fi
      fi
      if [[ $fault == version && $6 != */probe/* ]]; then
        set -- "${@:1:4}" 1.4.1 "$6"
      fi
      exec real-node "$@"
    fi
    echo "$tool $*" >> calls; exit 0 ;;
  ditto)
    if [[ $result != Local && $1 != -c ]]; then
      mkdir -p "$2/Contents"
      touch "$2/Contents/Info.plist"
    fi
    exit 0 ;;
  tar)
    if [[ $* != */probe/* && $fault == extra ]]; then
      touch "${@: -2:1}/extra"
      set -- "$@" extra
    fi
    exec /usr/bin/tar "$@" ;;
  jq)
    if [[ $fault == url && $1 == -n && $* != */probe/* ]]; then
      real-jq "$@" | sed 's|/download/v1.4.0/|/download/v1.4.1/|'
      exit
    fi
    exec real-jq "$@" ;;
  plutil)
    case $2 in
      CFBundleIdentifier) echo dev.trygatekeeper.desktop ;;
      CFBundleShortVersionString) echo 1.4.0 ;;
      *) exit 1 ;;
    esac
    exit 0 ;;
  codesign)
    echo "$tool $*" >> calls
    if [[ $1 == -dv ]]; then echo TeamIdentifier=ABCDEFGHIJ; fi
    if [[ $* == *unpacked/* ]]; then
      [[ $* == *'certificate leaf[subject.OU] = "ABCDEFGHIJ" and identifier "dev.trygatekeeper.desktop"'* ]] || exit 1
      test "$fault" != team
    fi
    exit 0 ;;
  syspolicy_check)
    if [[ $2 == *unpacked/* ]]; then test -f "$2/Contents/ticket"; fi
    exit 0 ;;
  git)
    if [[ $1 == rev-parse ]]; then echo test-commit; fi
    if [[ $1 == status && -n ${dirty:-} ]]; then echo "$dirty"; fi
    exit 0 ;;
  gh)
    case "$1 $2" in
      'api repos/Gldywn/gatekeeper/commits/v1.4.0') echo "$tagged" ;;
      'release view')
        [[ $3 == v1.4.0 && $4 == --repo && $5 == Gldywn/gatekeeper ]]
        printf '{"isDraft":%s,"assets":%s}\n' "$draft" "$assets" ;;
      'release upload')
        [[ $3 == v1.4.0 && $4 == --repo && $5 == Gldywn/gatekeeper ]] || exit 1
        case ${6##*/} in
          Gatekeeper.dmg) mkdir attached; test "$fault" != upload ;;
          manifest.json) test -f attached/Gatekeeper.app.tar.gz ;;
          latest.json) test -f attached/manifest.json ;;
          *) exit 1 ;;
        esac
        cp "${@:6}" attached/ ;;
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
    'stapler staple')
      if [[ $3 == *.app ]]; then
        touch "$3/Contents/ticket"
        case $fault in
          link) ln -s ticket "$3/Contents/link" ;;
          hard) ln "$3/Contents/ticket" "$3/Contents/link" ;;
          metadata) touch "$3/Contents/._ticket" ;;
        esac
      fi ;;
    'notarytool --version'|'stapler validate') exit 0 ;;
    'notarytool submit')
      touch submitted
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
tauri="$scripts/../node_modules/@tauri-apps/cli/tauri.js"
verifier="$scripts/../src-tauri/target/debug/examples/verify-update"
test -x "$verifier" || { echo "Run cargo test for the app first." >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-release.XXXXXX")
trap 'if [[ $? != 0 && -f terminal ]]; then cat terminal; fi; rm -rf "$work"' EXIT
cd "$work"
mkdir -p bin packages/app/scripts packages/app/src-tauri node_modules/.pnpm legacy scripts
cp "$scripts/release.sh" "$scripts/update.sh" "$scripts/developer-id.sh" packages/app/scripts/
mkdir -p packages/app/src-tauri/target/debug/examples packages/app/node_modules/@tauri-apps
cp "$verifier" packages/app/src-tauri/target/debug/examples/verify-update
ln -s "$(dirname "$tauri")" packages/app/node_modules/@tauri-apps/cli
ln -s "$(command -v node)" bin/real-node
ln -s "$(command -v jq)" bin/real-jq
for key in signing other; do
  env -i PATH="$PATH" node "$tauri" signer generate --ci -w "$work/$key" >/dev/null
done
jq --rawfile key signing.pub '.plugins.updater.pubkey = $key' "$scripts/../src-tauri/tauri.conf.json" >packages/app/src-tauri/tauri.conf.json
cp "$scripts/../../../scripts/plugin-zip.sh" scripts/
cp -R "$scripts/../../../legacy/beekeeper-plugin" legacy/
cp "$scripts/../../../LICENSE" .
echo '{"version":"1.4.0"}' > package.json
touch packages/app/src-tauri/service-node-version pnpm-lock.yaml node_modules/.pnpm/lock.yaml
ln -s "$scripts/release.test.sh" packages/app/scripts/dmg.sh
for tool in git gh xcrun spctl syspolicy_check node codesign pnpm plutil ditto tar jq cargo; do
  ln -s "$scripts/release.test.sh" "bin/$tool"
done
# Never fall back to the real Apple tools if a stub is missing.
for tool in dirname cmp mkdir mktemp cat grep tee bash cp touch rm diff cut find sed sort zip unzip shasum ln; do
  ln -s "$(command -v "$tool")" "bin/$tool"
done
for tool in sw_vers xcodebuild rustc osascript; do
  ln -s /usr/bin/true "bin/$tool"
done

run() {
  : >calls
  env -i PATH="$work/bin" result="$1" draft="${draft:-true}" tagged="${tagged:-test-commit}" \
    dirty="${changes:-}" GATEKEEPER_SIGNING_IDENTITY="${identity-test}" GATEKEEPER_LOCAL_COMMIT=stale \
    GATEKEEPER_NOTARY_PROFILE="${profile-test-profile}" GATEKEEPER_UPDATER_KEY="${signing-$work/signing}" \
    fault="${fault:-}" assets="${assets:-[]}" app_version="${app_version:-1.4.0}" \
    /bin/bash packages/app/scripts/release.sh "${@:2}" >terminal 2>&1 </dev/null
}
# A local build needs no notary profile and leaves the disk image as its only product.
signing='' profile='' run Local --local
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
app_version=0.1.0 refuse run Accepted
grep -F 'Cargo.toml (0.1.0) and package.json (1.4.0)' terminal
test "$(echo .scratch/*)" = .scratch/local.*
signing='' refuse run Accepted --upload
grep -F GATEKEEPER_UPDATER_KEY terminal
signing="$work/missing" refuse run Accepted --upload
signing="$work/other" refuse run Accepted --upload
grep -F 'Checking the updater key.' terminal
test "$(grep -cx signer calls)" = 1
test ! -e submitted
test ! -e attached
assets='[{}]' refuse run Accepted --upload
test ! -e submitted
if run Rejected; then exit 1; fi
grep -F 'Team is not yet configured for notarization.' terminal
grep -F '"statusCode": 7000' .scratch/release.*/release.log
jq -e '.statusCode == 7000' .scratch/release.*/Gatekeeper.zip.notary.json
if run Warning; then exit 1; fi
grep -F 'Test warning' terminal
fault=retry run Accepted
test "$(grep -cx signer calls)" = 3
grep -F 'test-zip. Waiting for Apple.' terminal
grep -F 'test-dmg. Waiting for Apple.' terminal
grep -E '^Verified .* \(Team ID ABCDEFGHIJ\)$' terminal
jq -e '.status == "Accepted" and .issues == []' .scratch/release.*/Gatekeeper.dmg.notary.json
test ! -e attached
if draft=false run Accepted --upload; then exit 1; fi
if tagged=other-commit run Accepted --upload; then exit 1; fi
fault=fail refuse run Accepted --upload
test "$(grep -cx signer calls)" = 4
grep -F 'Update signing failed after three attempts.' terminal
test ! -e attached
for fault in version link hard extra metadata team url; do
  refuse run Accepted --upload
  grep -Fq 'Signing the app update.' terminal
  case $fault in
    link|hard|extra|metadata) grep -Fq 'Unexpected update archive entry' terminal ;;
    url) grep -Fq 'Unexpected update manifest' terminal ;;
    version) grep -Fq 'SignedVersionMismatch' terminal ;;
  esac
  test ! -e attached
done
unset fault
fault=upload refuse run Accepted --upload
test ! -e attached/latest.json
rmdir attached
test ! -e attached
run Accepted --upload
test -f attached/Gatekeeper.app.tar.gz
jq -e '.version == "1.4.0" and (.platforms | keys == ["darwin-aarch64"]) and
  .platforms["darwin-aarch64"].url == "https://github.com/Gldywn/gatekeeper/releases/download/v1.4.0/Gatekeeper.app.tar.gz"' attached/latest.json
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
