/**
 * Worker-side probing and update execution over CommandExecutor.
 * Works uniformly across local execution hosts, enrolled Mesh workers,
 * and dedicated managed workspace containers.
 */

import type { CommandExecutor } from "../command-executor";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "@/shared/settings";
import { buildNodePathFallback } from "../provisioning/worker-assets";
import type {
  ProviderBinaryUpdatePlan,
  WorkerBinaryProbeResult,
} from "./catalog";

const PER_PROVIDER_PROBE_TIMEOUT_SECONDS = 10;
const PER_PROVIDER_PROBE_TIMEOUT_MS = PER_PROVIDER_PROBE_TIMEOUT_SECONDS * 1_000;
const PROBE_TIMEOUT_OVERHEAD_MS = 10_000;
const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
const UPDATE_MAX_OUTPUT_BYTES = 128 * 1024;
const RETURNED_OUTPUT_MAX_CHARS = 4_000;

const RECORD_START = "__CLANKY_BIN_START__";
const RECORD_END = "__CLANKY_BIN_END__";

/**
 * Single-round-trip POSIX probe script executed on the target worker.
 * Accepts adapter IDs as positional arguments and emits structured markers.
 */
const WORKER_PROBE_SCRIPT = `
${buildNodePathFallback()}
for adapter in "$@"; do
  bin=""
  case "$adapter" in
    copilot) bin=$(command -v copilot 2>/dev/null || true) ;;
    codex) bin=$(command -v codex 2>/dev/null || true) ;;
    opencode2) bin=$(command -v opencode2 2>/dev/null || command -v opencode 2>/dev/null || true) ;;
    claude) bin=$(command -v claude 2>/dev/null || true) ;;
    grok) bin=$(command -v grok 2>/dev/null || true) ;;
    *) continue ;;
  esac
  printf '%s %s\\n' "${RECORD_START}" "$adapter"
  if [ -z "$bin" ]; then
    printf 'INSTALLED=0\\n'
    printf '%s\\n' "${RECORD_END}"
    continue
  fi
  real_bin=$(readlink -f "$bin" 2>/dev/null || node -e 'const fs=require("node:fs");console.log(fs.realpathSync(process.argv[1]))' "$bin" 2>/dev/null || printf '%s' "$bin")
  ver_exit=0
  if command -v timeout >/dev/null 2>&1; then
    ver_out=$(timeout ${PER_PROVIDER_PROBE_TIMEOUT_SECONDS}s "$bin" --version 2>&1) || ver_exit=$?
  else
    ver_out=$("$bin" --version 2>&1) || ver_exit=$?
  fi
  ver_line=$(printf '%s' "$ver_out" | head -n 5 | tr '\\r\\n' '  ' | cut -c 1-400)
  printf 'INSTALLED=1\\n'
  printf 'EXEC=%s\\n' "$bin"
  printf 'REAL_EXEC=%s\\n' "$real_bin"
  printf 'VER_EXIT=%s\\n' "$ver_exit"
  printf 'VER_OUT=%s\\n' "$ver_line"
  printf '%s\\n' "${RECORD_END}"
done
`;

/**
 * Executes the provider's native update command directly with Node PATH fallback
 * so Node-based CLIs (such as copilot and codex) work in non-login worker shells.
 */
const NATIVE_UPDATE_SCRIPT = `
${buildNodePathFallback()}
exec "$@"
`;

/**
 * Updates a Clanky-managed provider runtime prefix atomically via a staged
 * `npm install --prefix`, matching `buildRuntimeInstaller()` in worker-assets.ts.
 * Arguments: $1 = prefixDir, $2 = npmPackage, $3 = executableName.
 */
const MANAGED_NPM_UPDATE_SCRIPT = `
set -eu
${buildNodePathFallback()}
prefix=$1
package=$2
executable=$3
command -v node >/dev/null || { echo "Managed runtime updates require Node.js." >&2; exit 1; }
command -v npm >/dev/null || { echo "Managed runtime updates require npm." >&2; exit 1; }
if [ ! -d "$prefix" ]; then
  echo "Managed runtime directory not found: $prefix" >&2
  exit 1
fi
runtime_dir=$(dirname -- "$prefix")
prefix_name=$(basename -- "$prefix")
stage=$(mktemp -d "$runtime_dir/.update-\${prefix_name}-XXXXXX")
backup=""
child=""
cleanup() {
  if [ -n "$child" ]; then
    kill "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
    child=""
  fi
  rm -rf -- "$stage"
  if [ -n "$backup" ] && [ -d "$backup" ] && [ ! -d "$prefix" ]; then
    mv -- "$backup" "$prefix" 2>/dev/null || true
  fi
}
on_signal() {
  sig=$1
  trap '' HUP INT TERM
  trap - EXIT
  cleanup
  trap - HUP INT TERM
  kill -s "$sig" "$$" 2>/dev/null || exit 143
}
trap cleanup EXIT
trap 'on_signal HUP' HUP
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1] + "/package.json", JSON.stringify({name:"clanky-workspace-runtime",private:true,allowScripts:{[process.argv[2]]:true}}));' "$stage" "$package"
npm install --prefix "$stage" --omit=dev --no-audit --no-fund "\${package}@latest" &
child=$!
wait "$child"
child=""
if [ ! -x "$stage/node_modules/.bin/$executable" ]; then
  echo "Updated package $package did not install expected executable $executable." >&2
  exit 1
fi
backup="\${runtime_dir}/.previous-\${prefix_name}-$(node -p 'require("node:crypto").randomUUID()')"
mv -- "$prefix" "$backup"
if ! mv -- "$stage" "$prefix"; then
  mv -- "$backup" "$prefix" 2>/dev/null || true
  backup=""
  echo "Failed to activate updated managed runtime for $package." >&2
  exit 1
fi
rm -rf -- "$backup" || true
backup=""
trap - EXIT HUP INT TERM
`;

function isHarnessAdapter(value: string): value is HarnessAdapter {
  return (HARNESS_ADAPTER_IDS as readonly string[]).includes(value);
}

export function parseWorkerProbeOutput(
  stdout: string,
  requestedAdapters: readonly HarnessAdapter[],
): Map<HarnessAdapter, WorkerBinaryProbeResult> {
  const results = new Map<HarnessAdapter, WorkerBinaryProbeResult>();
  const lines = stdout.split(/\r?\n/);

  let currentAdapter: HarnessAdapter | null = null;
  let fields: Record<string, string> = {};

  for (const line of lines) {
    if (line.startsWith(`${RECORD_START} `)) {
      const candidate = line.slice(RECORD_START.length + 1).trim();
      currentAdapter = isHarnessAdapter(candidate) ? candidate : null;
      fields = {};
      continue;
    }
    if (line === RECORD_END && currentAdapter) {
      const installed = fields["INSTALLED"] === "1";
      const parsedExit = fields["VER_EXIT"] !== undefined && fields["VER_EXIT"] !== ""
        ? Number.parseInt(fields["VER_EXIT"], 10)
        : null;
      results.set(currentAdapter, {
        adapter: currentAdapter,
        installed,
        executablePath: fields["EXEC"]?.trim() || null,
        realExecutablePath: fields["REAL_EXEC"]?.trim() || null,
        versionOutput: fields["VER_OUT"]?.trim() || null,
        versionExitCode: parsedExit !== null && Number.isFinite(parsedExit) ? parsedExit : null,
      });
      currentAdapter = null;
      fields = {};
      continue;
    }
    if (currentAdapter) {
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq);
        const value = line.slice(eq + 1);
        fields[key] = value;
      }
    }
  }

  for (const adapter of requestedAdapters) {
    if (!results.has(adapter)) {
      results.set(adapter, {
        adapter,
        installed: false,
        executablePath: null,
        versionOutput: null,
        versionExitCode: null,
        error: "Unable to inspect provider binary on the execution host.",
      });
    }
  }

  return results;
}

export async function probeProviderBinariesOnHost(
  executor: CommandExecutor,
  adapters: readonly HarnessAdapter[],
  signal?: AbortSignal,
): Promise<Map<HarnessAdapter, WorkerBinaryProbeResult>> {
  const uniqueAdapters = [...new Set(adapters)];
  if (uniqueAdapters.length === 0) {
    return new Map();
  }

  const timeoutMs = uniqueAdapters.length * PER_PROVIDER_PROBE_TIMEOUT_MS + PROBE_TIMEOUT_OVERHEAD_MS;
  const result = await executor.exec(
    "sh",
    ["-c", WORKER_PROBE_SCRIPT, "_", ...uniqueAdapters],
    {
      timeout: timeoutMs,
      maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
      logFailures: false,
      signal,
    },
  );

  if (!result.success && !result.stdout.includes(RECORD_START)) {
    const message = result.stderr.trim() || "Failed to inspect provider binaries on the execution host.";
    const failed = new Map<HarnessAdapter, WorkerBinaryProbeResult>();
    for (const adapter of uniqueAdapters) {
      failed.set(adapter, {
        adapter,
        installed: false,
        executablePath: null,
        versionOutput: null,
        versionExitCode: null,
        error: message.slice(0, 500),
      });
    }
    return failed;
  }

  return parseWorkerProbeOutput(result.stdout, uniqueAdapters);
}

function summarizeCommandOutput(stdout: string, stderr: string): string | null {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").trim();
  if (!combined) return null;
  if (combined.length <= RETURNED_OUTPUT_MAX_CHARS) return combined;
  return combined.slice(-RETURNED_OUTPUT_MAX_CHARS);
}

export async function executeProviderBinaryUpdateOnHost(
  executor: CommandExecutor,
  plan: ProviderBinaryUpdatePlan,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string | null }> {
  const args = plan.kind === "managed-npm"
    ? ["-c", MANAGED_NPM_UPDATE_SCRIPT, "_", plan.prefixDir, plan.npmPackage, plan.executableName]
    : ["-c", NATIVE_UPDATE_SCRIPT, "_", plan.executablePath, ...plan.args];

  const result = await executor.exec(
    "sh",
    args,
    {
      timeout: UPDATE_TIMEOUT_MS,
      maxOutputBytes: UPDATE_MAX_OUTPUT_BYTES,
      longRunning: true,
      logFailures: false,
      signal,
    },
  );

  return {
    exitCode: result.exitCode,
    output: summarizeCommandOutput(result.stdout, result.stderr),
  };
}
