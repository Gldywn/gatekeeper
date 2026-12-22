# Sourced by release.sh only for --install.
source packages/app/scripts/developer-id.sh
applications=/Applications
installed=$applications/Gatekeeper.app
identifier=dev.trygatekeeper.desktop

stop() {
  echo "$1" >&2
  exit 1
}

choose_identity() {
  local identities hash owner selected=
  identities=$(security find-identity -v -p codesigning 2>/dev/null |
    sed -En 's/^[[:space:]]*[0-9]+\) ([A-Fa-f0-9]{40}) "Developer ID Application: .* \(([A-Z0-9]{10})\)"$/\1 \2/p') ||
    stop "Could not read signing identities."
  while read -r hash owner; do
    [[ -n $hash ]] || continue
    [[ -z $selected ]] || stop "Found multiple Developer ID Application identities. Exactly one is required."
    selected=$hash
    team=$owner
  done <<<"$identities"
  [[ -n $selected ]] || stop "A valid Developer ID Application identity is required."
  export GATEKEEPER_SIGNING_IDENTITY=$selected
}

verify_app() {
  local bundle=$1
  [[ -d $bundle && ! -L $bundle ]] &&
    codesign --verify --strict --deep -R="$(developer_id "$team") and identifier \"$identifier\"" "$bundle" 2>/dev/null &&
    [[ $(plutil -extract CFBundleIdentifier raw "$bundle/Contents/Info.plist") == "$identifier" ]] ||
    stop "Expected Gatekeeper signed by the selected team at $bundle."
}

check_installed() {
  local plist="$installed/Contents/Info.plist" previous
  inode=0
  if [[ -e $installed || -L $installed ]]; then
    inode=$(stat -f %i "$installed")
    verify_app "$installed"
    if previous=$(plutil -extract GatekeeperRevision raw "$plist" 2>/dev/null); then
      if [[ $previous == "$revision" ]]; then
        echo "Gatekeeper is already at ${revision:0:7}." >&2
        exit 0
      fi
      [[ $previous =~ ^[0-9a-f]{40}$ ]] &&
        git merge-base --is-ancestor "$previous" "$revision" 2>/dev/null ||
        stop "The installed build is newer or its commit is outside this history."
    else
      # Only the original pre-release bundles shipped without a revision.
      [[ $(plutil -extract CFBundleShortVersionString raw "$plist") == 0.1.0 ]] ||
        stop "The installed build has no known revision."
    fi
  fi
}

install_app() {
  local plist="$app/Contents/Info.plist" version
  verify_app "$app"
  [[ $(plutil -extract GatekeeperRevision raw "$plist") == "$revision" ]] ||
    stop "The signed app does not match the checkout."
  version=$(plutil -extract CFBundleShortVersionString raw "$plist")
  check_source
  # Another installer or the app's updater may have run during the build.
  check_installed
  swift packages/app/scripts/install.swift "$identifier" "$installed" "$inode" "$app" >&3 || exit 1
  open "$installed" || stop "Gatekeeper was installed but could not open."
  echo "Installed Gatekeeper $version (${revision:0:7})." >&3
}
