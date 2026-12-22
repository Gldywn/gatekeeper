# Sourced by release.sh only for --install.
source packages/app/scripts/developer-id.sh
applications=/Applications
installed=$applications/Gatekeeper.app
identifier=dev.trygatekeeper.desktop

stop() {
  echo "$1" >&2
  exit 1
}

lock_install() {
  mkdir -p "$HOME/Library/Caches"
  exec 9>"$HOME/Library/Caches/$identifier.install.lock"
  lockf -st 0 9 || stop "Another Gatekeeper install is in progress."
}

remove_folder() {
  rm -rf "$1" || echo "Could not remove $1." >&2
}

clean_stages() {
  local dir
  for dir in "$applications"/.gatekeeper.??????; do
    [[ $dir =~ /\.gatekeeper\.[a-zA-Z0-9]{6}$ && -d $dir && ! -L $dir && -O $dir ]] || continue
    if [[ -e $dir/keep ]]; then
      echo "Saved copy at $dir/Gatekeeper.app." >&2
    else
      remove_folder "$dir"
    fi
  done
}

check_cargo_config() {
  local dir file
  dir=$(pwd -P)/packages/app/src-tauri
  while true; do
    for file in "$dir/.cargo/config" "$dir/.cargo/config.toml"; do
      if [[ -e $file || -L $file ]]; then
        stop "Cannot build with Cargo settings at $file. Move the file aside or use a clone outside the folder containing .cargo."
      fi
    done
    [[ -n $dir ]] || break
    dir=${dir%/*}
  done
}

cleanup_install() {
  if [[ -n ${stage:-} && ! -e $stage/keep ]]; then remove_folder "$stage"; fi
  remove_folder "$CARGO_HOME"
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
    previous=$(plutil -extract GatekeeperRevision raw "$plist" 2>/dev/null) &&
      [[ $previous =~ ^[0-9a-f]{40}$ ]] ||
      stop "The installed build has no known revision. Quit Gatekeeper, move it out of Applications and run this command again."
    if [[ $previous == "$revision" ]]; then
      swift packages/app/scripts/install.swift "$identifier" "$installed" "$inode" >&2 || exit 1
      echo "Gatekeeper is already at ${revision:0:7}." >&2
      exit 0
    fi
    git merge-base --is-ancestor "$previous" "$revision" 2>/dev/null ||
      stop "The installed build is newer or its commit is outside this history."
  fi
}

install_app() {
  local plist="$app/Contents/Info.plist" version main result=0
  verify_app "$app"
  main=$(plutil -extract CFBundleExecutable raw "$plist")
  [[ $(plutil -extract GatekeeperRevision raw "$plist") == "$revision" ]] &&
    LC_ALL=C grep -aFq "$revision" "$app/Contents/MacOS/$main" ||
    stop "The signed app does not match the checkout."
  version=$(plutil -extract CFBundleShortVersionString raw "$plist")
  check_source
  # Another installer or the app's updater may have run during the build.
  check_installed
  # Never let cleanup race the swap or discard an unconfirmed backup.
  trap '' INT TERM HUP
  : >"$stage/keep"
  swift packages/app/scripts/install.swift "$identifier" "$installed" "$inode" "$app" >&3 || result=$?
  # Exit 4 follows a successful swap. A killed helper can leave either bundle in staging.
  if [[ $result == 4 && $inode != 0 ]]; then
    stop "Previous copy kept at $app."
  fi
  if [[ $result != 0 && $inode != 0 && $(stat -f %i "$app" 2>/dev/null) == "$inode" ]]; then
    echo "Previous copy kept at $app." >&2
  else
    rm "$stage/keep" || echo "Could not remove the marker in $stage." >&2
  fi
  if [[ $result == 4 ]]; then exit 1; fi
  if [[ $result == 1 || $result == 2 ]]; then exit "$result"; fi
  if [[ $result != 0 ]]; then
    # Quit may have finished an in-app update. Verify the replacement before opening it.
    inode=$(stat -f %i "$installed" 2>/dev/null) || stop "The install failed. No app to reopen."
    verify_app "$installed"
    swift packages/app/scripts/install.swift "$identifier" "$installed" "$inode" >&3 ||
      stop "The install failed. Check Gatekeeper and its service."
    stop "The install failed. Gatekeeper reopened."
  fi
  trap - EXIT
  cleanup_install
  echo "Installed Gatekeeper $version (${revision:0:7})." >&3
}
