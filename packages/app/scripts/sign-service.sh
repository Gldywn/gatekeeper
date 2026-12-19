#!/bin/bash
set -euo pipefail

service=${1:?Missing service executable}
sign() {
  codesign --force --sign "$1" "$2" --options runtime \
    --identifier dev.trygatekeeper.desktop.service \
    --entitlements "$(dirname "$0")/../src-tauri/service.entitlements" "$service"
}
case ${2:-} in
  --check-copy) sign - --timestamp=none ;;
  --verify-release) ;;
  "")
    identity=${GATEKEEPER_SIGNING_IDENTITY:?Missing Developer ID}
    [[ "$identity" != - ]] || exit 1
    sign "$identity" --timestamp ;;
  *) exit 1 ;;
esac
verify_developer_id() {
  local requirement="anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"$2\""
  codesign --verify --strict -R="$requirement" "$1"
}
if [[ ${2:-} == --check-copy ]]; then
  # Exit 3 means the signature is valid but fails the requirement. A syntax error returns 1.
  status=0
  verify_developer_id "$service" XXXXXXXXXX 2>/dev/null || status=$?
  [[ $status == 3 ]] || exit 1
else
  team=$(codesign -dv "$service" 2>&1 | sed -n 's/^TeamIdentifier=//p')
  [[ $team =~ ^[A-Z0-9]{10}$ ]] || exit 1
  verify_developer_id "$service" "$team"
  verify_developer_id "$(dirname "$service")/../Frameworks/better_sqlite3.node" "$team"
fi
codesign -dvv "$service" 2>&1 | grep -E 'flags=.*[(,]runtime[,)]'
codesign -d --entitlements - --xml "$service" | plutil -convert json -o - - \
  | jq -e '. == {"com.apple.security.cs.allow-jit": true}'
