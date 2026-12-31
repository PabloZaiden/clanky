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
If an older rolling CLI cannot read the new build version, rerun the rolling
installer command above once.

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

Main merges do not publish distributions, and there is no scheduled nightly
build. Use **Run workflow** on `main` or `bun run build:github [auto|core|full]`
to publish a rolling build from current `main`. By default (`auto`), the build
compares `main` against the last aligned desktop publication on `latest` and
chooses `core` when no macOS/Linux desktop shell, desktop packaging/updater, or
pre-connection chooser/frontend-package files changed (relying on controller
frontend alignment for remote-controller UI updates, and ignoring iOS-only
files). If published desktop metadata is missing, out of sync between macOS and
Linux, non-linear, or truncated by GitHub's compare limit, `auto` falls back to
`full`. Pass `core` or `full` explicitly to override auto-detection (for
example, `full` to refresh the bundled local controller inside the desktop
apps):

```bash
# Default auto-detected scope (recommended)
bun run build:github

# Explicit overrides
bun run build:github core
bun run build:github full
```

`bun run release` checks for a complete manual main publication after the user
confirms a stable release. It reuses a successful full run for the confirmed
commit (including `scope=auto` runs that resolved to `full`, while ignoring
`core` runs), waits for an active full or pending `auto` run, or starts the
complete workflow (`scope=full`) if the build is missing or the latest full
attempt failed. A failed build or a changed main commit prevents release
creation. Stable publication still builds versioned artifacts; it does not reuse
rolling Debug app archives as Release assets.

Both `core` and `full` main runs build all supported Linux and macOS CLI targets
from the selected main revision, together with the Docker images and Pages.
`scope=full` also builds and publishes the macOS and Linux native desktop apps;
`scope=core` skips native desktop apps and leaves previously published desktop
app assets and feeds intact on the `latest` prerelease. Final Pages publication
waits for Docker (and macOS assets on `full` runs) and deploys without
post-deploy HTTP verification.
Manual main runs serialize; PR checks and explicit versioned releases
keep their existing triggers and the native build counter. A rolling
publication uses one UTC version across the artifacts built in that run.
Stable Docker images use `YY.M.N`, `YY.M`, `YY`, and `latest`; rolling
images use `main`.
After all target builds succeed, the shared installer workflow updates
the prerelease tagged `latest`, recording each target's version and revision in
`release.json` while replacing obsolete CLI assets.
Clanky's publication gate and the reusable installer workflow
(`pablozaiden/installer`) reject or skip commits already superseded by a newer
published `latest` revision before writing rolling artifacts, while downstream
desktop and Pages jobs verify the published `latest` manifest rather than
aborting on unpublished `main` merges. The workflow preserves macOS signing and
removes obsolete rolling assets without deleting versioned releases.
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
resolves their shared version. Ubuntu runners compile all Linux and Darwin CLI
targets using the same Bun entrypoint (`linux-arm64` runs on `ubuntu-24.04-arm`),
and Linux also validates types and the client SDK. Only Darwin binaries receive
Developer ID Application signing with Hardened Runtime and secure timestamps.
On both channels, the two standalone architectures share one Apple notarization
submission after compilation; publication requires accepted tickets covering
their exact signed code hashes. Raw binary filenames and checksums remain
unchanged. Apple cannot staple tickets to standalone executables, so those use
online ticket lookup rather than an attached ticket. They share the Mac
app/controller's signing certificate; see
[CI signing setup](apple-apps.md#ci-signing-and-notarization).
The native Apple app job uses the same Linux runner image separately. Metadata
and publication remain lightweight Linux jobs; Docker and native platform E2E
tests are unchanged.

GitHub's latest **stable** release endpoint is separate from the tag `latest`.
The CLI update channel does not add unattended updates or restart running servers.
Stop processes using the binary before updating when required by the platform,
then restart them to run the new build. If publication overlaps a download,
the operation can fail safely; rerun it after publication completes.
