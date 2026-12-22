#!/bin/bash
# Sign Gatekeeper.app or the Kev helper inside out, one identifier and entitlement set per
# binary, then verify it. GATEKEEPER_SIGNING_IDENTITY names a Developer ID Application
# identity; unset, the bundle is signed ad hoc, for tests only. --verify only checks.
set -euo pipefail
export LC_ALL=C
# Bash 3.2, the macOS default, ignores a failed [[ ]] under set -e.
fail() {
  echo "$*" >&2
  exit 1
}

app=${1:?Missing app bundle}
contents="$app/Contents"
main=$(plutil -extract CFBundleExecutable raw "$contents/Info.plist")
id=$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")
kev=$(dirname "$0")/../kev
if [[ $id == *.kev ]]; then
  # The helper's code is reviewed with its inputs.
  code=()
  while IFS= read -r path; do code+=("$path"); done < <(jq -r '.code[]' "$kev/helper.json")
  # The only app allowed to start the helper, and the prefix of the model group they share.
  parent=${id%.kev}
else
  service=gatekeeper-service
  [[ -e $contents/MacOS/$service ]] || service=test-service
  code=(Frameworks/better_sqlite3.node "MacOS/$service" MacOS/gatekeeper-relay "MacOS/$main")
fi
# Nested code this script does not know would keep whatever signature the linker left.
found=$(cd "$contents" && find . -type f -print0 | xargs -0 file --mime-type |
  sed -n 's|^\./\(.*\): *application/x-mach-binary$|\1|p' | sort)
expected=$(printf '%s\n' "${code[@]}" | sort)
[[ $found == "$expected" ]] ||
  fail "Unexpected or missing code in the bundle:" $(comm -3 <(echo "$found") <(echo "$expected"))

executable() {
  [[ $(file -b "$contents/$1") == *executable* ]]
}
# Each piece of the helper's nested code gets an explicit identifier, derived from its path.
leaf() {
  local rel=${1#Resources/python/lib/python3.13/}
  echo "$id.$(tr -c 'A-Za-z0-9.\n' - <<<"${rel//\//.}")"
}

if [[ ${2:-} != --verify ]]; then
  [[ -z ${2:-} ]] || fail "Usage: sign.sh <app> [--verify]"
  # Set but empty fails in codesign instead of falling back to ad hoc.
  identity=${GATEKEEPER_SIGNING_IDENTITY--}
  stamp=--timestamp
  # Ad hoc signatures have no Team ID, so library validation would stop a hardened
  # service from loading the SQLite addon. Only Developer ID builds harden it.
  service_runtime=runtime
  if [[ $identity == - ]]; then
    stamp=--timestamp=none
    service_runtime=
  fi
  sign() {
    local path=$1 identifier=$2 options=$3
    shift 3
    codesign --force --sign "$identity" "$stamp" --identifier "$identifier" \
      ${options:+--options "$options"} "$@" "$path"
  }
  sign_service() {
    sign "$1" "$id.service" "$2" --entitlements "$(dirname "$0")/../src-tauri/service.entitlements"
  }
  # The app and its helper share one group of model files. Its prefix is the team that signed the
  # first library, so it stays out of the repository. An ad hoc signature has no team and no group.
  share_models() {
    local owner=$2 base=${3:-}
    entitlements=
    team=$(codesign -dv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p')
    [[ $team != "not set" ]] || return 0
    [[ $team =~ ^[A-Z0-9]{10}$ ]] || fail "Not ad hoc or Developer ID"
    work=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-sign.XXXXXX")
    trap 'rm -rf "$work"' EXIT
    entitlements=$work/shared.entitlements
    if [[ -n $base ]]; then cp "$base" "$entitlements"; else plutil -create xml1 "$entitlements"; fi
    /usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups array" \
      -c "Add :com.apple.security.application-groups:0 string $team.$owner.models" \
      "$entitlements" >/dev/null
  }
  if [[ $id == *.kev ]]; then
    for path in "${code[@]}"; do
      executable "$path" && continue
      sign "$contents/$path" "$(leaf "$path")" ""
      library=$contents/$path
    done
    # Only a Developer ID build is sandboxed: an ad hoc run would create the helper's
    # container for a signature no release carries.
    share_models "$library" "$parent" "$kev/helper.entitlements"
    constraint=
    if [[ $team != "not set" ]]; then
      # A copied executable must not run under this signature from another parent.
      constraint=$work/parent.plist
      plutil -create xml1 "$constraint"
      plutil -insert signing-identifier -string "$parent" "$constraint"
      plutil -insert team-identifier -string "$team" "$constraint"
      plutil -insert validation-category -integer 6 "$constraint"
    fi
    limits() {
      sign "$@" ${constraint:+--enforce-constraint-validity --launch-constraint-parent "$constraint"}
    }
    for path in "${code[@]}"; do
      [[ $path != "MacOS/$main" ]] && executable "$path" || continue
      limits "$contents/$path" "$(leaf "$path")" "$service_runtime"
    done
    limits "$app" "$id" "$service_runtime" ${entitlements:+--entitlements "$entitlements"}
  else
    sign "$contents/Frameworks/better_sqlite3.node" "$id.sqlite" ""
    sign_service "$contents/MacOS/$service" "$service_runtime"
    sign "$contents/MacOS/gatekeeper-relay" "$id.relay" runtime
    share_models "$contents/Frameworks/better_sqlite3.node" "$id"
    # Signing the bundle signs its main executable.
    sign "$app" "$id" runtime ${entitlements:+--entitlements "$entitlements"}
  fi
fi

developer_id() {
  echo "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6]" \
    "and certificate leaf[field.1.2.840.113635.100.6.1.13]" \
    "and certificate leaf[subject.OU] = \"$1\""
}
codesign --verify --deep --strict "$app"
team=$(codesign -dv "$app" 2>&1 | sed -n 's/^TeamIdentifier=//p')
[[ $team == "not set" || $team =~ ^[A-Z0-9]{10}$ ]] || fail "Not ad hoc or Developer ID"
check() {
  local path=$1 identifier=$2 hardened=$3 entitlements=$4 file="$contents/$1"
  local info runtime=no xml constrained=no
  info=$(codesign -dvv "$file" 2>&1)
  grep -Fqx "Identifier=$identifier" <<<"$info" || fail "$path: identifier"
  if [[ $team == "not set" ]]; then
    grep -qx Signature=adhoc <<<"$info" || fail "$path: mixed signatures"
  else
    grep -q '^Timestamp=' <<<"$info" || fail "$path: no secure timestamp"
    codesign --verify --strict -R="$(developer_id "$team") and identifier \"$identifier\"" \
      "$file" || fail "$path: not the app's Developer ID"
  fi
  if grep -qE '^CodeDirectory .*flags=.*[(,]runtime[,)]' <<<"$info"; then runtime=yes; fi
  [[ $runtime == "$hardened" ]] || fail "$path: hardened runtime $runtime"
  xml=$(codesign -d --entitlements - --xml "$file" 2>/dev/null)
  [[ -z $xml ]] || xml=$(plutil -convert json -o - - <<<"$xml")
  [[ $(jq -cS . <<<"${xml:-"{}"}") == "$entitlements" ]] || fail "$path: entitlements"
  if [[ -n ${5:-} ]]; then
    info=$(codesign -dvvv "$file" 2>&1)
    if grep -qx $'\tHas Parent Launch Constraints' <<<"$info"; then constrained=yes; fi
    [[ $constrained == "$5" ]] || fail "$path: parent launch constraint $constrained"
  fi
  echo "$path: $identifier, hardened runtime $runtime, entitlements $entitlements"
}
hardened=yes
[[ $team != "not set" ]] || hardened=no
if [[ $id == *.kev ]]; then
  limited=yes
  sandbox="{\"com.apple.security.app-sandbox\":true,\"com.apple.security.application-groups\":[\"$team.$parent.models\"]}"
  if [[ $team == "not set" ]]; then
    limited=no
    sandbox='{}'
  fi
  for path in "${code[@]}"; do
    if [[ $path == "MacOS/$main" ]]; then
      check "$path" "$id" "$hardened" "$sandbox" "$limited"
    elif executable "$path"; then
      check "$path" "$(leaf "$path")" "$hardened" '{}' "$limited"
    else
      check "$path" "$(leaf "$path")" no '{}' no
    fi
  done
else
  jit='{"com.apple.security.cs.allow-jit":true}'
  check Frameworks/better_sqlite3.node "$id.sqlite" no '{}'
  check "MacOS/$service" "$id.service" "$hardened" "$jit"
  check MacOS/gatekeeper-relay "$id.relay" yes '{}'
  shared='{}'
  [[ $team == "not set" ]] ||
    shared="{\"com.apple.security.application-groups\":[\"$team.$id.models\"]}"
  check "MacOS/$main" "$id" yes "$shared"
fi
if [[ $team == "not set" ]]; then
  # Keep the Developer ID requirement checked in ad hoc builds: exit 3 means it parsed
  # and failed, while a syntax error returns 1.
  status=0
  codesign --verify --strict -R="$(developer_id XXXXXXXXXX) and identifier \"$id\"" \
    "$contents/MacOS/$main" 2>/dev/null || status=$?
  [[ $status == 3 ]] || fail "Developer ID requirement: exit $status"
fi
if [[ $id != *.kev && $team == "not set" && ${2:-} != --verify ]]; then
  # The ad hoc service runs unhardened, so sign a copy the way a Developer ID build does.
  copy=$(mktemp -d "${TMPDIR:-/tmp}/gatekeeper-sign.XXXXXX")
  trap 'rm -rf "$copy"' EXIT
  mkdir "$copy/MacOS"
  cp "$contents/MacOS/$service" "$copy/MacOS/"
  sign_service "$copy/MacOS/$service" runtime
  echo "Copy of the service signed with hardened runtime:"
  contents=$copy check "MacOS/$service" "$id.service" yes "$jit"
fi
