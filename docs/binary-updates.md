# Binary installation and update channels

Clanky binaries for Linux and macOS (x64/arm64) are distributed through
GitHub releases, not npm. Use WSL for a Linux environment.
The default installer selects the latest stable release:

```bash
curl -fsSL https://raw.githubusercontent.com/pablozaiden/installer/main/install.sh \
  | sh -s -- pablozaiden/clanky
```

Opt in to the rolling build from main:

```bash
curl -fsSL https://raw.githubusercontent.com/pablozaiden/installer/v0.6.1/install.sh \
  | sh -s -- pablozaiden/clanky --channel latest
```

The CLI follows the installed channel:

```bash
clanky version
clanky update --check
clanky update
clanky update --channel latest
clanky update --channel stable
```

Stable builds (`YY.M.N`) stay on stable. Rolling builds
(`YY.M.N-DD-HH-MM-<short-sha>`) stay on latest.
An explicit channel switches tracks, including returning from a main build
to an older stable release. `--check --channel latest` checks that channel
without changing the installation. Channel selection cannot be combined with
`--version` or `--pre-release`; an exact `--version` remains available.
If an older rolling CLI cannot read the new build version (or a pre-`v0.6.0`
macOS CLI checks `latest` after a Linux-only build), rerun the rolling
installer command above once or update after the next full build.

Workers can have a persistent default that takes precedence over version-based
inference. Read or set it with `clanky worker channel [stable|latest]`; this
does not immediately update the binary. With a saved worker default,
`update --channel ...` overrides the channel for that invocation, whereas
`worker channel ...` changes future default updates. Maintenance's
**Stable/Latest** applies both operations and restarts the worker only
after verification. **Default** preserves each worker's selection.
The same selector controls automatic workspace creation and Restart/Rebuild;
Restart/Rebuild always resolves and installs the current release of the selected
channel, then verifies that its full build version is running. This also applies
when the previous binary already used that channel. See
[Mesh worker maintenance](mesh-worker.md#update-servers-and-automatic-workspaces-together).

Main merges do not publish distributions. The **Build and Release Binaries**
workflow runs daily at 03:00 `America/New_York`, following Eastern daylight
saving changes. Scheduled runs skip only when the most recently completed full
main publication attempt succeeded for the current main revision, including
manual full runs. A later failed full attempt forces recovery on the next
nightly even if the revision is unchanged; fast Linux-only runs do not satisfy
the nightly or stable-release complete-publication check.
Use **Run workflow** on `main` or `bun run build:github <linux|full>` to force
a rolling publication even without new commits, explicitly choosing `full` or
`linux` (server Docker images, Linux CLIs, and Pages only, skipping macOS and
desktop apps):

```bash
# Full build (server Docker, Linux/macOS CLIs, macOS/Linux desktop apps, Pages)
bun run build:github full

# Fast Linux-only build (server Docker, Linux CLIs, Pages)
bun run build:github linux
```

`bun run release` also checks this complete main publication after the user
confirms a stable release. It reuses a successful full run for the confirmed
commit, waits for an active full run, or starts the complete workflow
(`scope=full`) if the build is missing or the latest attempt failed. A failed
build or a changed main commit prevents release creation. Stable publication
still builds versioned artifacts; it does not reuse rolling Debug app archives
as Release assets.

Full main runs build the supported Linux and macOS targets from the selected
main revision, together with the Docker images and native desktop apps. Fast
`scope=linux` runs build only the Linux CLI targets, server Docker images, and
Pages, leaving previously published macOS CLIs and desktop apps intact on the
`latest` prerelease via per-target entries in `release.json`. Final Pages
publication waits for Docker (and macOS assets on full runs) and deploys
without post-deploy HTTP verification.
Scheduled/manual main runs serialize; PR checks and explicit versioned releases
keep their existing triggers and the native build counter. A rolling
publication uses one UTC version across the artifacts built in that run.
Stable Docker images use `YY.M.N`, `YY.M`, `YY`, and `latest`; rolling
images use `main`.
After all selected target builds succeed, the shared installer workflow updates
the prerelease tagged `latest`. Each target in `release.json` records its
version and revision so partial Linux-only builds preserve prior macOS CLI
assets and checksums while replacing only obsolete assets for rebuilt targets.
Clanky's publication gate rejects commits already superseded by a newer
published `latest` revision before writing rolling artifacts, while downstream
desktop and Pages jobs verify the published `latest` manifest rather than
aborting on unpublished `main` merges; CLI upload itself still follows the
pinned reusable installer workflow (`pablozaiden/installer`), preserves macOS
signing, and removes obsolete rolling assets without deleting versioned releases.
After CLI publication and the native Mac build succeed, the same release
receives the Mac archive, checksum and build metadata. Their filenames use
that release's exact version; rolling publication shares the CLI publisher's
lock and manifest checks. Unsigned iOS builds are
[on demand only](apple-apps.md#deploy-an-existing-ci-build).
The Mac bundle is not an input to the CLI installer or updater. Public Mac apps
use their own signed Sparkle updates, with independent stable/latest feeds and
native channel preferences.
They update the whole bundle on quit, not just the embedded binary. Latest Mac
archives have no retention; a stale/in-progress download may fail safely during
rolling publication. See [automatic Mac updates](apple-apps.md#automatic-mac-app-updates)
and [Apple downloads/signing](apple-apps.md#ci-builds-for-main-and-releases).

Linux desktop AppImages for x64 and ARM64 are published to both channels with
SHA-256 checksums and signed update metadata. These are separate from the CLI
assets and update the whole desktop application. Rolling CLI publication leaves
the previous Linux desktop feed and its AppImages in place. The desktop
publisher verifies both new architectures before switching its feed and
removing obsolete desktop assets. The Linux updater orders stable and rolling
builds by the binary workflow run number bound into the signed updater version,
not by the release label. Preserve the workflow's build sequence on both
channels. See
[Linux desktop](linux-desktop.md) for download, launch and update instructions.

For both channels, CLI and desktop builds start independently after metadata
resolves their shared version. An Ubuntu job compiles both Linux CLI targets;
one Apple Silicon `xcode-27` job compiles both Darwin targets. Both jobs use
the same Bun entrypoint and Linux also validates types and the client SDK. Only
Darwin binaries receive Developer ID Application signing with Hardened Runtime
and secure timestamps. On both channels, the two standalone architectures
share one Apple notarization submission after compilation; publication requires
accepted tickets covering their exact signed code hashes. Raw binary filenames
and checksums remain unchanged. Apple cannot staple tickets to standalone
executables, so those use online ticket lookup rather than an attached ticket.
They share the Mac app/controller's signing certificate; see
[CI signing setup](apple-apps.md#ci-signing-and-notarization).
The native Apple app job uses the same runner image separately. Metadata and
publication remain lightweight Linux jobs; Docker and native platform E2E
tests are unchanged.

GitHub's latest **stable** release endpoint is separate from the tag `latest`.
The CLI update channel does not add unattended updates or restart running servers.
Stop processes using the binary before updating when required by the platform,
then restart them to run the new build. If publication overlaps a download,
the operation can fail safely; rerun it after publication completes.
