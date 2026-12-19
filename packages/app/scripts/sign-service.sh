#!/bin/bash
set -euo pipefail

service=${1:?Missing service executable}
identity=${GATEKEEPER_SIGNING_IDENTITY:-}
if [[ ${2:-} == --check-copy ]]; then
  identity=-
  timestamp=--timestamp=none
else
  [[ -n "$identity" && "$identity" != - ]] || exit 1
  timestamp=--timestamp
fi

codesign --force --sign "$identity" "$timestamp" --options runtime \
  --identifier dev.trygatekeeper.desktop.service \
  --entitlements "$(dirname "$0")/../src-tauri/service.entitlements" "$service"
codesign --verify --strict "$service"
codesign -dvv "$service" 2>&1 | grep -E 'flags=.*[(,]runtime[,)]'
codesign -d --entitlements - --xml "$service" | plutil -convert json -o - - \
  | jq -e '. == {"com.apple.security.cs.allow-jit": true}'
