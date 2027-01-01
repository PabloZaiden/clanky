/**
 * Canonical owned paths and durable Environment startup assets.
 */

import { posix as pathPosix } from "node:path";
import { HARNESS_ADAPTER_IDS, createAgentSettings } from "@/shared/settings";
import type { WorkerReleaseChannel } from "@/shared/worker-update";
import { getWorkerChannelPath } from "../worker-channel";
import { ENVIRONMENT_RUNTIME_ROOT } from "../environments/runtime-feature";
import { WORKER_UPDATE_TIMEOUT_MS } from "./constants";

export interface WorkerPaths {
  hostRoot: string;
  containerRoot: string;
  containerBinary: string;
  containerData: string;
  containerLauncher: string;
  containerSupervisor: string;
  containerLog: string;
  containerPid: string;
  hostChannel: string;
  containerChannel: string;
  containerRuntime: string;
  containerMaintenanceResult: string;
  hostInstalledChannel: string;
}

export type AutomaticWorkerChannel = WorkerReleaseChannel | "prerelease";

const PROCESS_PRERELEASE_PAGE_SCRIPT = `let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  try {
    const releases = JSON.parse(body);
    if (!Array.isArray(releases)) throw new Error("GitHub returned an invalid release list.");
    let latestTag = process.argv[1] || "";
    let latestPublishedAt = process.argv[2] || "";
    for (const release of releases) {
      if (
        release
        && release.prerelease === true
        && release.draft !== true
        && typeof release.tag_name === "string"
        && release.tag_name !== "latest"
        && release.tag_name.trim().length > 0
        && typeof release.published_at === "string"
        && Number.isFinite(Date.parse(release.published_at))
        && (!latestPublishedAt || Date.parse(release.published_at) > Date.parse(latestPublishedAt))
      ) {
        latestTag = release.tag_name;
        latestPublishedAt = release.published_at;
      }
    }
    process.stdout.write([releases.length, latestTag, latestPublishedAt].join("\\t"));
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
});`;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function getWorkerPaths(hostRuntimeDirectory: string): WorkerPaths {
  return workerPaths(hostRuntimeDirectory, ENVIRONMENT_RUNTIME_ROOT);
}

export function getWorkerPathsForSupervisor(supervisor: string): WorkerPaths {
  const root = pathPosix.dirname(supervisor);
  return workerPaths(root, root);
}

function workerPaths(hostRoot: string, containerRoot: string): WorkerPaths {
  return {
    hostRoot, containerRoot,
    containerBinary: pathPosix.join(containerRoot, "bin", "clanky"),
    containerData: pathPosix.join(containerRoot, "data"),
    containerLauncher: pathPosix.join(containerRoot, "launcher.sh"),
    containerSupervisor: pathPosix.join(containerRoot, "supervisor.sh"),
    containerLog: pathPosix.join(containerRoot, "worker.log"),
    containerPid: pathPosix.join(containerRoot, "worker.pid"),
    hostChannel: getWorkerChannelPath(hostRoot),
    containerChannel: getWorkerChannelPath(containerRoot),
    containerRuntime: pathPosix.join(containerRoot, "runtime.json"),
    containerMaintenanceResult: pathPosix.join(containerRoot, "maintenance-result.json"),
    hostInstalledChannel: pathPosix.join(hostRoot, "release-channel"),
  };
}

export const NATIVE_RUNTIME_PACKAGES = {
  copilot: { package: "@github/copilot", executable: "copilot" },
  codex: { package: "@openai/codex", executable: "codex" },
  opencode2: { package: "@opencode/cli", executable: "opencode" },
  claude: { package: "@anthropic-ai/claude-code", executable: "claude" },
  grok: { package: "@xai-official/grok", executable: "grok" },
} as const;

const DEV_CONTAINERS_NODE_BIN = "/usr/local/share/nvm/current/bin";

export function buildNodePathFallback(): string {
  return `if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  node_bin=${shellQuote(DEV_CONTAINERS_NODE_BIN)}
  if [ -x "$node_bin/node" ] && [ -x "$node_bin/npm" ]; then
    PATH="$node_bin\${PATH:+:$PATH}"
    export PATH
  fi
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  nvm_dir="\${NVM_DIR:-$HOME/.nvm}"
  node_bin=$(
    for candidate in "$nvm_dir"/versions/node/*/bin; do
      if [ -x "$candidate/node" ] && [ -x "$candidate/npm" ]; then
        printf '%s\\n' "$candidate"
      fi
    done | sort -V | tail -n 1
  )
  if [ -n "$node_bin" ]; then
    PATH="$node_bin\${PATH:+:$PATH}"
    export PATH
  fi
fi
`;
}

export function buildRuntimeInstaller(): string {
  const providers = Object.fromEntries(HARNESS_ADAPTER_IDS.map((adapter) => [
    adapter, createAgentSettings(adapter).provider,
  ]));
  return `#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
manifest=\${1:-"$root/runtime.json"}
${buildNodePathFallback()}
command -v node >/dev/null || { echo "Native runtime installation requires Node.js." >&2; exit 1; }
command -v npm >/dev/null || { echo "Native runtime installation requires npm." >&2; exit 1; }
adapters=$(node -e '
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const providers = ${JSON.stringify(providers)};
const valid = (e) => e && Object.hasOwn(providers, e.adapter) && providers[e.adapter] === e.provider;
if (!valid(c)) throw new Error("Invalid workspace runtime selection");
const list = Array.isArray(c.agents) && c.agents.length > 0 ? c.agents : [c];
const seen = new Set();
for (const entry of list) {
  if (!valid(entry)) throw new Error("Invalid workspace runtime selection");
  seen.add(entry.adapter);
}
seen.add(c.adapter);
process.stdout.write([...seen].join("\\n"));
' "$manifest")
mkdir -p "$root/runtime/bin"
platform=$(node -p 'process.platform + "-" + process.arch')

install_adapter() {
  adapter=$1
  case "$adapter" in
${Object.entries(NATIVE_RUNTIME_PACKAGES).map(([adapter, entry]) =>
    `    ${adapter}) package=${shellQuote(entry.package)}; executable=${shellQuote(entry.executable)} ;;`).join("\n")}
    *) echo "Unsupported native adapter." >&2; exit 1 ;;
  esac
  prefix="$root/runtime/$adapter-$platform"
  check() {
    [ -x "$1/node_modules/.bin/$executable" ]
  }
  valid() { check "$prefix"; }
  if ! valid; then
    stage=$(mktemp -d "$root/runtime/.install-$adapter-XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    echo "Installing $package for this workspace."
    node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1] + "/package.json", JSON.stringify({name:"clanky-workspace-runtime",private:true,allowScripts:{[process.argv[2]]:true}}));' "$stage" "$package"
    npm install --prefix "$stage" --omit=dev --no-audit --no-fund "$package"
    check "$stage"
    echo "$package CLI installed."
    if [ -d "$prefix" ]; then
      if valid; then
        rm -rf -- "$stage"
      else
        echo "The existing managed runtime is damaged; remove $prefix and retry." >&2
        exit 1
      fi
    else
      if ! mv -T -- "$stage" "$prefix"; then
        if valid; then rm -rf -- "$stage"; else exit 1; fi
      fi
    fi
    trap - EXIT
  fi
  link="$root/runtime/bin/.$adapter-$(node -p 'require("node:crypto").randomUUID()')"
  trap 'rm -f -- "$link"' EXIT
  ln -s "../$adapter-$platform/node_modules/.bin/$executable" "$link"
  mv -f -- "$link" "$root/runtime/bin/$([ "$adapter" = opencode2 ] && echo opencode2 || echo "$executable")"
  trap - EXIT
}

for adapter in $adapters; do
  install_adapter "$adapter"
done
`;
}

export function buildWorkerLauncher(paths: WorkerPaths, channel: AutomaticWorkerChannel = "stable"): string {
  return `#!/bin/sh
set -eu
umask 077
update_job=""
update_startup=""
if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && [ "$1" = startup ]; then
    update_startup=1
  elif [ "$#" -eq 2 ] && [ "$1" = update ] && [ -n "$2" ]; then
    update_job=$2
  else
    echo "Usage: launcher.sh [startup | update JOB_ID]" >&2
    exit 1
  fi
fi
CLANKY_RELEASE_CHANNEL=${shellQuote(channel)}
root=${shellQuote(paths.containerRoot)}
channel_file=${shellQuote(paths.containerChannel)}
if [ -f "$channel_file" ]; then
  CLANKY_RELEASE_CHANNEL=$(cat "$channel_file")
fi
case "$CLANKY_RELEASE_CHANNEL" in
  stable|latest|prerelease) ;;
  *) echo "Invalid saved Clanky release channel." >&2; exit 1 ;;
esac
bin_dir=${shellQuote(pathPosix.join(paths.containerRoot, "bin"))}
data_dir=${shellQuote(paths.containerData)}
binary=${shellQuote(paths.containerBinary)}
installer=${shellQuote(pathPosix.join(paths.containerRoot, "bin", ".installer.sh"))}
install_dir=${shellQuote(pathPosix.join(paths.containerRoot, "bin", ".install"))}
install_home=${shellQuote(pathPosix.join(paths.containerRoot, "bin", ".install-home"))}
installed_binary="$install_home/.local/bin/clanky"
${buildNodePathFallback()}
sh "$root/install-runtime.sh"
PATH="$root/runtime/bin:$PATH"
export PATH
if [ -f "$root/github-token" ]; then
  GH_TOKEN=$(cat "$root/github-token")
  export GH_TOKEN
fi
mkdir -p "$bin_dir" "$data_dir"
if [ -n "$update_job" ] || [ -n "$update_startup" ] || [ ! -x "$binary" ] || [ "$(cat "$root/release-channel" 2>/dev/null || true)" != "$CLANKY_RELEASE_CHANNEL" ]; then
update_installation() {
install_status=0
root="$root" binary="$binary" installer="$installer" install_dir="$install_dir" install_home="$install_home" installed_binary="$installed_binary" CLANKY_RELEASE_CHANNEL="$CLANKY_RELEASE_CHANNEL" timeout --verbose --kill-after=5s ${WORKER_UPDATE_TIMEOUT_MS / 1000}s sh -eu <<'CLANKY_INSTALL' || install_status=$?
mkdir -p "$install_dir" "$install_home"
cleanup_installation() {
  rm -rf -- "$install_dir" "$install_home"
  rm -f -- "$installer"
}
trap cleanup_installation EXIT

latest_prerelease_tag() {
  page=1
  latest_release_tag=""
  latest_release_published_at=""
  tab=$(printf '\\t')
  while :; do
    releases_page=$(curl -fsSL --proto '=https' --tlsv1.2 "https://api.github.com/repos/pablozaiden/clanky/releases?per_page=100&page=$page")
    page_state=$(
      printf '%s' "$releases_page" |
        node -e ${shellQuote(PROCESS_PRERELEASE_PAGE_SCRIPT)} "$latest_release_tag" "$latest_release_published_at"
    )
    page_count=\${page_state%%"$tab"*}
    page_state=\${page_state#*"$tab"}
    latest_release_tag=\${page_state%%"$tab"*}
    latest_release_published_at=\${page_state#*"$tab"}
    if [ "$page_count" -lt 100 ]; then
      break
    fi
    page=$((page + 1))
  done
  if [ -z "$latest_release_tag" ]; then
    echo "No published Clanky prerelease was found." >&2
    return 1
  fi
  printf '%s\\n' "$latest_release_tag"
}

case "$CLANKY_RELEASE_CHANNEL" in
  stable|latest)
    curl -fsSL --proto '=https' --tlsv1.2 https://raw.githubusercontent.com/pablozaiden/installer/v0.6.1/install.sh -o "$installer"
    printf '%s  %s\\n' 527cdc77dd6ead6e3019de1a8ea76e6f1d54f2b2677e717129a2ebcc495025ca "$installer" | sha256sum -c -
    HOME="$install_home" sh "$installer" pablozaiden/clanky --channel "$CLANKY_RELEASE_CHANNEL" --install-dir "$install_dir" --checksum required
    if [ -x "$install_dir/clanky" ]; then
      source_binary="$install_dir/clanky"
    elif [ -x "$installed_binary" ]; then
      source_binary="$installed_binary"
    else
      echo "The Clanky installer did not produce an executable binary." >&2
      exit 1
    fi
    ;;
  prerelease)
    release_tag=$(latest_prerelease_tag)
    platform=$(node -p 'process.platform + "-" + process.arch')
    asset_name="clanky-$release_tag-$platform"
    release_binary="$install_dir/$asset_name"
    checksum_file="$release_binary.sha256"
    download_base="https://github.com/pablozaiden/clanky/releases/download/$release_tag"
    echo "Downloading Clanky prerelease $release_tag for $platform."
    curl -fsSL --proto '=https' --tlsv1.2 "$download_base/$asset_name" -o "$release_binary"
    curl -fsSL --proto '=https' --tlsv1.2 "$download_base/$asset_name.sha256" -o "$checksum_file"
    expected_sha=$(awk 'NF { print $1; exit }' "$checksum_file" | tr 'A-F' 'a-f')
    actual_sha=$(sha256sum "$release_binary" | awk '{ print $1 }' | tr 'A-F' 'a-f')
    if [ -z "$expected_sha" ] || [ "$expected_sha" != "$actual_sha" ]; then
      echo "Checksum verification failed for $asset_name." >&2
      exit 1
    fi
    source_binary="$release_binary"
    echo "Verified checksum for $asset_name."
    ;;
  *)
    echo "Unsupported CLANKY_RELEASE_CHANNEL: $CLANKY_RELEASE_CHANNEL" >&2
    exit 1
    ;;
esac

chmod +x "$source_binary"
candidate_version=$("$source_binary" version)
[ -n "$candidate_version" ] || { echo "The replacement Clanky binary is not valid." >&2; exit 1; }
mv -f "$source_binary" "$binary"
cleanup_installation
trap - EXIT
printf '%s\\n' "$CLANKY_RELEASE_CHANNEL" >"$root/release-channel"
CLANKY_INSTALL
rm -rf -- "$install_dir" "$install_home" || return 1
rm -f -- "$installer" || return 1
return "$install_status"
}
if update_installation; then
  update_outcome=updated
  rm -f "$root/update-warning"
else
  if [ ! -x "$binary" ] || ! "$binary" version >/dev/null; then
    echo "Clanky update failed and no valid installed worker is available." >&2
    exit 1
  fi
  update_outcome=cached
  printf 'Could not update Clanky to %s; starting the valid installed worker. See startup.log for the update error.\\n' "$CLANKY_RELEASE_CHANNEL" > "$root/update-warning"
  cat "$root/update-warning" >&2
fi
fi

if [ -n "$update_job" ]; then
  version=$("$binary" version)
  [ -n "$version" ] || { echo "The installed Clanky binary did not report its version." >&2; exit 1; }
  result=${shellQuote(paths.containerMaintenanceResult)}
  staged_result="$result.$$"
  trap 'rm -f -- "$staged_result"' EXIT
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify({jobId:process.argv[2],binaryVersion:process.argv[3],releaseChannel:process.argv[4],updateOutcome:process.argv[5],warning:process.argv[5]==="cached"?fs.readFileSync(process.argv[6],"utf8").trim():undefined}));' "$staged_result" "$update_job" "$version" "$CLANKY_RELEASE_CHANNEL" "$update_outcome" "$root/update-warning"
  mv -f -- "$staged_result" "$result"
  trap - EXIT
fi

worker_config=$(CLANKY_DATA_DIR="$data_dir" "$binary" serve config show)
worker_configured=$(printf '%s' "$worker_config" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).config.serve?.options?.["mesh-worker"] === true')
if [ "$worker_configured" != true ]; then exit 0; fi
export CLANKY_WORKER_RELEASE_CHANNEL="$CLANKY_RELEASE_CHANNEL"
export CLANKY_WORKSPACE_SSH_AGENT=1
exec sh ${shellQuote(paths.containerSupervisor)} start
`;
}
