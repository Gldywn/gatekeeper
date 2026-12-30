# Releasing

Publish signed and notarized builds of Gatekeeper in this repository’s GitHub Releases.
Installed copies check there for updates.

The Beekeeper Studio plugin and the npm MCP server are deprecated
([AGENTS.md](../AGENTS.md#what-this-is)). Neither ships another release, not even a fix. Their
last version, 1.3.1, stays where it is: on npm, on the MCP Registry and on the `v1.3.1` GitHub
release. The repository keeps that plugin build, patched once and numbered 1.3.2, in
`legacy/beekeeper-plugin`, and `scripts/plugin-zip.sh <output directory>` zips it as
`gatekeeper-1.3.2.zip`, with the file set of the release's `gatekeeper-1.3.1.zip`. The
workflows that built and published them (`release-plugin.yml`, `publish-server.yml`,
`publish-registry.yml`) are gone from `main`, with the plugin and server sources.
The server's npm page still loads both `docs/assets/gatekeeper-lockup-*.png` files from `main`.

## The app's version

`release-please` owns it. Do not hand-edit versions. One component, the repository root,
bumps five files from one source of truth: the root `package.json`, the app's
`Cargo.toml` and `Cargo.lock` in `packages/app/src-tauri`, and the `version` line of
`skills/gatekeeper/SKILL.md` and `skills/install-gatekeeper/SKILL.md`, marked
`x-release-please-version`. The app bundle, About and
the embedded service all use the Cargo version. The service checks that the
host sends that version at startup.

`packages/shared` stays at 1.3.1. Nothing bumps it any more. The plugin's
skills stay at the `v1.3.1` tag.

Tags continue the repository's series: `v1.4.0` follows `v1.3.1`. Every `feat:` or `fix:`
counts toward the next app release, including commits to the shared packages
(`packages/sql`, `packages/ui`, `packages/shared`), because the app bundles them. Commits that
only touch `landing/` or `legacy/` do not.

## App signing

`pnpm run bundle` in `packages/app` builds the app unsigned, then
`packages/app/scripts/sign.sh` signs it inside out: the SQLite addon, the service,
the relay, then the bundle, which signs the main executable. Each gets its own
identifier, derived from the bundle identifier. The service gets
`com.apple.security.cs.allow-jit`, for V8 and WebAssembly. In a Developer ID build the main
executable gets the group of model files it shares with the Kev helper. No binary
may disable library validation. The script never signs with `--deep`, and it fails
on unexpected nested code, a missing or extra entitlement, or a missing hardened
runtime.

With `GATEKEEPER_SIGNING_IDENTITY` set to a Developer ID Application identity, every
executable gets hardened runtime and a secure timestamp. Without it the build is
signed ad hoc, for tests only. Ad hoc signatures have no Team ID, so library
validation would stop a hardened service from loading the addon: the ad hoc service
runs without hardened runtime, and the script also signs a copy of it the way a
Developer ID build does and checks that copy. CI builds ad hoc.

A Developer ID build also checks the relay that asks for a credential and the parent of
the read driver against the team in the app's own signature. Ad hoc builds compare code
hashes only.

## Build a notarized disk image

Use the [Mac build prerequisites](DEVELOPMENT.md#mac-app), Xcode, `jq` and an
interactive Finder session. Keep the Developer ID Application identity and
notarization credentials in the login keychain. Once, create a local profile
with `xcrun notarytool store-credentials`. Choose an unused profile name and
provide your Apple Account and [Team ID](https://developer.apple.com/help/glossary/team-id/).
Enter an [app-specific password](https://support.apple.com/en-us/102654)
only at Apple's secure prompt.

To rehearse notarization before merging, run `release.sh` without `--upload` from
the Release PR commit where `Cargo.toml` and `package.json` have the same version.
Use a fresh checkout of the commit to release. Run `pnpm install --frozen-lockfile`
at its root to use the same pinned dependencies as CI. The script compares the
lockfile with the copy in the default pnpm virtual store. Keep the checkout
unchanged until the script exits.
From the repository root in zsh, select the identity by its certificate hash
from the first command. Enter the saved profile name and the absolute path to the
updater private key. Keep the key outside the checkout. The signer asks for its
password before submission and again to sign the update, with three attempts each time.
Press Return for an empty password.

```zsh
security find-identity -v -p codesigning
read 'identity?Developer ID Application hash: ' && read 'profile?Keychain profile: ' && read -r 'key?Updater key path: ' && GATEKEEPER_SIGNING_IDENTITY="$identity" GATEKEEPER_NOTARY_PROFILE="$profile" GATEKEEPER_UPDATER_KEY="$key" packages/app/scripts/release.sh
```

The script uses the same bundle build as CI. It requires a Developer ID signature.
`check-bundle.mjs --signed` verifies signatures and entitlements, checks that no test code is
in the release, starts Claude’s adapter in the service without any Claude, and starts the
hardened service to load SQLite and the PostgreSQL grammar together.
`codesign --verify --strict --deep` must pass on the copy used for submission.
The script displays and logs `syspolicy_check notary-submission` for diagnosis.
Even if that check fails, the script submits the zipped app to
[Apple](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
and staples the ticket to the app. It checks the app with `syspolicy_check distribution`.

After the build and before the first upload, the script checks permission to
control Finder for the disk image layout. This lets programs launched from any
window of that terminal app control Finder and the files it can access. Revoke
the grant after the run in System Settings under Privacy & Security, Automation.
Before the next release, enable Finder there for the same terminal app.
macOS remembers the previous decision and may skip the prompt.
For error `-1743` in Terminal, `tccutil reset AppleEvents com.apple.Terminal` resets
all of Terminal’s automation decisions so macOS can ask again.

The script reopens the compressed image read-only to check the layout and the
stapled copy. It signs the image, submits it separately
and staples its own ticket. Both submissions must be accepted with no reported
issues. Both artifacts must pass `codesign`, `stapler validate` and `spctl`.

The script prints each submission ID before waiting for Apple. If notarization
fails or Apple reports issues, the terminal shows the available summary and issues.
Keep `release.log` and both `*.notary.json` reports in the private run directory
under `.scratch/`. Only use `Gatekeeper.dmg` after the script prints
`Verified`. Compare the Team ID beside `Verified` with the previous release's Team ID.
Keep `Gatekeeper.zip` local. It is the submission to Apple.
The command above prepares the files without uploading them to GitHub.

### Build a disk image for this Mac only

To use the app on the Mac that builds it before notarization is available, run the script
with `--local`. It needs the same clean checkout, Developer ID identity and Finder
permission, but no notary profile or updater key.

```zsh
read 'identity?Developer ID Application hash: ' && GATEKEEPER_SIGNING_IDENTITY="$identity" packages/app/scripts/release.sh --local
```

It builds, signs and checks the app and its disk image as for a release, then stops. It
contacts Apple only for the signature timestamps, builds no plugin files and refuses
`--upload`. The last line is the path of the image,
`Gatekeeper-local-<commit>-not-notarized.dmg`.

macOS requires notarization only for files marked with the `com.apple.quarantine` attribute,
which browsers and AirDrop add. Never share this image: another Mac would block it. The app
uses the same data and Keychain items and checks for updates. Like a
[local install](#run-the-latest-main-before-a-release), it sends no [usage data](USAGE-DATA.md).

### Run the latest main before a release

Maintainers need a clean checkout of `main` and exactly one valid Developer ID Application
identity for Gatekeeper’s team. Use Xcode, `jq` and the [Mac build prerequisites](DEVELOPMENT.md#mac-app)
with the service Node installed through `mise`.
On first use and after reviewing lockfile changes, run `pnpm install --frozen-lockfile` and
`cargo fetch --locked --target aarch64-apple-darwin --manifest-path packages/app/src-tauri/Cargo.toml`.

From the repository root, `pnpm run app:install` builds and signs the checked-out commit,
asks Gatekeeper to quit, replaces it in Applications and reopens it with your connections and history.
It refuses unknown or newer builds and keeps the previous copy if the app or service fails to start.
The app sends no [usage data](USAGE-DATA.md) and still receives published updates.

## PostgreSQL TLS roots

The app and the conformance build use the [bundled root certificates](https://nodejs.org/api/tls.html#tlsrootcertificates)
from the exact Node version in `packages/app/src-tauri/service-node-version`.
On macOS the build verifies the Node signature before exporting them. On every
platform `roots.mjs` checks the version and SHA-256 of the PEM file. When changing
Node, compare the certificates added and removed before changing that digest.
Run the [native TLS test](DEVELOPMENT.md#mac-app) after rebuilding. A custom CA
replaces the embedded roots for that connection.

### Roots a provider publishes

Some providers sign their servers with private roots and publish them. The app ships these files:

| File | Source | Taken on | SHA-256 |
| --- | --- | --- | --- |
| `rds.amazonaws.com.pem` | The [global bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem) that [Amazon documents](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) for RDS and Aurora | 2026-12-25 | `90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b` |
| `supabase.co.pem` and `supabase.com.pem`, the same file twice | The [2021 root](https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt), at the address [Supabase's dashboard](https://github.com/supabase/supabase/blob/master/apps/studio/hooks/custom-content/custom-content.json) gives. [Supabase's CLI](https://github.com/supabase/cli/blob/b42c8917509717ebfa434c47cdb520ad511d306b/apps/cli/src/command-internal/supabase-ca-templates/prod-ca-2021.ts) holds the same certificate. | 2026-12-25 | `700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7` |

They live in `packages/app/src-tauri/roots`, unchanged. Nothing in such a root limits the names it
can sign, so the file name does. It is the only domain the file counts for, and the app adds the file to
the Node roots for a name under that domain alone. `roots.mjs` holds the same SHA-256. The build
stops if a file is changed, missing or not listed there.

Compare each file with the published one before each minor release. Amazon's changes when it opens a
region, or replaces or withdraws a root. If nobody does it, a server signed by a newer root is refused
until the person chooses its CA file, and a withdrawn root stays trusted for names under the domain.
Nothing else changes. Amazon's roots expire from 2061 on.

**Supabase's root expires on 26 April 2031.** Databases and dedicated poolers answer under `supabase.co`,
shared poolers under `supabase.com`. Supabase's CLI also holds a root from 2025, valid until 1 September 2035, in
[the same folder](https://github.com/supabase/cli/tree/develop/apps/cli/src/command-internal/supabase-ca-templates).
The app does not ship that one. It has the same name as the 2021 root and another key, and we know of no
server that uses it. OpenSSL looks for a root by name. When the certificate below it has no authority key
identifier, OpenSSL can pick the wrong root of the two and refuse a good server. So before adding the 2025
root, check that Supabase's intermediate certificate has that identifier. Never take the staging root.

Download the new file from the address above to `new.pem`, then list what was added or removed, here for Amazon:

```bash
fingerprints() (
  file=$(realpath "$1") && dir=$(mktemp -d) && cd "$dir" || exit
  split -p 'BEGIN CERTIFICATE' "$file"
  for cert in x*; do openssl x509 -in "$cert" -noout -subject -fingerprint -sha256 | paste - -; done | sort
)
diff <(fingerprints packages/app/src-tauri/roots/rds.amazonaws.com.pem) <(fingerprints new.pem)
```

Every added root must be a self-signed CA of that provider. Ask why a root disappeared before
removing it, because servers can still use it. Then replace the file, its digest in both places and the date, and
run the Rust suite and the native TLS test. They check that each root loads, is a CA and has a strong enough key.

A new provider takes one file named after its domain and its digest. Check first that nobody but the
provider gives out names under that domain.

## Kev helper

`packages/app/scripts/sign.sh` signs the Kev helper, `GatekeeperKev.app`, built separately (see
[DEVELOPMENT.md](DEVELOPMENT.md#kev-helper)). It signs exactly the Mach-O files that
`packages/app/kev/helper.json` lists under `code`, libraries first, each with an identifier
derived from its path, then the bundle, which signs the launcher. A Developer ID build hardens
every executable and adds three things nothing else in the bundle gets:

- The App Sandbox on the launcher, from `packages/app/kev/helper.entitlements`, with no network,
  JIT, unsigned memory or library validation exception.
- One application group for model files, named after the app that starts the helper and
  prefixed with the team of the signing identity, so no Team ID is stored in the repository.
- A parent launch constraint on every executable: macOS starts it only from code signed as
  that app, with a Developer ID of the same team, so no other program can start a copied launcher
  with another script under this signature (a child of the app itself still can, see SECURITY.md).

The app is the helper's bundle identifier without `.kev`. The release copy,
`dev.trygatekeeper.desktop.kev`, trusts only `dev.trygatekeeper.desktop` and uses the group
`<team>.dev.trygatekeeper.desktop.models`. `kev:build --proof` makes the copy for the proof app:
the same files with `dev.trygatekeeper.proof.kev` in `Info.plist`, so that it trusts only
`dev.trygatekeeper.proof` and has its own group and container. `sign.sh` gives a Developer ID
build of the app the matching group.

An ad hoc helper gets none of these: a sandboxed ad hoc run would create the helper's container
for a signature no release carries, and library validation stops hardened ad hoc code.

After signing, `kev:archive` runs `sign.sh --verify`, then rewrites the inventory for the
signed bundle and writes the ZIP in that order. `kev:check --signed` proves the boundary on
this Mac. Stapling adds a file, so run `kev:archive` again on the stapled bundle before
publishing its ZIP: it verifies that bundle the same way before pinning it.

`packages/app/kev/release.json` names the published helper. It currently holds `null`, so the app
shows Coming soon for the local model. After publishing the ZIP, copy the `pin.json` that
`kev:archive` wrote and add the `url` of the release asset.

The helper keeps Python's extension modules under `Contents/Resources/python`, next to the
packages that load them. `syspolicy_check notary-submission` warns once for each of them that
Resources contains Mach-O files, and exits with a failure status, with no error-level item. The
first notarization of the helper decides: if the notary service refuses the bundle, the whole
Python tree moves into a framework bundle under `Contents/Frameworks`.

## The pipeline

```
  commit (conventional)        release-please                 owner, on their Mac
 ┌────────────────────┐  PR   ┌──────────────────┐  merge  ┌──────────────────────────┐
 │ feat: ...          │ ────► │ Release PR       │ ──────► │ draft release v1.4.0     │
 │ fix: ...           │       │ app version      │         │ tag, no assets           │
 └────────────────────┘       │ + CHANGELOG      │         └────────────┬─────────────┘
                              └──────────────────┘                      │ sign, notarize,
                                                                        │ attach assets
                                                           ┌────────────▼─────────────┐
                                                           │ published latest release │
                                                           │ ──► installed apps update│
                                                           └──────────────────────────┘
```

- **The draft.** Merging the Release PR creates a draft release and its tag
  (`force-tag-creation`), with no assets. Nobody sees a release until a human publishes it.
- **Signing stays on the owner's Mac.** The Developer ID identity and the notarization
  credentials live in the owner's login keychain and never enter the repository or CI. The
  release script signs, notarizes and staples the app and its disk image. With
  `--upload` it attaches the disk image, frozen plugin and signed update to the draft.
- **The updater reads GitHub.** Installed copies read `latest.json` from this repository's
  latest release. A published app release is meant to become the latest release.

## The Beekeeper Studio plugin in app releases

Beekeeper Studio's plugin manager installs Gatekeeper from this repository's latest release
(`GET /repos/Gldywn/gatekeeper/releases/latest`): it takes the `manifest.json` asset, then
`gatekeeper-<version>.zip` with the version that manifest names. So every app release also
carries the frozen plugin 1.3.2: `legacy/beekeeper-plugin/manifest.json` and
`gatekeeper-1.3.2.zip`, built by `scripts/plugin-zip.sh`. The Install button and the entry in
Beekeeper's community registry then keep installing the plugin, and Beekeeper's automatic
update, on by default for a plugin installed from its plugin manager, moves installed 1.3.1
copies to 1.3.2.

CI and `release.sh` run the same packaging script. It checks the frozen file list,
SHA-256 checksums, plugin ID and version, then tests the ZIP and compares its
manifest with the standalone file.

For a release, sign in with GitHub CLI and append `--upload` to the
`packages/app/scripts/release.sh` command above. The script checks that the tag
for the root `package.json` version points to the built commit and that the
release is an empty draft. It uploads the three downloads before either manifest,
with `latest.json` last. It never publishes the draft or replaces assets.

Use **Gatekeeper** as the release title. Include these lines in the release notes.

```markdown
Download the signed and notarized disk image for Apple Silicon Macs running macOS 13.5 or later.

The ZIP file and `manifest.json` are for the Beekeeper Studio plugin. [Plugin setup and troubleshooting](https://github.com/Gldywn/gatekeeper/blob/main/docs/PLUGIN.md)
```

The frozen build never looks up the latest release, so it does not offer app versions as
plugin updates. Until a copy installed from the `v1.3.1` release moves to 1.3.2, its version
indicator shows the app's version as a newer release.

## Updates

- **Where installed copies look.** A Developer ID build reads
  `https://github.com/Gldywn/gatekeeper/releases/latest/download/latest.json` at launch, once
  a day and on Check for Updates…. Ad hoc and proof builds never do.
  Until the latest release includes `latest.json`,
  automatic checks stay silent and a manual check shows **Update failed**.
- **`latest.json`.** It names the `version` and one platform, `darwin-aarch64`, with the
  archive's `url` and the content of its `.sig` file as `signature`. The `url` must start
  with `https://github.com/Gldywn/gatekeeper/releases/download/`: the app fetches nothing else.
- **The archive.** `release.sh` packs only the stapled app, with regular files and folders
  only. It runs `tauri signer sign --app-version <version>` and writes `latest.json`.
  The updater plugin verifies the signature and version offline. The script checks
  the tag URL, then verifies the unpacked app's identifier, team and notarization.
- **The updater key.** `plugins.updater.pubkey` in `packages/app/src-tauri/tauri.conf.json`
  contains the public key for minisign key ID `77B521D79EE0AE8B`. The private key
  never leaves the owner's Mac. Losing it means installed copies never update again and
  people reinstall from the disk image.
- **The Developer ID check.** Before installing, the app requires the new bundle to carry its
  identifier and a Developer ID signature from the team that signed the running app. Sign
  every release with a Developer ID identity of that same team.
- **Rolling back.** The app never installs an older version. To stop a rollout, make
  `latest.json` announce the previous release again: copies that already downloaded the bad
  one drop it at their next check. Then publish a higher version with the fix.

## One-time setup

These need a human with account access. None of them are in the repo.

- [x] **Allow GitHub Actions to create pull requests** (Settings -> Actions -> General), or
      release-please cannot open its Release PR.
- [ ] **Owner's Mac.** A Developer ID Application identity in the login keychain, a
      `notarytool` keychain profile, and the updater signing key. The release script reads the
      identity, profile name and key path from the environment. It never stores them.
- [ ] **Disable `release-plugin`, `publish-server` and `publish-registry`** in the Actions tab
      (each workflow's menu -> Disable workflow). Their files are gone from `main`,
      but a manual run can still pick an older tag, such as `v1.3.1`, whose copy of the
      workflow still can.
- [ ] **npm.** Remove trusted publishing for this repository and `NPM_TOKEN`: nothing uses
      them any more.

## Cutting a release

1. Land conventional commits on `main` (`feat:` bumps the minor, `fix:` the patch,
   `feat!:`/`BREAKING CHANGE` the major).
2. release-please opens or updates the Release PR. Its `ci` run waits for a maintainer's
   approval: approve it. Review the version and the CHANGELOG, and wait for `ci` to pass.
   It must change only `package.json`, `CHANGELOG.md`, `.release-please-manifest.json`, the
   app's `Cargo.toml` and `Cargo.lock` and the two skills' `SKILL.md`, with the same version
   in all of them.
3. For a minor release, compare the [roots a provider publishes](#roots-a-provider-publishes) first.
   Run the macOS workflow on `main` (Actions -> macOS -> Run workflow) and wait until it passes.
   It never starts by itself. If another commit lands on `main`, run it again.
4. Merge the Release PR. release-please creates the draft release and its tag.
5. From that tag on the owner's Mac, run the release script with `--upload`.
   Wait for success. Check that the draft contains `Gatekeeper.dmg`, `gatekeeper-1.3.2.zip`,
   `manifest.json`, `Gatekeeper.app.tar.gz` and `latest.json`.
6. Publish the draft as the latest release, not a prerelease.

If an upload fails, keep the draft unpublished. Delete all its assets and rerun the
script. Keep the draft and its tag.

### Forcing a version when nothing bumped

release-please only bumps on `feat:` and `fix:`. A `docs:`, `ci:` or `chore:` commit lands on
`main` and opens nothing, which is usually what you want.

To force a release anyway, end a commit message with `Release-As: x.y.z` as its **last
paragraph**, in a pull request that changes at least one file outside `landing/` and `legacy/`:

```bash
git commit -m "chore: release 1.4.1" -m "Release-As: 1.4.1"
```

An empty commit does not work: release-please skips commits whose files all sit in an
excluded path, and a commit with no file counts as one of them.

`main` takes squash merges only, and this repo builds the squash message from the branch's
commit messages. release-please reads `Release-As` only in the last paragraph of that squash
message, so put it in a pull request with a single commit, or in the last commit of the
branch, and check that it still ends the squash message before merging. A footer in an
earlier commit ends up mid-message and is ignored, and the PR description does not land.

## At launch

Complete these steps once the first desktop release is available.

1. Deprecate `@gldywn/gatekeeper-mcp-server` on npm with a message that points to the app.
2. Keep the Gatekeeper entry in Beekeeper Studio's community registry,
   `community-plugins.json` in
   [`beekeeper-studio/beekeeper-studio-plugins`](https://github.com/beekeeper-studio/beekeeper-studio-plugins),
   which installs the frozen plugin. Change it only through a pull request to that repository.
3. Set `macReleased` to `true` in [Install.astro](../landing/src/components/Install.astro)
   to enable the Mac download link.
4. When reading Mac signups under `waitlist/`, skip `waitlist/windows/`.

## Landing survey

Once the deployment that removes `POST /api/survey` is live, let pending writes finish.

1. In the private Blob store, list only `survey/v1/` through the last page. Keep only
   aggregate counts. Check the prefix and UUID filename of every object before deleting
   those exact paths in batches. Leave `waitlist/` untouched.
2. Allow a minute for cache propagation, list the prefix again and verify it is empty.
3. Record completion and remove the Vercel Firewall rule for `POST /api/survey`.
