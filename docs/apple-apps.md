# Apple apps

For installation and everyday Mac-controller, Tailscale and iPhone use without
building or signing apps, start with [Get the most out of Clanky](everyday-use.md).
This guide also covers native development and distribution.

Clanky's Apple app is a thin SwiftUI + WKWebView shell around the existing
web client. macOS, iPhone and iPad use the same bundled web UI, API client,
invitation protocol and persistent web storage. There is no separate native
authentication protocol or custom Keychain credential store. The native process
coordinates credential operations between windows; authorization requests and
credential validity still belong to the shared web client and server.
The web UI owns the screen and its navigation: the shell adds no browser toolbar,
Home/Reload buttons or duplicate app heading.
On iPhone/iPad the WebView fills the entire window, in both dimensions,
including behind a Duo's side status area and the home indicator. Its background
follows the web page's color, without separate native-color bands. The shared web
framework protects headers and route content from system overlays; the connection
chooser and conversation composer handle their own safe-area clearance.
The exception is the top edge when the Duo presents a horizontal native
toolbar: SwiftUI places the WebView below that bar so it cannot cover the web
title. Do not add a separate web inset for the toolbar. WebKit handles the
on-screen keyboard without a second SwiftUI resize. Rotation, folding and
window-size changes use native layout constraints
and web safe-area values, not fixed device dimensions. System indicators remain
visible; edge-to-edge backgrounds do not mean placing controls underneath them.
The shared shell follows the keyboard's visual viewport even when a tablet or
unfolded Duo uses its wide layout, keeping the composer above the keyboard and
restoring the full height when it closes.

On iPhone, the shell hides WebKit's previous/next/Done form accessory bar while
keeping the web composer and system keyboard. This requires a runtime override
of an internal WebKit view, not a supported Apple configuration switch. Recheck
text entry, keyboard dismissal and layout when upgrading iOS. If the internal
view or getter is unavailable, the shell logs the failure and leaves the system
behavior unchanged. iPad and macOS do not receive this override.
The override affects every WKWebView in the iPhone app process. Before
distribution, validate physical-device keyboard/accessibility behavior and
assess the workaround for the intended distribution channel; simulator success
does not establish App Store acceptance.

On iOS 27.1, the host also reports public system-reserved regions to the shared
shell. When a top status area occupies only a corner, the web header uses the
free part of that row instead of adding a second row beneath it. Camera and
indicator regions remain clear; ordinary notches and unsupported layouts keep
the normal safe-area fallback. Full-height side regions do not remove the
separate top-bar clearance. Opening the mobile sidebar focuses navigation,
not Search; tapping Search or explicitly requesting search still focuses it.

On iOS 27.1, the native action bar uses the system side bar where available
and moves to the top on the unfolded Duo in portrait. Only while the native
bar is available, it replaces the sidebar header controls and the header action
menu; each screen's primary header action stays visible in the web header
whenever it fits and also remains available in the native Actions menu (collapsing
out of the web header only when constrained width requires it). Standard iPhones
keep the web header and responsive web sidebar.

Keep the global controls directly in the trailing bar in one order: Home,
Sidebar, Settings, Notifications, Quick Chat, Live Voice. Home uses the bundled
app logo. Place page primary and overflow actions (deduplicated by action ID)
in a single trailing `Menu` (`list.bullet` trigger). Use the appearance accent
for action symbols, retaining original artwork and system destructive roles.
When two or more page actions declare `quick: true`, render them at the top of
the `Menu` inside a native SwiftUI `ControlGroup` (preserving `.destructive`
red styling without duplicating them below). Render remaining actions in native
SwiftUI `Section`s with optional `groupLabel` headers on non-destructive
groups, merging items that share a `group` key and keeping remaining destructive
actions headerless and last using SwiftUI's `.destructive` role without
overriding their red tint. Do not create separate capsules. Use semantic labels and SF Symbols (`systemImage`) by default so actions remain
recognizable in the toolbar and menu. Built-in SF Symbols are free, already
supported and tested, and adapt automatically across display scales and Dynamic
Type. Use `templateImageURL` strictly as a last resort when no suitable SF
Symbol exists, and always keep `systemImage` populated as a fallback for older
iOS binaries or asset-load failures.

Custom `templateImageURL` assets must be same-origin bundled monochrome
alpha-mask PNGs (`image/png`, single-color ink on transparent background,
`<= 256 KiB`). Based on measured iOS 27.2 Duo toolbar metrics (`UIScreen.scale = 3.0`,
toolbar SF Symbols `24.7–30.7 pt` and Home logo `28 × 28 pt`; menu SF Symbols
`19.3–23.7 pt`), logical target sizes are `28 × 28 pt` on the toolbar and
`22 × 22 pt` inside the page-actions `Menu`. Export custom template PNGs at
`84 × 84 px` (`28 × 28 pt` at `@3x`; minimum `84 px` longest edge to prevent
blurry upscaling, maximum `512 × 512 px`). `NativeToolbar` validates the
same-origin URL, PNG signature and pixel bounds, then resamples the `CGImage`
with high-quality aspect-fit at the active `@Environment(\.displayScale)` into
`.alwaysTemplate` mode (1:1 on `@3x` toolbar slots, crisp downsampling on `@2x`,
inside `22 × 22 pt` menus, or for supersampled assets) so icons inherit native
accent, active, disabled and `.destructive` tinting.

On macOS, the shell also bridges `window.webappNativeContextMenu` to
AppKit `NSMenu` with SF Symbols, `NSMenuItem.sectionHeader(title:)` group
headers, section separators, and red destructive items for sidebar and file-tree
right-click menus.
Keep global and page-actions toolbar item identities stable across routes so
route changes do not recreate or flash visible system toolbar controls; do not
hide changing toolbar structure inside an ordinary nested view or a route-level
collection.
Actions invoke the same web callbacks; Swift does not implement their
business logic. Native actions use the current published state, so changing a
label or active state does not invalidate a visible control. Native button and
menu views observe the published state directly, so loading indicators and
enabled states do not retain their initial values. Route changes update the
controls and page-actions menu in place without reloading the WebView. Callbacks
from previous routes and actions that are removed, disabled or busy remain
rejected.
Busy actions show a disabled hourglass in their existing slot, not a native
progress view that can introduce a second toolbar across the bottom.
Indicators remain visible. Other layouts keep the web controls.
The composer combines its ordinary bottom spacing with safe-area clearance
using the greater of the two, not their sum.

The Xcode project requires Xcode 27.1+ and targets macOS 14+ and iOS/iPadOS 17+.
Physical-device and Apple Silicon simulator iOS apps can also be cross-compiled
on Linux with Swift 6.4+ and xtool 1.24.0, using an SDK prepared from Xcode 27.1.
Apple Silicon macOS apps can use the same Linux tools and Darwin SDK.
Build tools require Bun and the repository's dependencies; installed apps
do not require Bun, Node, a frontend server installation or a preinstalled
Clanky CLI.

## CI builds for main and releases

The [binary build workflow](../.github/workflows/binary-release.yml) builds the
Mac app and all CLI targets on `ubuntu-24.04` Linux runners during manual
main publication and published releases, excluding the rolling `latest` release
event. Ordinary main merges do not build, sign or publish apps. See the
[manual publication entrypoint](binary-updates.md). Darwin CLI builds
cross-compile with Bun on Ubuntu (`linux-arm64` runs on `ubuntu-24.04-arm`), and
Mac/iOS native apps cross-compile on Ubuntu using Swift, `xtool`, `rcodesign`,
and the private Darwin SDK configured in
`native/Configuration/apple-linux-toolchain.json`. Mac distribution signing,
notarization, stapling, and Sparkle Ed25519 appcast generation all run on Linux
with protected CI credentials. The only remaining macOS runner in CI is the
manual-only `.github/workflows/mesh-e2e-darwin.yml` workflow (`workflow_dispatch`).

The job runs `bun run build:apple:macos:linux`, bundling the standalone
controller and shared web UI. Manual main runs use the Debug
configuration; published versioned releases use Release. Mac archives embed an
increasing native build number and their distribution channel/version. Mac and
CLI builds start independently with one shared version: the release tag without
`v` or the rolling main version. Upload still waits for CLI publication and
rejects a revision or version mismatch against the published `latest` manifest. Before signing
and packaging, both connection-mode bootstraps, frontend metadata, the integrity
manifest, and the thin arm64 Mach-O headers for `Clanky` and `Helpers/clanky`
must match that version and source. Publication rejects a version or
configuration mismatch.

Download `apple-app-macos-arm64` from the workflow run's Actions artifacts. It
contains `Clanky-macos-arm64-notarized.zip`, its `.sha256` file and `build.json`.
Metadata records the source revision/ref, distribution version, target,
configuration, Linux toolchain versions (`xtool`, `swift`, `rcodesign`),
verified signing certificate, team, accepted notarization submission and stapled
ticket. Verify and extract the Mac archive preserving bundle metadata:

```bash
shasum -a 256 -c Clanky-macos-arm64-notarized.zip.sha256
ditto -x -k Clanky-macos-arm64-notarized.zip .
```

Once both Mac and CLI builds succeed, the Mac archive is also attached to the
rolling [`latest` prerelease](https://github.com/pablozaiden/clanky/releases/tag/latest)
for manual main publication and to the exact versioned release for
published-release events, as `Clanky-v<version>-macos-arm64-notarized.zip`
with its `.sha256` file and `Clanky-v<version>-macos-arm64-build.json`.
Download the matching archive and checksum together and verify with
`shasum -a 256 -c <archive>.sha256` before extraction. Metadata identifies the
source revision, release version and archive filename. Main uses the CLI
publisher's exact build version and verifies the published `latest` manifest; publication
shares its lock so rolling cleanup preserves the current Apple assets.
Existing Actions artifacts keep their original names. Historical releases are
not backfilled.

Updater-enabled Mac builds also attach
`Clanky-v<version>-macos-arm64-appcast.xml` and
`Clanky-v<version>-macos-arm64-update.json`. The latter is the completion marker
for an uploaded archive/appcast pair; publication verifies their GitHub asset
digests before the feeds are advertised. Older releases without this metadata
are not offered as native updates.

The Mac app, bundled controller and native dynamic libraries are Developer ID
Application signed with Hardened Runtime and secure timestamps, notarized and
verified before upload.
The app's ticket is stapled and validated before the final ZIP is created.
Normal publication does not build or attach an unsigned iOS app.
Published versioned releases separately archive, sign and upload an iOS build
to TestFlight after Mac and CLI publication succeeds (stable `vX.Y.Z` releases
upload as `APP_STORE_ELIGIBLE` and pre-stage the App Store Connect draft;
prereleases upload as `INTERNAL_ONLY`).
Main and rolling `latest` never upload to TestFlight. For a private device
build, see [Deploy an existing CI build](#deploy-an-existing-ci-build).
Public App Store submission promotes the already-tested TestFlight build via a
separate manual workflow without rebuilding.

### CI signing and notarization

Configure these repository secrets before running either channel:

- `CLANKY_APPLE_DARWIN_SDK_URL`: private read-only HTTPS URL (Azure Storage SAS)
  for the compressed `darwin.artifactbundle` archive verified against the
  SHA-256 recorded in `native/Configuration/apple-linux-toolchain.json`.
- `CLANKY_MACOS_DEVELOPER_ID_CERT_BASE64`: Base64-encoded encrypted PKCS#12
  containing one valid Developer ID Application certificate, its private key
  and the Apple intermediate chain.
- `CLANKY_MACOS_DEVELOPER_ID_CERT_PASSWORD`: exact PKCS#12 password, including
  any leading or trailing whitespace.
- `CLANKY_APPLE_NOTARY_KEY_P8`: private App Store Connect team API key.
- `CLANKY_APPLE_NOTARY_KEY_ID` and `CLANKY_APPLE_NOTARY_ISSUER_ID`: its key and
  issuer identifiers.

Apple must issue the Developer ID Application certificate through an authorized
Developer Program account. Development, Distribution and self-signed
certificates are not substitutes. Use an authorized App Store Connect API key
for notarization; never put private values in tracked configuration or logs.
On Linux CI runners, `scripts/macos-distribution.ts` extracts the PKCS#12 via
OpenSSL (with automatic `-legacy` fallback) into a job-owned `0600` PEM file,
signs bottom-up with `rcodesign` (Hardened Runtime, DER entitlements, Apple
timestamp), submits and verifies all Mach-O CDHashes via Apple's Notary API
(`rcodesign notary-submit` and `notary-log`), staples `.app` bundles with
`rcodesign staple`, and deletes all temporary credentials afterward. When run on
macOS, it continues to use a job-owned Keychain, `codesign`, `notarytool`, and
`stapler`. `scripts/macos-appcast.ts` signs Sparkle 2.x `appcast.xml` files
cross-platform using Ed25519 directly in Bun/Node. Neither flow depends on a
private Mac or login session.
The old `CLANKY_MACOS_SIGNING_CERT_*` secrets are not used by this workflow.
Use an Apple Security-compatible PKCS#12 export (SHA1 MAC and 3DES or modern
AES-256-CBC/PBES2); verify importability before storing the package in CI.

`scripts/macos-distribution.ts --notarize <app-or-binary-paths>` owns both
native-app and standalone-CLI distribution verification. All signed Clanky CLI
executables, including the bundled controller, use the fixed code-signing
identifier `com.clanky.cli` across versions, release channels, filenames and
architectures. Do not derive it from artifact names: macOS privacy permissions
depend on a stable identity. Updating from an older signing identifier may
require approving macOS permissions once for the new identity.

Each CLI Mach-O image carries a content-derived UUIDv8 build UUID rather than
inheriting Bun's runtime UUID. For native macOS Bun AOT builds, `src/build.ts`
assigns that UUIDv8 to a temporary copy of the Bun carrier before AOT
compilation binds the compiled image identity and stamp to `LC_UUID`, and
`scripts/macos-build-uuid.py` verifies and preserves it during signing. For
non-AOT Mach-O executables (such as cross-compiled `darwin-x64`),
`scripts/macos-build-uuid.py` rewrites `LC_UUID` before signing. This per-image
UUID must change with executable content; it is separate from the stable
signing identity. Re-sign immediately after rewriting a build UUID: the UUID
is covered by the code signature. Both signing scripts require Python 3.9+
(standard library only).

Bun executables use only the `allow-jit` runtime entitlement; the native shell
has no runtime exceptions or development entitlements. Its camera/audio-input resource
entitlements preserve the app's existing declared media-capture capabilities;
system permission prompts and the shell's restricted media-capture policy still
apply. Native libraries have no entitlements and inherit the host executable's
permissions, as described in
[Apple's Hardened Runtime guidance](https://developer.apple.com/documentation/security/hardened-runtime).
Native nested Mach-O code is signed before the outer bundle, including Xcode's
Debug/preview dylibs on main. Acceptance must cover every signed executable's
code hash. Missing credentials, Apple rejection, signature/ticket
verification or credential-cleanup failures block the relevant publication;
there is no unsigned or unnotarized fallback.

Both main and versioned releases currently notarize. A `full` run makes two
submissions: one Mac app (including its controller) and one batch containing
both standalone Darwin architectures; a `core` run submits only the standalone
Darwin CLI batch. Apple recommends limiting submissions to 75 per day; manual
main publication and versioned releases consume this budget, but ordinary main
merges do not. See Apple's
[notarization guidance](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow).

### CI internal TestFlight

The existing iOS Bundle ID must have an App Store Connect app record and an
internal testing group with at least one authorized team member and **Enable
automatic distribution** enabled. Configure these additional repository inputs:

- `CLANKY_IOS_DISTRIBUTION_CERT_BASE64`: Apple Security-compatible encrypted
  PKCS12 containing one valid Apple Distribution identity and its intermediate
  chain. Development and Mac Developer ID identities cannot sign this IPA.
- `CLANKY_IOS_DISTRIBUTION_CERT_PASSWORD`: exact PKCS12 password; whitespace is
  significant.
- `CLANKY_IOS_TESTFLIGHT_PROFILE_BASE64`: App Store Connect distribution profile
  for the current iOS Bundle ID/team and certificate, not Ad Hoc/development.
- Repository variable `CLANKY_IOS_TESTFLIGHT_GROUP`: the existing internal group
  name. Manage its members in App Store Connect; adding internal testers does
  not require new credentials or workflow changes.

The job reuses `CLANKY_APPLE_NOTARY_KEY_P8`, `CLANKY_APPLE_NOTARY_KEY_ID` and
`CLANKY_APPLE_NOTARY_ISSUER_ID` as the existing team App Store Connect API key.
A Developer-role key can upload builds; it must actually have access to the app,
group and build APIs. Keep unrelated signing/OTA credentials and profiles intact.

`bun scripts/ios-testflight.ts vX.Y.Z[-prerelease]` owns TestFlight uploads:
it passes the full release version to the canonical bundled-web build without
changing `package.json`. Stable releases (`vX.Y.Z`, non-prerelease) omit
`TFInternalTestingOnly` / `testFlightInternalTestingOnly` so Apple processes
them as `APP_STORE_ELIGIBLE` while still distributing automatically to the
internal TestFlight group. Prereleases (`--prerelease` or `-prerelease` suffix)
remain `INTERNAL_ONLY`. On Linux CI (`ubuntu-24.04`), it builds the Release
arm64 bundle with `build:apple:ios:linux`, embeds the compiled icon assets from
`native/Configuration/ios-assets/` and App Store `DT*` metadata into
`Info.plist`, decodes the provisioning profile with `openssl cms`,
signs with `rcodesign` (producing XML + DER entitlements and an Apple
timestamp), packages `Payload/Clanky.app` into `Clanky.ipa`, and uploads via
App Store Connect's `POST /v1/buildUploads` and `buildUploadFiles` REST API
(committing with an MD5 file checksum). On macOS, it preserves the native
`xcodebuild archive` / `-exportArchive` / `xcrun altool` path. Native marketing
version is the numeric release core; the next major build number comes from
Apple's existing builds for that version. The shared CI concurrency queue
serializes uploads and promotions, including reruns, so the same marketing/build
pair is never deliberately reused.
Xcode's automatic version/build management is disabled.

Both archive and extracted IPA must match the actual iOS Bundle ID, release
version/build, arm64 device platform, exact profile and signing certificate,
and authorized non-development entitlements. Their bundled frontend metadata,
integrity manifest and both connection bootstraps must match the checked-out
source and full release version, including any prerelease suffix. TestFlight
never ships the default development frontend merely because the checked-in
package version has that marker. Neither TestFlight nor App Store builds ship
the obsolete frontend `Settings.bundle`. The exported app declares no
non-exempt encryption: native hashing, client signing and transport use
CryptoKit/Web Crypto/system networking. Reassess this declaration before adding
cryptography not provided by the operating system.

After uploading the IPA, a Linux job waits for Apple and verifies internal
TestFlight readiness for that exact build. Both jobs share one iOS distribution
queue with the App Store promotion workflow. The selected internal group must
still have automatic distribution enabled and at least one tester when the build
is ready. This automatic-only flow does not manually assign build/group
relationships. For stable releases, once internal TestFlight is ready, the job
syncs the release's primary-language What's New to TestFlight
(`betaBuildLocalizations`) and—when `CLANKY_APP_STORE_KEY_*` secrets are
configured and no active App Review blocks it—pre-stages the matching App Store
Connect draft with the verified build attached and automatic release after
approval configured (without submitting for review). Draft pre-staging issues
(such as an active earlier review or missing store media) are reported in the
Actions summary without failing internal TestFlight delivery.
Apple rejection, compliance/credential/signature problems or timeout
fail the job, with no automatic uncertain upload retry or unsigned fallback.
Only a non-secret result goes to the Actions summary; the IPA, temporary signing
keychain, installed job-owned profile and API-key files are removed, not exposed
as public release assets.

### Public iOS App Store promotion

Ordinary published GitHub releases distribute to internal TestFlight and
pre-stage the App Store Connect draft for stable `vX.Y.Z` releases, without
submitting to App Review. The separate, manually triggered **Promote iOS
TestFlight release to App Store** workflow (`ios-app-store.yml`) promotes the
already-uploaded, already-tested TestFlight build for the latest published
stable release (or an explicitly entered `release_tag`) directly to App Review
and enables automatic public release after Apple's approval. It never creates a
GitHub release, rebuilds the IPA, uploads a new build, or bypasses Apple's
review. See [App Review preparation](app-store-review.md) for the privacy-policy
publication, local demonstration, review notes, and remaining readiness gates.

All iOS and macOS builds—including public App Store builds—package the signed
app's bundled frontend and align their UI silently with the connected Clanky
controller's `/api/frontend/*` package when versions differ (see
[Controller frontend alignment](#controller-frontend-alignment)). The obsolete
GitHub Pages frontend updater and `Settings.bundle` channel toggle are removed.

Run the promotion workflow from the default branch once the release's TestFlight
build has finished processing and been validated internally. It resolves the
exact published stable release (`draft == false`, `prerelease == false`,
`vX.Y.Z` tag and commit), shares the `ios-testflight-<repo>` concurrency queue,
and runs `bun scripts/ios-testflight.ts <tag> --promote`. Promotion selects the
highest numeric build number for that marketing version in App Store Connect and
requires Apple's `VALID`, unexpired, `APP_STORE_ELIGIBLE`, OS-only-encryption
state. Builds that are still processing, expired, or uploaded as `INTERNAL_ONLY`
are rejected explicitly.

Configure separate `CLANKY_APP_STORE_KEY_P8`, `CLANKY_APP_STORE_KEY_ID` and
`CLANKY_APP_STORE_ISSUER_ID` secrets for a team App Store Connect key with
App Manager permissions. These do not replace the existing notary/TestFlight
upload credentials. The promotion workflow requires only these App Store Connect
API credentials (no signing certificates, provisioning profile, or Darwin SDK).

The [normal release task](development.md#creating-a-github-release) asks for
customer-facing App Store **What's New** and preserves it in a dedicated section
of that release's notes. Both TestFlight draft pre-staging and App Store
promotion pass the exact selected release's notes as data, not shell code.

During draft pre-staging and promotion, the tooling reuses an editable App Store
draft matching the release number. Prepared copy and media (including any manual
edits made in App Store Connect) are preserved; missing primary-language What's
New is filled from the release's dedicated section. If no matching draft exists
and the only pending iOS version is strictly older and editable
(`PREPARE_FOR_SUBMISSION`, `DEVELOPER_REJECTED`, `REJECTED`, or
`METADATA_REJECTED`), the tooling writes the new release's What's New and
atomically renumbers that record while attaching the new build. Other pending
versions or an active review (including unresolved issues) block submission
(and cause pre-staging during TestFlight upload to skip gracefully).

If there is no draft to reuse, the tooling creates the matching iOS version
using Apple's current-version metadata inheritance, copies copyright unchanged
from the highest iOS version ready for distribution, sets What's New from the
selected release, and attaches the verified build with automatic release after
approval. The first App Store draft must still be prepared manually because
there is no distributed listing to inherit.

Inherited metadata must pass the same preflight as a prepared draft: copyright,
primary-language description/keywords/support URL, release notes for updates,
review details and completed iPhone/iPad screenshots. Missing inherited data or
missing release-specific What's New fails promotion explicitly before creating a
review submission. The tooling does not invent text, upload replacement media,
or change privacy/account/legal information. Review inherited content and update
screenshots or reviewer access in App Store Connect when the shipping behavior
changes. Apple additionally validates exact screenshot specifications, other
locales, privacy, agreements and other submission requirements.

During promotion, the workflow verifies readiness, confirms the verified build
is attached with **automatic release after approval**, and submits only that app
version using the review-submissions API. Existing active iOS review submissions
block it before submission; it never includes unrelated review items. Because
the draft is already pre-staged with the build attached after TestFlight upload,
you can alternatively submit directly from App Store Connect.
The Actions summary records submission, not approval or actual availability.
Apple handles publication after approval; no runner waits for the review.

Uploads and submission mutations are never retried automatically. If a run
fails or its outcome is uncertain, inspect the recorded build/submission in
App Store Connect before rerunning. Existing pending reviews must be resolved
there first. No upload or publication is needed merely to validate the tooling.

The native shell includes `PrivacyInfo.xcprivacy`, declaring its own-container
UserDefaults use with reason `CA92.1`. Xcode includes the shared resource;
Linux builds explicitly package it. The existing iOS resource verifier checks
the exact privacy manifest and confirms that the obsolete `Settings.bundle` and
`ClankyFrontendUpdates` Info.plist key are absent in built, archived, and
exported apps.
Reassess the declaration when native APIs or data handling change.

The same valid Apple Distribution certificate **and private key**, matching
[App Store Connect provisioning profile](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile/)
and app record used for TestFlight support public iOS distribution.
Keep the existing Bundle ID/team; moving to App Store does not itself require
another certificate, profile or app record. An authorized Developer-role team
API key can continue uploading builds.

An [internal-only build](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers)
(used for prereleases) cannot be submitted to external testers or customers.
Stable `vX.Y.Z` releases omit `testFlightInternalTestingOnly=true` /
`TFInternalTestingOnly` at TestFlight upload time so the exact build validated
by internal testers can be promoted via `--promote` without rebuilding; never
invoke `--promote` as a dry run.

[Submitting for App Review](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app)
requires Account Holder, Admin or App Manager permissions. A Developer-role key
is sufficient for upload, not review submission. To automate submission, use
an authorized team API key with App Manager permissions rather than granting
unnecessary Admin access. An authorized user submitting manually through
App Store Connect needs no additional API key.

Before submitting, prepare:

- The [required app/version metadata](https://developer.apple.com/help/app-store-connect/reference/app-information/required-localizable-and-editable-properties),
  supported-device screenshots, description, support URL, age rating and
  content-rights declarations.
- A privacy policy URL and accurate app privacy disclosures. Reassess privacy
  and encryption/export compliance for the actual shipping app; internal
  TestFlight acceptance does not establish public compliance or App Review
  approval.
- Review contact details, instructions and dedicated review access when sign-in
  or an external service is required. Do not provide personal or production
  credentials as review access.
- Pricing, availability and applicable agreements for the selected markets,
  with an active Developer Program membership. The Account Holder must accept
  required legal agreements; paid apps/In-App Purchases also require the
  applicable paid agreement, tax and banking setup.

Upload, Apple processing, App Review submission, approval and public release
are separate steps. Neither a successful GitHub release nor an accepted
TestFlight build guarantees App Store approval or publishes the app publicly.

### Apple credential lifecycle and recovery

Check certificate/profile expiry and API-key authorization before publication.
Renew or replace expired or revoked credentials, and regenerate profiles when
their certificate or authorized app
capabilities change. Update matching CI inputs together without replacing
unrelated Mac Developer ID identities or Ad Hoc/OTA profiles.

Keep a recoverable backup in encrypted storage or an approved secret manager:
signing certificates with their private keys and intermediate chains, exact
PKCS12 passwords, provisioning profiles, App Store Connect API private keys
and their key/issuer identifiers, and the mapping to CI inputs. A public
certificate alone cannot restore a signing identity. Verify recovery with an
isolated temporary keychain and remove temporary credential files afterward.
Keep secret values out of tracked files, logs and public artifacts; local
paths, hosts, account identifiers and backup locations belong only in private
configuration, as described in [local-only information](development.md#local-only-information).

### Version upgrades and maintenance checklist

All Linux Apple build and distribution versions are pinned in
`native/Configuration/apple-linux-toolchain.json` and consumed by
`.devcontainer/install-apple-toolchain.sh` and `scripts/build-apple.ts`. Review
the items below whenever upgrading Apple SDKs, toolchains, icons, or
credentials:

| Component | Source of truth | When to update | Procedure & verification |
| --- | --- | --- | --- |
| **Darwin SDK archive** (`darwin.artifactbundle`) | `apple-linux-toolchain.json` (`darwinSdk`, `iosBuildMetadata`) + secret `CLANKY_APPLE_DARWIN_SDK_URL` | Yearly when Apple raises the minimum Xcode/iOS SDK requirement, or when adopting new Apple OS APIs | Build an `x86_64` `darwin.artifactbundle` from the target Xcode via `xtool sdk build` (note: `ubuntu-24.04` runners require an `x86_64` bundle). Compress it (`tar -czf`), compute its SHA-256, upload to private Azure Storage (`clankybuild` / `apple-build-assets`), update `darwinSdk.version`, `darwinSdk.archive`, `darwinSdk.sha256.amd64`, and `iosBuildMetadata` (`DTCompiler`, `DTXcode`, `DTXcodeBuild`, `BuildMachineOSBuild`) in `apple-linux-toolchain.json`, and update `CLANKY_APPLE_DARWIN_SDK_URL` if the blob name changes. |
| **Swift, `xtool`, and `rcodesign`** | `apple-linux-toolchain.json` (`swift`, `xtool`, `rcodesign`) | When upgrading Swift, adopting newer `xtool` / `rcodesign` releases, or fixing SDK/signing compatibility | Check that the target `xtool` release supports the chosen Swift toolchain and Darwin SDK. Update versions and both `amd64` and `arm64` SHA-256 checksums in `apple-linux-toolchain.json` (plus `swift.releaseKeyFingerprint` if Swift rotates its GPG release key). Test `.devcontainer/install-apple-toolchain.sh --install-sdk`, `bun run build:apple:macos:linux --configuration Release`, `bun run build:apple:ios:linux --configuration Release`, and `bun test tests/e2e/apple-linux-distribution.test.ts`. |
| **Compiled iOS icon assets (`Assets.car`)** | `native/Configuration/ios-assets/` + `apple-linux-toolchain.json` (`iosBuildMetadata`) | Whenever `src/logo.png` or `native/Shared/Assets.xcassets/AppIcon.appiconset` changes | Run `swift scripts/generate-apple-icons.swift` on macOS, compile `AppIcon.appiconset` with `xcrun actool --platform iphoneos --minimum-deployment-target 18.0 --app-icon AppIcon --output-partial-info-plist ...`, copy the generated `Assets.car` and fallback `AppIcon*.png` files into `native/Configuration/ios-assets/`, and update `iosBuildMetadata.sourceAppIconSha256` and `iosBuildMetadata.iconPlist` in `apple-linux-toolchain.json`. `scripts/build-apple.ts` fails Linux iOS builds if `ios-1024.png` diverges from the recorded hash. |
| **Sparkle updater framework** | `native/Configuration/sparkle.json` | When upgrading Sparkle 2.x | Update version and SHA-256 in `sparkle.json`. Verify `scripts/macos-distribution.ts` signs all nested Sparkle binaries/XPCs on Linux (`Versions/Current`, `Autoupdate`, `Updater.app`, `Downloader.xpc`, `Installer.xpc`), verify the notarized `.app` on macOS with `codesign --verify --deep --strict` and `spctl --assess -vv`, and confirm `scripts/macos-appcast.ts` passes `verifyUpdateArchive`. |
| **Private Azure Storage SAS URL** | Secret `CLANKY_APPLE_DARWIN_SDK_URL` (RG/account `clankybuild`, private container `apple-build-assets`) | Before the SAS expiry date or after rotating storage account keys | Keep `allow-blob-public-access: false`, HTTPS-only, and TLS 1.2+. Mint a new read-only (`r`) blob SAS URL via `az storage blob generate-sas`, store it in `CLANKY_APPLE_DARWIN_SDK_URL`, verify an unauthenticated `curl` returns 403/404, and verify an authenticated download matches `darwinSdk.sha256`. |
| **Apple certificates, profiles & API keys** | `CLANKY_MACOS_DEVELOPER_ID_CERT_*`, `CLANKY_IOS_DISTRIBUTION_CERT_*`, `CLANKY_IOS_TESTFLIGHT_PROFILE_BASE64`, `CLANKY_APPLE_NOTARY_KEY_*`, `CLANKY_APP_STORE_KEY_*` | Before certificate/profile expiry, after adding iOS capabilities, or on key rotation | Renew in Apple Developer Portal / App Store Connect, export PKCS#12 with private key + intermediate chain, regenerate the App Store Connect provisioning profile if the certificate or entitlements changed, update GitHub secrets together, and test with `binary-release.yml` (`workflow_dispatch`, `scope=full`) before running TestFlight or App Store publication. |
| **Reusable binary release workflow** | `.github/workflows/binary-release.yml` (`pablozaiden/installer@v0.7.0`) | When upgrading `pablozaiden/installer` | Ensure the pinned tag supports `darwin-*` targets on Linux runners (skipping macOS Keychain setup and forwarding `MACOS_SIGNING_CERTIFICATE_*` secrets to `macos_finalize_command`). |

## Build for Mac

From the repository root:

```bash
bun install --frozen-lockfile
bun run build:apple:macos
open dist/apple/build/Build/Products/Debug/Clanky.app
```

The command builds the existing two-mode static site, the standalone CLI and
the native app. Copy the complete `Clanky.app` anywhere on the same Mac, or to
a compatible Mac of the same architecture. No installer is needed. This build
is ad-hoc signed, not Developer ID signed or notarized; it is a development
artifact, not a Gatekeeper-approved public distribution. It does not publish
a release or change the existing CLI's release/update process.

For iterative Swift work, open `native/Clanky.xcodeproj`, select
**Clanky-macOS**, and run. Regenerate bundled resources after web/CLI changes
with the command above. Xcode fails the build if required resources or the
standalone helper are missing. Generated resources live under `dist/apple/`,
not in the source tree. The build targets the host architecture; it does not
produce a universal Mac controller.
Native commands default to Debug. To build an optimized Mac app explicitly:

```bash
bun run build:apple:macos --configuration Release
open dist/apple/build/Build/Products/Release/Clanky.app
```

`build:apple:ios` and `build:apple:ios:device` also accept
`--configuration Debug|Release`; their outputs use `Debug-` or `Release-`
followed by `iphonesimulator` or `iphoneos`. Configuration selection does not
add distribution signing. Asset-only and Linux cross-build commands retain
their existing behavior and do not accept this native Xcode option.

The embed step rejects an app architecture not supported by the prepared CLI.
Debug Run builds only the active Mac architecture, matching the bundled helper;
Release builds still require a helper supporting every requested architecture.
Replace/rebuild the whole app to update it; running CLI self-update against
the embedded helper would modify the signed bundle and is not an app updater.

### Automatic Mac app updates

Public Mac builds use [Sparkle 2](https://sparkle-project.org/) to replace the
complete app, including its frontend and bundled controller. Install the first
updater-enabled build manually; older app versions cannot acquire an updater
through their web UI or CLI self-update.

**Clanky > Settings...** or **Command-comma** opens Clanky's in-app Settings
in the focused connected window, preserving its remembered category.
**Clanky > Check for Updates...** checks immediately.
**Clanky > Update Settings...** opens a separate native window without a
Command-comma shortcut. It shows the installed distribution version, source revision,
update channel, and automatic-update preferences. The initial channel matches
the downloaded app; a saved **Stable/Latest** selection overrides it. Stable
checks every 24 hours and latest every hour. Automatic checks, downloads and
installation on normal quit are enabled by default and can be disabled.
Development builds do not start the updater.

An immediate installation/restart requires an explicit **Install and Restart**
action in Clanky's app menu/settings or Sparkle's update window. Once an
automatic download is ready, it waits for that action or normal Quit rather
than starting another update cycle. Ordinary downloads do not terminate the app or its
controller. Update-triggered termination uses the same graceful controller,
Tailscale and asset shutdown as ordinary Quit; a failed shutdown cancels
termination rather than replacing a running app. When an update is already
staged for installation, finish it by quitting before changing channels.
An aborted update clears its staged installation state so fresh checks and
channel changes are available again once the update cycle ends.
The update does not replace standalone CLIs, remote controllers, user data or
WebKit sessions.

Changing channels never installs an equal or lower native build number.
Switching from latest to stable may therefore wait for a future stable build,
even when its display version looks newer. All builds from the binary workflow
share a monotonic native sequence derived from its GitHub run number; rerunning
the same run does not create a new native version. Preserve that sequence if
the workflow is replaced or its counter is reset.

Mac Sparkle appcasts update the native app binary and are separate from
controller frontend alignment:

| Channel | Appcast |
| --- | --- |
| Stable | `https://pablozaiden.github.io/clanky/macos/stable/appcast.xml` |
| Latest | `https://pablozaiden.github.io/clanky/macos/latest/appcast.xml` |

Feeds and archive downloads are public HTTPS resources; installed apps need no
GitHub token. The existing Pages deploy assembles both feeds from completed
native publications, independently of frontend build versions. Native asset
publication requests a new Pages deployment after completion. Every Pages
deployment includes and verifies both appcasts; it does not overwrite them with
frontend-only content or regress a published native build number.

Latest deliberately has no archive retention. A new CLI publication may remove
an older Mac ZIP before a cached appcast or in-progress download finishes.
That update fails safely without changing the installed app; check again after
the next Mac publication. Network, signature, installation permission and
controller-shutdown failures are reported rather than treated as success.
Install and run the complete app from a writable location, not inside a ZIP or
read-only disk image. Local controller connections are interrupted when the
user explicitly quits/restarts the app.

#### Sparkle dependency and signing key

`native/Configuration/sparkle.json` pins the Sparkle version, upstream archive
SHA-256, public Ed25519 key and feed base URL. Mac build commands require
`curl`, download and verify that distribution, and prepare the framework and
generated Xcode configuration under `dist/apple/`. Xcode and Linux Mac builds
use the same distribution; iOS does not link Sparkle. Re-run the Mac build
preparation after changing the pin or public configuration.

Configure `CLANKY_SPARKLE_PRIVATE_KEY` as a protected repository secret containing
Sparkle's exported, base64-encoded private seed. This is separate from the
Developer ID and Apple notarization credentials. The app embeds only its public
key. `scripts/macos-appcast.ts` uses Sparkle's `generate_appcast` with deltas
disabled, signs the final notarized ZIP, and verifies its Ed25519 signature
against the configured public key before generating publication metadata.
Feeds are not additionally signed; archive signatures remain mandatory and are
checked before extraction.

Generate/export/import keys using Sparkle's `generate_keys` tool and a dedicated
Keychain account. Keep a verified private export in restricted, offline-backed-up
storage, separate from served files and source checkouts; record machine-specific
locations only in private guidance. Verify recovery by deriving the matching
public key before configuring CI. Never print the seed, include it in command
arguments, commit it, or upload it as an Actions/release artifact.
Restore the existing key when replacing a signing machine. With verification
before extraction enabled, Ed25519 key rotation requires Sparkle's documented
Developer ID signed-DMG recovery path; losing the private seed is not solved
by simply changing the public key in a new ZIP.

### App icons

Both Xcode targets use the checked-in `AppIcon` asset catalog for Clanky's
native app icon, including Finder/Dock on Mac and the iPhone/iPad Home Screen.
These native icons are separate from web favicon and manifest assets.
The Linux iOS build packages the precompiled `Assets.car` and fallback PNGs
checked into `native/Configuration/ios-assets/` and verifies their source hash
against `native/Configuration/apple-linux-toolchain.json`.
After changing `src/logo.png`, regenerate the catalog on macOS with
`swift scripts/generate-apple-icons.swift`, recompile `native/Configuration/ios-assets/`
with `actool` (see [Version upgrades and maintenance checklist](#version-upgrades-and-maintenance-checklist)),
and rebuild the apps. The generator keeps transparent clearance for Mac and
produces an opaque square for iOS, which applies its own icon mask. It does not
sign or launch apps.

### Windows and local controller

**Local Controller > Network Access...** selects **Local Only** (the default),
**Automatic Remote Access (Tailscale)** or **Direct HTTPS**. Remote access is
opt-in and remembered; merely installing Tailscale does not publish Clanky.
Apply explicitly restarts a running controller and warns about interrupted
connections. The existing asset listener remains local and is not another
controller.

Automatic access discovers the installed Tailscale CLI, connected node and
HTTPS hostname. Clanky configures its own controller's canonical public URL
and publishes the loopback HTTP backend through Tailscale Serve on HTTPS port
443. Tailscale supplies the publicly trusted certificate; no Clanky certificate
or browser trust installation is needed. The native client uses that canonical
HTTPS origin for authorization and API requests, while startup health checks
use the separate loopback endpoint. Consequently, this connection mode needs
Tailscale; choose Local Only to work without it.

Install and sign in to Tailscale separately. If Serve/HTTPS needs tailnet
consent, **Finish Tailscale Setup...** opens Tailscale's approval page and Clanky
continues once it is enabled. Initial owner setup prompts for a password
locally before publication. Existing owners first add a password in Account
Settings while using Local Only. Passkeys remain preferred on the resulting
hostname; a localhost passkey cannot sign in to its different Tailscale RP.
Tailscale identity headers never substitute for Clanky authentication.
The loopback-only backend trusts only Serve's overwritten protocol header for
Mesh transport checks, not client-supplied forwarded prefixes.

The menu shows publication status and **Copy Remote Link**, enabled only after
the public HTTPS health check succeeds. Disconnections make remote access
unavailable without exposing another listener or silently restarting work.
Use the copied URL as the API address in the iPhone app or
[static browser client](static-client.md). The controller keeps its API-only
mode with authentication pages; the full Mac frontend remains bundled locally.
The same hostname reconnects automatically; a hostname change while running
requires applying Network Access again. An occupied Serve port is reported
without replacing existing routes. Clanky never enables Funnel, resets Serve
globally, stops Tailscale or changes tailnet policy.

An owned foreground Serve session lasts only with the app/controller. Its
separate lifetime observer removes the publication when the controller exits
or the app is forcibly terminated; normal Stop/Quit waits for unpublication
before stopping the backend. Logs are `app-controller.log` and
`app-tailscale.log` in the private controller directory below.

Direct HTTPS optionally switches the same controller listener to HTTPS at a
fixed LAN/Tailscale IP or network hostname on port `49372`. It binds all
interfaces and requires explicit browser certificate trust. Local Only remains
loopback HTTP with no certificate setup. Explicit Direct HTTPS settings are
not replaced simply because Tailscale becomes available.
Switching modes updates an automatically managed Mesh endpoint to the new
HTTPS origin, or clears it for Local Only. An explicitly configured Mesh
endpoint is preserved, including when it matches the previous managed address.

**Initialize Owner Password...** uses the bundled local CLI and private stdin
to create the first owner only. Existing accounts create/change their password
through authenticated Account settings before enabling managed access.
**Export Controller Certificate...** saves the public PEM, never the private
key. The TLS identity is durable in the controller's private data directory;
CLI rotation/recovery is described in the
[deployment guide](deployment.md#optional-controller-managed-https).

The Mac app loads its own known certificate for scoped native health and
WebView HTTPS trust challenges; unrelated origins retain normal OS validation.
External Safari/system-browser authorization does not inherit that trust:
install the exported certificate explicitly for that browser. iPhone/iPad
pairing/pinning is unchanged and is not supplied automatically by Mac trust.
Endpoint changes update the existing asset bootstrap and reload only pages
connected to the local controller, not unrelated remote windows.

**File > New Window** (`Cmd+N`) opens another native window. The window has no
extra title or navigation toolbar; the standard macOS window controls remain.
Windows share ordinary WebKit website data, just as browser tabs do. There
is no new native profile system. An invited pairing still supports only one
owning document at a time; close its other window before reconnecting.

The macOS menu bar's **Local Controller > Start Local Controller** starts the
bundled existing CLI with `serve --api-only true`, then connects the API client
to it after its health check succeeds. **Connect to Local Controller** connects
the active window to the running controller. Commands require an active Clanky window and are disabled
while the controller starts or stops. It is optional and stays off on a fresh
installation. Local mode always uses the app-owned controller's current endpoint,
not a previously selected API server, including after signing out or changing
Network Access. **Change server** opens the separate API connection mode; its
saved server and session remain independent of local mode.
A successful **Start Local Controller** is remembered: the next
app launch starts it automatically after the bundled UI is ready. Opening
another window or returning to the app does not start another process.
The first window waits for remembered controller startup to finish before
loading a connection page. When the app-owned controller is ready, each new
window connects to it by default, instead of restoring another connection mode.
This does not redirect an already-open window after you choose a remote API,
collaboration or the connection chooser. If the controller is off or fails to
start, windows retain the saved mode/chooser behavior and startup errors remain
visible.
Automatic startup uses the same health check and visible errors as manual
startup, without adopting an unrelated controller or repeatedly retrying.
An owned process that failed its startup health check still offers **Stop Local
Controller**, including after an interrupted or timed-out shutdown. **Connect**
is available only after a successful health check, and is disabled once shutdown
starts.
All windows share this one app-owned controller. Its executable is
`Clanky.app/Contents/Helpers/clanky`, separate from the native app executable.
It can also be used as the regular Clanky CLI from Terminal.

The local controller binds to `127.0.0.1:49372`; its browser/API address is
`http://localhost:49372`. Its data and logs are under:

```text
~/Library/Application Support/<app-bundle-identifier>/Controller/
```

The default identifier is `com.clanky.app`. The app does not import, modify or
stop a separately installed controller or `~/.clanky`. Controller child
processes do not inherit `CLANKY_` overrides from the environment that launched
the app. Startup/exit errors identify the app-controller log. A port already
in use fails visibly rather than attaching to an unrelated controller.

**Stop Local Controller** stops the app-owned process and disables automatic
startup; connected local windows then lose their API connection. Quitting the
app requests normal CLI shutdown and waits for cleanup, but preserves the
saved startup choice. If shutdown does not finish, quitting is cancelled and
an error remains visible; the app does not silently abandon its controller.
The app continues observing that process after an interrupted or timed-out
shutdown. If it exits later, the controller state and log handle are finalized
and starting it again becomes available.
Closing a window is not quitting the app. A forced OS termination cannot run
normal GUI cleanup; an active Tailscale lifetime observer still withdraws its
owned publication and requests controller shutdown. Local-only controllers
have no such publication observer.

Bundling Clanky removes the need to install its runtime, not the workspace's
own tools. Local Git/provider execution still requires the tools,
authentication and execution-host configuration described in
[harness adapters](harnesses.md). Remote hosts retain their existing
requirements. The app does not install agents, Git, Docker or the Dev Containers CLI.

### Build on Linux; sign and package on a Mac

With the same Swift/xtool tools and private Darwin SDK used by the
[iOS Linux workflow](#compile-on-linux-simulate-or-sign-and-install-on-a-mac):

```bash
bun run build:apple:macos:linux
```

The output is `dist/apple/macos-linux/Clanky.app`, containing the arm64 Swift
shell, bundled web UI, native icon and arm64 standalone controller. It targets
macOS 14+ and Apple Silicon, not Intel or a universal app. Identity, versions,
language mode and deployment target come from the authoritative Xcode settings.
The installed app requires neither Bun nor a separate CLI installation.

Successful cross-compilation does not establish runtime compatibility;
validate the app on a compatible Mac.

[`scripts/macos-app.py`](../scripts/macos-app.py), exposed as `bun run macos:app`,
provides the artifact-only signing workflow. It requires Python 3.9+ standard
library, the Linux build tools and the Mac's existing signing tools. Keep
environment values in a private parameter JSON outside the checkout, using
[`macos-app.example.json`](../scripts/macos-app.example.json) as its shape.
All configured paths must be absolute and traversal-free; symlink checks run
only on their owning host. The artifact directory belongs to Linux; the remote
artifact directory and Xcode directory belong to the Mac.
Select an existing, currently usable code-signing identity; account setup,
certificate creation and keychain permission remain explicit user/OS gates.
This private workflow does not promise Developer ID distribution or notarization.

From a clean source revision, choose a fresh direct child of the configured
Linux `artifactDirectory` as `RUN`:

```bash
bun run macos:app requests --config "$PARAMETERS" --work "$RUN" --stage preflight
bun run macos:app prepare --config "$PARAMETERS" --work "$RUN"
bun run macos:app requests --config "$PARAMETERS" --work "$RUN" --stage sign
bun run macos:app requests --config "$PARAMETERS" --work "$RUN" --stage download
bun run macos:app verify --config "$PARAMETERS" --work "$RUN"
```

Each `requests` invocation generates an ordered `steps` array and the exact
operations to describe before executing through the authenticated
[native file transport](control-chats.md#what-the-agent-can-do). Complete every
stage, including its receipt download, before proceeding. Stop on failure,
pending confirmation or uncertain outcome; do not replay a mutation.
`requests --stage status` generates a fresh inspection receipt after an
interruption without repeating signing. Frozen parameters, driver and UUID-helper
bytes cannot change within a run.

Only the driver, UUID helper, private parameters and built artifacts go to the
Mac, never Swift sources, a Clanky checkout or Bun dependencies. Use
`bun run macos:app --help` for the current options. Receipts and verified
artifacts remain in the private run directories; the driver does not install,
launch or delete applications.

Extract the complete ZIP and copy the app to the intended Mac location.
Keep the same app identity and replace the whole bundle to preserve existing
preferences and WebKit data; do not uninstall or modify the embedded controller
in place. This workflow does not start the controller, change the iOS installer,
create a download service, publish a release or implement automatic updates.
Gatekeeper may still reject a privately signed, unnotarized download.
`verified.json` confirms artifact delivery, not launch, UI behavior or notarization.
Validate execution separately on a compatible Mac using isolated app data.

## iPhone and iPad development

The iOS target contains only the client shell and web assets. It does not
include the CLI/controller, spawn subprocesses or execute workspace work
locally.

Prepare assets and open the project:

```bash
bun run build:apple:assets
open native/Clanky.xcodeproj
```

Select **Clanky-iOS**, then:

1. Add your Apple account in **Xcode > Settings > Accounts**.
2. In the iOS target's **Signing & Capabilities**, select your **Personal Team**
   and a unique bundle identifier. Keep automatic signing enabled.
3. Connect and select your iPhone/iPad, enable Developer Mode if requested,
   and run from Xcode. Trust the development identity on the device if prompted.

No paid capabilities, App Groups, iCloud, push or Associated Domains are
required. A free Personal Team is suitable for development, not App Store,
TestFlight or unrestricted distribution. Free provisioning normally expires
after seven days, after which the app needs signing/installing again through
Xcode; Apple's device/app limits also apply.

Build an unsigned simulator app without an Apple account:

```bash
bun run build:apple:ios
```

The output is
`dist/apple/build/Build/Products/Debug-iphonesimulator/Clanky.app`.
It is a simulator artifact, not an IPA installable on a physical device.
Running it requires a compatible installed CoreSimulator runtime; having
the SDK alone is sufficient to compile, not to launch a device.
In Xcode, select **Clanky-iOS**, an installed iPhone/iPad simulator, and Run.
The simulator and Mac app share the host's loopback network. Each installation
chooses its own available asset port on first startup and keeps it afterward
(falling back to a new port only if the saved port is unavailable), so Mac and
simulated clients can run together. Physical devices have their own loopback
network.

For an unsigned physical-device build on a Mac instead of the simulator:

```bash
bun run build:apple:ios:device
```

The output is `dist/apple/build/Build/Products/Debug-iphoneos/Clanky.app`.
It targets arm64 iPhones/iPads and explicitly disables signing; it still needs
the appropriate signing/provisioning and packaging before installation.
The existing `build:apple:ios` simulator command is unchanged.

### Compile on Linux; simulate or sign and install on a Mac

The Linux workflow compiles both the web UI and the Swift shell. It does not
need an Apple account or signing key on Linux. It preserves the Xcode workflow
and reuses its shared Swift sources, Debug iOS settings, permissions and icon
artwork; generated SwiftPM/xtool configuration and build output stay under
`dist/apple/`. The executable records the installed SDK version separately from
the minimum iOS version, preserving iOS's linked-SDK behavior.

Keep application builds and repository validation on Linux for this workflow.
Transfer only the complete built app and its checksum to the Mac for simulation,
visual checks, signing, packaging and installation. The signing Mac does not
need a Clanky checkout, Bun or application dependencies; their absence is
expected, not a reason to relocate compilation or install the build toolchain
there. Choose the separate native Xcode development workflow explicitly rather
than silently switching to it.

The default Ubuntu 24.04 devcontainer installs Swift 6.4.2, xtool 1.24.0 and
their Linux build dependencies for amd64 or arm64. Existing containers can run
`bash .devcontainer/install-prerequisites.sh` to install the same tools.
The installer verifies Swift's official archive signature against a keyring
containing only the pinned Swift release key and its subkeys, and verifies
xtool's release checksum. It unpacks xtool without requiring FUSE and exposes
the tools on PATH.
Repeated setup reuses the versioned installations and does not remove SDKs.

Outside the devcontainer, install Swift 6.4+ and xtool using the
[xtool Linux guide](https://github.com/xtool-org/xtool/blob/main/Documentation/xtool.docc/Installation-Linux.md).
The licensed Apple SDK is separate from the public tools: it is not included in
the devcontainer or committed to Git. Install it as the Linux user that will
run builds, and restore it from a private archive after rebuilding a container
unless its SDK storage is persisted.
For unsigned builds, install the SDK without running `xtool setup` or logging
into Apple through xtool.

A Mac is not required to prepare the SDK. Download Xcode 27.1+ from
[Apple's authenticated download page](https://developer.apple.com/download/all/?q=Xcode)
through your browser and accept its license, then supply the private archive
directly on Linux:

```bash
xtool sdk install --slim /path/to/Xcode.xip
xtool sdk status
swift sdk list
```

Slim SDKs use less space but must be reinstalled rather than updated in place.
An existing Mac Xcode installation can also supply the SDK without another
authenticated download. With xtool available on the Mac, prepare an SDK for
your Linux build architecture (`x86_64` or `arm64`).
For a downloaded macOS `xtool.app`, use its
`Contents/Resources/bin/xtool` CLI launcher, not the GUI executable under
`Contents/MacOS/`.
Replace the paths and architecture placeholder below:

```bash
XCODE_APP="/path/to/Xcode.app"
SDK_OUTPUT="/path/to/sdk-output"
mkdir -p "$SDK_OUTPUT"
xtool sdk build "$XCODE_APP" "$SDK_OUTPUT" --arch "<linux-architecture>"
COPYFILE_DISABLE=1 tar -czf /path/to/darwin.xtoolsdk.tar.gz \
  -C "$SDK_OUTPUT" darwin.xtoolsdk
```

Transfer the archive privately to Linux and verify its checksum.
Do not publish the SDK or commit it to Git.
`COPYFILE_DISABLE=1` avoids macOS AppleDouble metadata, which otherwise appears
as invalid extra platforms to the Linux build system.

On Linux, extract and install that SDK, then build from the repository root:

```bash
tar --exclude='._*' -xzf /path/to/darwin.xtoolsdk.tar.gz -C /path/to/sdk-directory
xtool sdk install /path/to/sdk-directory/darwin.xtoolsdk
bun install --frozen-lockfile
bun run build:apple:ios:linux
```

The output is `dist/apple/ios-linux/xtool/Clanky.app`, an arm64 physical-device
app, not a simulator build. It still needs development signing and provisioning;
an unsigned build is not installable merely by downloading it on the phone.
Copy the whole app to the signing Mac, preserving its contents and verifying
the transfer checksum. Keep the same Apple team and app identity for updates.

To build for an Apple Silicon iOS simulator instead, use the same Linux
toolchain and the SDK's iPhoneSimulator platform:

```bash
bun run build:apple:ios:simulator:linux
```

The output is `dist/apple/ios-simulator-linux/xtool/Clanky.app`. This is an
arm64 `IOS_SIMULATOR` artifact, distinct from the physical-device app even
though both executables use arm64. Transfer the complete app privately and
verify its checksum before installing it on the simulation Mac.

#### Container builds

An existing Linux Swift/xtool installation can be reused in a container.
First install the repository's locked dependencies and run
`bun run build && bun run test` on the source host. Use a Swift 6.4+ image and
Linux Bun/xtool binaries matching the container's architecture.

Set `PROJECT` to the checkout, `XTOOL_ROOT` to the complete xtool installation
containing `tools/bin/xtool`, `SDK_HOME` to the home containing the installed
Darwin SDK, and `SWIFT_IMAGE` to the selected image. Adjust the installation
layout if necessary; preserve any relative CLI dependencies when mounting it.
Then build the simulator app:

```bash
set -euo pipefail
BUN_BINARY="$(command -v bun)"
docker run --rm \
  -v "$PROJECT:/project" \
  -v "$XTOOL_ROOT:/experiment" \
  -v "$SDK_HOME:/root" \
  -v "$BUN_BINARY:/usr/local/bin/bun:ro" \
  -e "GITHUB_SHA=$(git -C "$PROJECT" rev-parse HEAD)" \
  "$SWIFT_IMAGE" /bin/bash -lc '
    set -eu
    export PATH="/experiment/tools/bin:/usr/local/bin:$PATH"
    cd /project
    bun run build:apple:ios:simulator:linux
  '
```

Use `bun run build:apple:ios:linux` in the same container for the physical-device
artifact. Writable project/SDK-home mounts let build output and compiler caches
persist without installing build dependencies on the signing Mac. Pass the
source revision explicitly when a worktree's Git metadata lives outside the
mounted checkout. Record uncommitted source changes too: a commit ID alone does
not identify a dirty build.

#### Transfer built bundles

Archive the complete `.app`, preserving its executable permissions and resource
layout. Keep simulator and physical-device artifacts separate. For example,
on Linux after a simulator build:

```bash
set -euo pipefail
REV="$(git rev-parse --short=12 HEAD)"
BUILD="$(date -u +%Y%m%dT%H%M%SZ)"
ARTIFACT_DIR="$HOME/.cache/clanky/apple-artifacts"
mkdir -p "$ARTIFACT_DIR"
ARCHIVE="$ARTIFACT_DIR/Clanky-simulator-$REV-$BUILD.tar.gz"
tar -czf "$ARCHIVE" -C dist/apple/ios-simulator-linux/xtool Clanky.app
sha256sum "$ARCHIVE" | awk '{print $1}' > "$ARCHIVE.sha256"
git diff --binary HEAD > "$ARTIFACT_DIR/source-$REV-$BUILD.patch"
```

For a physical build, archive `dist/apple/ios-linux/xtool/Clanky.app` with a
distinct device-artifact name. Keep source patches and other local-only metadata
private; transfer only the intended app archive and its checksum.

For registered Clanky hosts, use authenticated native binary-file operations:
`bodyFile` supplies streamed raw archive bytes and `responseFile` receives
downloads on the originating execution host. See the canonical
[native file transport](control-chats.md#what-the-agent-can-do). The private
OTA tooling below generates the exact transfer and execution requests; discover
their live schemas before executing them. The file explorer remains an option
for human transfers. Do not encode binaries in JSON, extract CLI credentials
or invent an API-key bridge. A different transport requires its own approval.

Verify against the trusted source digest before extraction on the Mac. Use a
fresh destination instead of partially overwriting an old bundle:

```bash
set -euo pipefail
ARCHIVE="/path/to/received-app.tar.gz"
DEST="/path/to/new-artifact-directory"
EXPECTED_SHA256="<trusted-source-sha256>"
ACTUAL_SHA256="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  printf 'App archive checksum mismatch\n' >&2
  exit 1
fi
if [ -e "$DEST" ] || [ -L "$DEST" ]; then
  printf 'Artifact destination already exists\n' >&2
  exit 1
fi
mkdir -p "$DEST"
tar -xzf "$ARCHIVE" -C "$DEST"
test -d "$DEST/Clanky.app"
```

The trusted archive should contain only the intended `Clanky.app` tree.
Native signing changes the Mac copy; do not compare its post-signing bytes to
the original unsigned Linux bundle and mistake that change for transfer damage.

#### Run and inspect the simulator

That Mac or macOS VM needs only Xcode 27.1+ and a compatible installed iOS
CoreSimulator runtime, not a Clanky checkout, Bun or its dependencies.
Complete Xcode's first-launch setup and install the desired iOS runtime;
the SDK alone does not include a runnable simulator. License acceptance and
any administrator prompts remain the user's responsibility. Xcode can live
in a user-owned location; set `DEVELOPER_DIR` to the selected app's
`Contents/Developer` instead of changing the system selection.
Check that the intended model can actually be created with the installed
runtime; appearing in `simctl list devicetypes` alone does not establish
compatibility. Select a compatible runtime for the intended model; do not
substitute a different model to claim its layouts were validated or edit
Apple's compatibility metadata.

No Apple Developer account is required for simulation. Use the installed
Xcode's Developer directory, list the available device types/runtimes and
create or select the intended simulator. Boot it once if it is shut down.
The Linux simulator bundle is unsigned: apply a native ad-hoc signature to
the transferred Mac copy before installing. This does not use an Apple
development identity or make the physical-device artifact installable.

```bash
export DEVELOPER_DIR="/path/to/Xcode.app/Contents/Developer"
xcrun simctl list devicetypes
xcrun simctl list runtimes
xcrun simctl list devices available
codesign --force --sign - --timestamp=none /path/to/simulator/Clanky.app
codesign --verify --strict --verbose=2 /path/to/simulator/Clanky.app
xcrun simctl bootstatus "<simulator-identifier>" -b
xcrun simctl install "<simulator-identifier>" /path/to/simulator/Clanky.app
xcrun simctl launch --terminate-running-process "<simulator-identifier>" com.clanky.app
open "${DEVELOPER_DIR%/Developer}/Applications/DeviceHub.app"
```

For a new simulator, select its device type and runtime from the available
lists, create it once and boot the returned identifier:

```bash
xcrun simctl create "<simulator-name>" \
  "<device-type-identifier>" \
  "<runtime-identifier>"
xcrun simctl boot "<simulator-identifier>"
```

Do not recreate or erase the device to install subsequent builds.

In current Xcode, **Xcode > Open Developer Tool > Device Hub** opens the
interactive device canvas; the legacy `Simulator.app` path is not required.
For a foldable simulator, use its pose controls to inspect the intended
layouts. See [Apple's Device Hub interaction guide](https://developer.apple.com/documentation/xcode/interacting-with-your-app-in-device-hub).

Some simulators have multiple displays. Use
`xcrun simctl io "<simulator-identifier>" enumerate`
to inspect their IDs and powered state, then select a display explicitly:

```bash
xcrun simctl io "<simulator-identifier>" screenshot --type=png \
  --display="<screen-identifier>" /path/to/simulator.png
```

Change the pose before reviewing the other display. A screenshot of an inactive
display can be black; capturing both IDs without unfolding is not validation
of both layouts.

Retrieve or preview PNGs through the authenticated file explorer or an approved
transfer. A successful launch/process ID is not visual validation. Record which
device, pose and display were actually reviewed; if capture/review is unavailable,
state that limitation instead of claiming the layout passed.

Keep the chosen simulator and install later builds on that same device to
preserve its app data. A physical iPhone cannot install this simulator artifact.

For manual recording automation, `scripts/ios-simulator-ui.py` inspects Device
Hub's accessibility tree and supplies guarded presses, clicks and keyboard input
using macOS frameworks and Python's standard library. Run its `--help` on the
Mac; it requires existing Accessibility/input-event permissions and never grants
them. Inspection writes a new JSON file; presses require the inspected path and
current label, and coordinate clicks stay inside Device Hub windows. Select and
verify an isolated recording device before sending input. Typing sends individual
printable ASCII keystrokes and expects a US keyboard layout in the simulator.
Wait for focus and keyboard transitions before typing. Click controls once;
a follow-up Return can activate a replacement action.
Long terminal input has been unreliable in manual capture; use short commands
and verify the line before submitting.
Use `type --stdin` with private piped input for credentials, never command
arguments. Capture the selected simulator display with `simctl`, not the Mac
desktop, and keep original footage and edit artifacts private unless publication
is separately authorized.

Native signing still requires the account, certificate and provisioning
requirements below. A private-NAT VM does not automatically discover a real
iPhone on the host's Wi-Fi: use a reachable paired Mac for network deployment
rather than assuming simulation or signing establishes physical-device
connectivity.

For wireless installation:

1. Put the Mac and iPhone on the same local network. In Xcode, open
   **Manage Devices > Device Hub**. On iOS/iPadOS 27+, use
   **Add Device > Pair Nearby Device** for initial wireless pairing. Older
   versions need a cable for the first pairing. Enable Developer Mode and
   accept the trust/pairing prompts on the phone. For subsequent Wi-Fi runs,
   Apple requires a compatible network with IPv6 enabled; a routed VPN alone
   is not a substitute for local device discovery. See
   [Apple's pairing guide](https://developer.apple.com/documentation/xcode/managing-your-simulated-and-physical-devices-in-device-hub).
2. Set up native development signing in Xcode on the Mac: add your Apple
   account, select its team for **Clanky-iOS**, and use automatic provisioning
   for the intended phone and a unique bundle identifier. An **Apple
   Development** certificate with its private key and a valid device development
   profile must be available before signing can proceed. A free Personal Team
   is sufficient. Keep the keys on the Mac; no Apple login is needed on Linux.
3. Use Apple's `codesign` to sign the existing Linux-built app. First verify
   that the profile is unexpired, authorizes this phone and signing certificate,
   and matches the app's bundle identifier. Embed it as
   `Clanky.app/embedded.mobileprovision` and prepare development entitlements
   permitted by that profile. The application/team identifiers must match;
   do not copy wildcard entitlements unchanged or silently change the app ID.
4. Verify the signature, then use Apple's `devicectl` installer. Neither step
   recompiles the app or depends on xtool finding the phone.

#### Physical signing and installation gates

Before using the commands below, check the intended Mac's currently usable
development identities with `security find-identity -v -p codesigning`.
An ad-hoc simulator signature is not an Apple Development identity.
Decode a selected profile locally with
`security cms -D -i /path/to/profile.mobileprovision` and verify its expiration,
provisioned device, developer certificate and authorized application identifier.
Keep decoded account/device details in private local storage, not shared guides.

Prepare entitlements from the matching provisioning configuration. App identifier
prefixes, team identifiers, keychain groups and development permissions must
match what the profile authorizes; do not assume every prefix equals the team
ID or copy wildcard entitlements unchanged. If the selected team cannot use the
current bundle ID, obtain approval to change it and rebuild from the authoritative
project settings instead of silently patching the signed bundle.
Confirm that the artifact is the physical-device build, not the simulator build.

Account setup, certificate/profile creation, keychain access, pairing and actual
phone installation require fresh user approval where applicable. Use private
OS prompts for account passwords and keychain unlocks; never put them in command
arguments or note files. Check current device connectivity again immediately
before installation; being on a reachable LAN alone does not prove pairing.

With the matching profile and entitlements already prepared:

```bash
cp /path/to/profile.mobileprovision /path/to/Clanky.app/embedded.mobileprovision
codesign --force --sign "<Apple Development identity>" \
  --entitlements /path/to/Entitlements.plist /path/to/Clanky.app
codesign --verify --strict --verbose=2 /path/to/Clanky.app
xcrun devicectl list devices
xcrun devicectl device install app --device "<device-identifier>" /path/to/Clanky.app
```

These commands normally run as the Mac's ordinary user, without `sudo`.
Administrative privileges cannot replace a missing Apple signing identity or
profile. A locked signing keychain may still require the user's interaction.
On an artifact-only signing host, Xcode's Accounts settings can create the
development certificate, but a matching provisioning profile is still required.
Automatic provisioning requires an Xcode project with the intended bundle
identifier; it can be a separate minimal signing-only project, rather than a
Clanky checkout or a Mac-side Clanky build. Keep the actual Linux-built app's
identifier and entitlements aligned with that profile.
Account/team setup can be performed through remote desktop; being physically
at the Mac is not required, but credentials, two-factor codes and private keys
must not be sent to an agent. Open Clanky on the phone after installation
succeeds.

xtool is optional for Mac signing/deployment. Its device discovery is separate
from Apple's CoreDevice: a phone paired and connected in `devicectl` can still
be absent from `xtool devices --network --no-wait`. Do not wait indefinitely in
`xtool install --network` when its discovery list is empty; use the native
signing/installation route above.

Neither a successful cross-build nor a visible simulator proves physical-device
installation. Missing development signing, an unpaired phone or unavailable
network discovery must be resolved before claiming deployment. Free-account
expiry and app/device limits still apply. In the installed app, connect to the
existing Clanky API's reachable HTTPS address, not the build Mac's loopback
address.

## Scripted private iOS OTA builds

The complete repeatable implementation is
[`scripts/ios-ota.py`](../scripts/ios-ota.py), exposed as `bun run ios:ota`.
It uses Python 3.9+ standard library plus the existing Linux build tools and
macOS signing tools. Only this standalone driver, parameter JSON and built
artifacts go to the Mac, never the application checkout or Bun dependencies.
Keep environment values in a private parameter file outside the repository,
using [`ios-ota.example.json`](../scripts/ios-ota.example.json) as the shape.
Workspace custom instructions or
[local-only configuration](development.md#local-only-information) supplies its
location. It contains values only, not commands or copies of this implementation.

This is private Ad Hoc distribution using the existing app identity, profile,
signing key and trusted root. Account/profile creation, licensed SDK access,
keychain permission and phone pairing remain explicit user/OS prerequisites.
Ordinary updates must not replace signing material or the trust root.

From a clean source revision, choose a fresh direct child of the configured
Linux `artifactDirectory` as `RUN`. These are script entrypoints, not commands
to reconstruct on the signing host:

```bash
bun run ios:ota requests --config "$PARAMETERS" --work "$RUN" --stage preflight
bun run ios:ota prepare --config "$PARAMETERS" --work "$RUN"
bun run ios:ota requests --config "$PARAMETERS" --work "$RUN" --stage sign
bun run ios:ota requests --config "$PARAMETERS" --work "$RUN" --stage publish
bun run ios:ota verify --config "$PARAMETERS" --work "$RUN"
bun run ios:ota requests --config "$PARAMETERS" --work "$RUN" --stage cleanup
bun run ios:ota cleanup --config "$PARAMETERS" --work "$RUN" --confirm cleanup
```

Execute generated requests unchanged, in their returned order, through the
authorized [native file transport](control-chats.md#what-the-agent-can-do).
Complete each stage and its receipt download before continuing. Stop on
failure, pending confirmation or uncertain outcome; do not replay mutations
or reconstruct signing/deployment logic in ad hoc commands.

`verified.json` contains the installation URL, not a claim that the phone
installed it. Open that URL in Safari on the private network/VPN and install
over the existing app without uninstalling or clearing its data.
For ordinary private Ad Hoc deployment, finish with the configured installation
page serving the verified build and return that page's URL. Signing alone or
leaving a loose IPA is not a completed deployment. Stop at an unpublished
signed artifact only when explicitly requested.

### Explicit installer administration

Installer setup, certificate renewal, rollback and stopping the service require
separate approval, not an ordinary build's authorization. Use
`bun run ios:ota --help` for the current stages and options.
If preflight reports `needsSetup`, complete the approved `setup` stage before
publication. First CA initialization requires an empty TLS directory and no
pinned root; pin the returned fingerprint and start a fresh run before building.
New trust also requires installing the public certificate profile and enabling
full trust on iOS; a Safari warning bypass is insufficient.

Keep private keys outside served files. After an interruption, inspect `status`
and reconcile receipts rather than repeating publication. Cleanup may remove
known temporary files, not the run root, published releases, rollback data,
CA or signing material. Receipts remain available for inspection.

### Deploy an existing CI build

In GitHub Actions, run [Build unsigned iOS device app](../.github/workflows/ios-unsigned.yml)
on a ref that contains the workflow. It uses GitHub's Apple Silicon `xcode-27`
runner because regular `macos-26` runners lack the required iOS 27.1 SDK.
It builds for physical iPhones and iPads, not the simulator, requires no
Apple signing credentials, and uploads only the
`apple-app-ios-arm64` Actions artifact, which contains
`Clanky-ios-arm64-unsigned.tar.gz`, its checksum and `build.json`.

The artifact can replace local compilation. Download it into a private
directory outside the checkout and select its exact expected source revision.
After completing the ordinary `preflight` requests, prepare it instead of
rebuilding:

```bash
bun run ios:ota prepare --config "$PARAMETERS" --work "$RUN" \
  --ci-artifact "$CI_ARTIFACT_DIRECTORY" --source-revision "$EXPECTED_REVISION"
```

Then complete the ordinary sign, publish and verify stages above. An unsigned
CI artifact still requires the matching physical-device signing identity and
profile; it is not directly installable.

When an unpublished signed IPA is explicitly requested, replace publication
and trusted installer verification with:

```bash
bun run ios:ota requests --config "$PARAMETERS" --work "$RUN" --stage download
bun run ios:ota verify --config "$PARAMETERS" --work "$RUN" --signed-only
```

`verified-signed.json` returns the verified IPA's private path. This leaves the
installer and devices unchanged. Retain the unpublished run for later
deployment; the ordinary cleanup flow requires a published run.

## Connections and web behavior

On first use, choose **Connect to an API** or **Connect through collaboration**.
Reopening the app or creating a window goes directly to the last selected mode,
including an unfinished connection/login flow. Existing web storage resumes the
API session or invited connections; Swift persists the mode, not remote
URLs, credentials, invitations or the last chat. Windows share this preference;
the most recently opened mode is used for the next window, not forced on others.
When updating from a build that did not remember modes, select one once; its
existing web session is reused.
Development builds that previously shared the fixed asset port `49371` need
API authorization or invitation acceptance once again when moving to the
per-installation origin. The old website data is not deleted or copied into
Swift. Subsequent launches and updates reuse the saved origin and its sessions.

Use **Settings > General > Connection > Change connection** to return to the
chooser without signing out or removing pairings. The API connection/sign-in
screen also has this link, so an unavailable server or unfinished login cannot
trap the app in one mode. Returning to the chooser clears the startup selection.
The optional Mac local-controller connection mode is separate from the saved
controller launch preference. Restoring that mode alone does not start a server;
a successful **Start Local Controller** enables automatic startup on later app
launches. **Stop Local Controller** disables automatic startup, while quitting
preserves the choice. On Mac, a healthy app-owned controller takes precedence
over the saved connection mode when opening a new window, after startup has
settled. Existing windows keep explicit connection choices.
See [Windows and local controller](#windows-and-local-controller).
Ordinary static-site/browser startup is unchanged.

API login
uses the existing device-authorization flow: the shell opens the system browser,
you authenticate on the controller's origin with a passkey, password or API key,
and the existing client completes authorization. Passkeys are not requested for the
bundled UI's local origin. Remote APIs require HTTPS; loopback development
APIs may use HTTP.

For collaboration, choose the owner's `.clanky-invite.json` file in the existing
web form. Validation, pairing, grants and Direct/Relay routing are unchanged.
See [static clients](static-client.md#browser-only-collaboration) for their
capabilities and limitations.

All UI assets, including fonts, Monaco and its workers, are bundled. Both macOS
and iOS builds (including App Store builds) can silently align the locally
served frontend with the connected controller's version as described below.
A small Swift HTTP listener serves only the selected frontend on `127.0.0.1` using the
installation's saved port. This is not
a local Clanky controller, proxy or API. Both platforms need this loopback web
origin to preserve secure-context Web Crypto, IndexedDB, Web Locks and worker
behavior without private WebKit APIs or `file://` workarounds. The port/origin
stays fixed after its initial allocation so reopening the app does not
silently lose saved sessions and invitation identities. All windows share that
origin. The initial port is allocated by the operating system while binding
the listener, not guessed using a separate availability check. The Mac app
does not allocate its optional controller's port for assets.
Derive browser bootstrap and native presentation/caller guards from that saved
origin rather than independently hard-coding their addresses.
If another process later occupies a saved port, startup fails explicitly:
the app does not attach to that process or silently choose a different origin.
Separate saved installations initialized at different times can still encounter
such a collision; a persisted port is not a permanent operating-system reservation.

The shell checks the listener through an uncached, instance-specific local HTTP
response when a scene becomes active and before native page loads or reloads.
A stopped listener is restarted automatically at the same origin using the same
frontend snapshot, without discarding the current WebView or asking for retry
during successful recovery. An interrupted local navigation is retried once
after checking readiness; already loaded healthy pages are not reloaded.
Listener failures recover immediately while a scene is active and otherwise
wait for foreground activation. Concurrent windows share one recovery operation.
Startup and HTTP checks have bounded waits. Two rapid restarts exhaust automatic
recovery; a later independent failure gets a fresh allowance after ten seconds
without a restart, without requiring the app to be backgrounded. Exhausted
recovery or an occupied saved port shows an informational error; there is no
manual retry. Failed local loads retry automatically on the next activation.
This does not replay remote API operations or recover a lost authenticated
session, and it does not provide background execution.

The shared web frontend also recovers failed workspace images and the web
sidebar logo after temporary loading errors, without reloading the page.
Healthy images are left alone. See [icon loading recovery](workspace-icons.md)
for the bounded retry behavior; it does not bypass authentication or change
the native listener's recovery policy.

The iPhone sign-in screen includes local session diagnostics for intermittent
sign-outs. It retains at most ten structured restoration, renewal, removal,
foreground/background, and connectivity-hint events, with timestamps and
HTTP status categories. The history stays on the phone and contains no
credentials, authorization codes, API addresses, request/response bodies, or
user content. Expand **Session diagnostics** to inspect it after sign-in returns.
The last recorded credential-removal cause survives subsequent connectivity
events until a session is restored or the user signs out/changes servers.
Connectivity hints are not proof of server reachability, and diagnostic events
do not change authentication validity, renewal, or credential-removal policy.
Other clients do not record or display this history.

The same section also lists **App events** from a native iPhone history kept
outside WebKit storage, so it survives when website data is lost. It retains at
most twenty timestamped events: app start, web content termination, local server
stop/restart, and web storage found empty. Empty storage is detected with a
local marker written on first load; reporting it changes no behavior.

Credentials remain in the existing web client's persistent storage; invitation
private keys retain their existing nonextractable Web Crypto storage. As with
the browser client, trusted application JavaScript can access its own sessions.
API and app-local-controller credential operations share one native coordinator
across windows, separately for each installation origin and client storage
namespace. An unfinished operation remains owned when its page becomes inactive
or enters the back-forward cache, even if WebKit releases that page's Web Lock.
The next window receives the last confirmed saved credential snapshot before
continuing, so a stale localStorage cache cannot reuse the previous refresh token.
The coordinator keeps those snapshots only in process memory, not Keychain or
native preferences. Queued operations can be canceled without releasing the
active owner's operation. A departing uncached page or terminated web content
process fails its affected waiting requests visibly. The same applies if an
operation cannot confirm its saved snapshot; waiting windows must not receive an
obsolete cached token. A failed snapshot reconciliation or credential operation
releases ownership without publishing a snapshot, even if localStorage still
contains readable older credentials. Recovery after a lost token-exchange
response belongs to the [shared client and controller](static-client.md), not
the native coordinator.
Both the native shell and frontend must include this coordination. A frontend
update alone cannot add the native coordinator to an older installed app.
API, invitation and app-local-controller paths retain separate client storage
namespaces; paths are not security boundaries. Replacing the bundle preserves
website data for the same app identity. Clearing that data or changing the app
identity may lose sessions and pairings.

External top-level links open in the system browser. File selection uses WebKit's
native picker; downloads use the Mac save panel or iPhone/iPad export sheet.
The image preview dialog's **Download** action uses this same native flow with
the displayed image's bytes and filename: **Save As** on Mac, or the share sheet
on iPhone/iPad with the system's available sharing, copying and saving actions.
Cancelling either dialog leaves the preview open and does not report a save.

In the Mac, iPhone and iPad apps, STT and Live Voice use the app's normal system
microphone permission without additional website permission dialogs for
`127.0.0.1`. This applies to API, collaboration and Mac local-controller
connections. The native shell authorizes only microphone capture from its
current main WebView's main frame at the installation's exact saved frontend
origin after checking the app's native recording permission. Denied or revoked
permission rejects capture rather than starting a silent recording. Popups,
embedded frames, other origins, camera capture and combined camera/microphone
requests are not authorized by this policy. The system permission dialog and
privacy indicators still apply.
On iPhone/iPad, camera attachments continue to use the native file picker.
This native permission policy requires an updated app binary; aligned
frontend snapshots cannot change it. Ordinary browser permission behavior is
unchanged.

API resource downloads use the framework's explicit native-save handoff after
the existing selected-server validation and ticket acquisition. The native host
checks the calling main-frame API or Mac local-controller frontend document,
including its directory root, against the saved local origin. It allows HTTPS
destinations or loopback HTTP without receiving API bearer credentials.
Acceptance starts WebKit's download flow; it does not mean that a file has
already been saved.
Content popups such as **Open image in a new tab** appear in a closable in-app
sheet. Authorization popups still hand their external URL to the system browser
and dismiss the temporary sheet.
Validate native bridge payloads before Foundation `JSONSerialization`; scalar
roots can raise an Objective-C exception rather than a catchable Swift error.
The invited client's **Ready to export** still means browser storage, not a
confirmed save to Files/Downloads. Platform storage/export limits still apply.

There is no general background transfer or offline synchronization.
On iPhone/iPad, keep the app in the foreground for active transfers; suspension
may interrupt connections. If WebKit terminates the main page, the shell
reloads the same WebView automatically after confirming the local server, or on
the next activation if the app is inactive. The WebView is never replaced.

### Native application previews

Updated Apple apps can start device-local proxies from a workspace or server's
**Previews** page without manually running a CLI. The dev server must already
be running. See [Apple app previews](API.md#live-previews-in-apple-apps) for
the controls and listener limits. This requires an updated native binary, not
just a downloaded frontend.

Preview listeners use their own HTTP loopback origins, separate from the
bundled frontend. Their native WebSocket connections reuse the web client's
short-lived one-use tickets and existing controller trust policy; refresh
credentials remain with the web client. Preview content cannot invoke Clanky's
main-frame native bridge.

On iPhone/iPad, previews open in a visibly presented native Safari controller
inside Clanky. Unrelated external links and authorization popups retain their
existing system-browser behavior. Opening a preview in external Safari or
switching to another app leaves only a finite best-effort UIKit background
execution allowance. iOS determines its availability and duration. Denial or
expiration closes the proxy and marks it interrupted; restarting is explicit.
The app does not chain background tasks or request VPN, audio or location modes
to keep a preview alive. Force-quitting still ends all preview activity.

On Mac, previews open in the external system browser and their native proxies
belong to the signed-in device session, not a window. Closing or reloading
the window leaves the proxy running, including when no Clanky windows remain.
Signing out, losing session authorization, or quitting Clanky stops the proxy.
On iPhone/iPad, closing the owning window or document still stops its previews.

### Controller frontend alignment

When a macOS or iOS Clanky app connects to a Clanky controller (remote HTTPS,
loopback HTTP, or Direct collaboration targeting a single active controller URL,
excluding the built-in offline demo), the native shell silently
checks `<controller>/api/frontend/build-info.json` in the background. It never
blocks startup, shows modal dialogs, or prompts for confirmation.

- **Version comparison**: For published builds, alignment is skipped when the
  controller reports the same `version` and `revision` as the active frontend.
  For `-development` builds, the manifest SHA-256 digest is compared instead.
  If the controller matches the app's bundled frontend, the bundled snapshot is
  staged without downloading.
- **Verification and storage**: When alignment is needed, the shell fetches
  `frontend-update.json` and only changed assets (reusing identical SHA-256
  files from the bundled or active snapshots), verifies every file's size and
  SHA-256 digest, and stores the verified snapshot atomically under
  `Application Support/Clanky/FrontendAlignment/<sha256>/` without modifying
  the signed app bundle. Older controllers that do not expose `/api/frontend/*`
  or unreachable endpoints are ignored silently.
- **Activation**: The sidebar shows a glowing **Reload** button only while an
  aligned frontend is staged. The running session keeps
  serving its existing chunks until activation. Activating occurs automatically
  on the next app launch, when clicking **Reload**, or when navigating to
  **Home** (including tapping the sidebar logo or the native iOS Home button),
  at which point the local loopback asset server promotes the staged snapshot
  atomically on the next top-level HTML load.
- **Recovery and upgrades**: Saved snapshots are re-verified on cold launch,
  falling back to the previous verified snapshot or the bundled frontend if
  corrupted. Installing a newer app binary with a different bundled frontend
  automatically supersedes prior saved selections on launch. Native shell
  changes still require updating the installed app binary.
