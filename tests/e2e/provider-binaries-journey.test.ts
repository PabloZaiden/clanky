import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  enrollMeshWorker,
  meshJsonRequest,
  runMeshCleanup,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface ProviderBinaryStatus {
  adapter: "copilot" | "codex" | "opencode2" | "claude";
  provider: "copilot" | "codex" | "opencode" | "claude";
  installed: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  latestVersionError?: string | null;
  status: "up_to_date" | "update_available" | "not_installed" | "unknown";
  executablePath: string | null;
  updateCommand: string | null;
  canUpdate: boolean;
  updateUnavailableReason?: string | null;
  checkedAt: string;
  error?: string | null;
}

interface ProviderBinariesStatusResponse {
  checkedAt: string;
  binaries: ProviderBinaryStatus[];
}

interface UpdateProviderBinaryResponse {
  binary: ProviderBinaryStatus;
  previousVersion: string | null;
  updated: boolean;
  command: string;
  exitCode: number;
  output?: string | null;
}

interface FakeRegistry {
  url: string;
  versions: Record<string, string>;
  stop: () => void;
}

function startFakeNpmRegistry(
  initialVersions: Record<string, string>,
  options: { delayMs?: number } = {},
): FakeRegistry {
  const versions = { ...initialVersions };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/latest")) {
        return new Response("Not found", { status: 404 });
      }
      if (options.delayMs && options.delayMs > 0) {
        await Bun.sleep(options.delayMs);
      }
      const encodedName = url.pathname.slice(1, -"/latest".length);
      const packageName = decodeURIComponent(encodedName);
      const version = versions[packageName];
      if (!version) {
        return new Response("Not found", { status: 404 });
      }
      return Response.json({ name: packageName, version });
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    versions,
    stop: () => server.stop(true),
  };
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: "utf8", mode: 0o755 });
  await chmod(path, 0o755);
}

async function installFakeProviderBinaries(binDir: string, stateDir: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const copilotState = join(stateDir, "copilot.version");
  const opencodeState = join(stateDir, "opencode.version");
  const codexState = join(stateDir, "codex.version");
  await writeFile(copilotState, "1.0.100", "utf8");
  await writeFile(opencodeState, "2.6.0", "utf8");
  await writeFile(codexState, "0.180.0", "utf8");

  await writeExecutable(
    join(binDir, "copilot"),
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf 'GitHub Copilot CLI %s\\n' "$(cat '${copilotState}')"
  exit 0
fi
if [ "\${1:-}" = "update" ]; then
  printf '1.0.129' > '${copilotState}'
  printf 'Updated Copilot CLI to 1.0.129\\n'
  exit 0
fi
echo "unexpected copilot args: $*" >&2
exit 2
`,
  );

  await writeExecutable(
    join(binDir, "opencode2"),
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  cat '${opencodeState}'
  printf '\\n'
  exit 0
fi
if [ "\${1:-}" = "upgrade" ]; then
  printf '2.7.0' > '${opencodeState}'
  printf 'Upgraded OpenCode to 2.7.0\\n'
  exit 0
fi
echo "unexpected opencode2 args: $*" >&2
exit 2
`,
  );

  await writeExecutable(
    join(binDir, "codex"),
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf 'codex-cli %s\\n' "$(cat '${codexState}')"
  exit 0
fi
if [ "\${1:-}" = "update" ]; then
  printf '0.181.0' > '${codexState}'
  printf 'Updated Codex CLI to 0.181.0\\n'
  exit 0
fi
echo "unexpected codex args: $*" >&2
exit 2
`,
  );

  await writeExecutable(
    join(binDir, "claude"),
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf '2.1.300 (Claude Code)\\n'
  exit 0
fi
if [ "\${1:-}" = "update" ]; then
  echo "Simulated claude update failure: read-only install" >&2
  exit 1
fi
echo "unexpected claude args: $*" >&2
exit 2
`,
  );
}

test.concurrent("workspace and local execution host check provider binary versions and run native update commands", async () => {
  const registry = startFakeNpmRegistry({
    "@github/copilot": "1.0.129",
    "@openai/codex": "0.180.0",
    "@opencode/cli": "2.7.0",
    "@anthropic-ai/claude-code": "2.1.358",
  });
  const application = await E2EApplication.create();
  const customBinDir = join(application.runDirectory, "fake-provider-bins");
  const stateDir = join(application.runDirectory, "fake-provider-state");

  try {
    await installFakeProviderBinaries(customBinDir, stateDir);
    await application.start({
      env: {
        PATH: `${customBinDir}${delimiter}${application.providerBinDirectory}${delimiter}${process.env["PATH"] ?? ""}`,
        npm_config_registry: registry.url,
      },
    });

    const localHost = (await application.json<Array<{ ref: { kind: string; nodeId?: string } }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref.kind === "local");
    if (!localHost?.ref.nodeId) throw new Error("Local execution host unavailable");
    const localHostBinariesPath = `/api/execution-hosts/local/${encodeURIComponent(localHost.ref.nodeId)}/provider-binaries`;

    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Binary check workspace",
        directory: application.runDirectory,
        executionHost: localHost.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: {
          agent: { adapter: "copilot", provider: "copilot" },
          agents: [
            { adapter: "copilot", provider: "copilot" },
            { adapter: "opencode2", provider: "opencode" },
          ],
        },
      }),
    }, 201)).data;

    // 1. Workspace check returns only enabled providers with native update commands.
    const wsInitial = (await application.json<ProviderBinariesStatusResponse>(
      `/api/workspaces/${workspace.id}/provider-binaries`,
    )).data;
    expect(wsInitial.binaries.map((b) => b.adapter)).toEqual(["copilot", "opencode2"]);
    expect(wsInitial.binaries[0]).toMatchObject({
      adapter: "copilot",
      provider: "copilot",
      installed: true,
      installedVersion: "1.0.100",
      latestVersion: "1.0.129",
      status: "update_available",
      updateCommand: "copilot update",
      canUpdate: true,
    });
    expect(wsInitial.binaries[1]).toMatchObject({
      adapter: "opencode2",
      provider: "opencode",
      installed: true,
      installedVersion: "2.6.0",
      latestVersion: "2.7.0",
      status: "update_available",
      updateCommand: "opencode2 upgrade",
      canUpdate: true,
    });

    // 2. Updating a provider not enabled on the workspace is rejected.
    const disabledUpdate = await application.json<{ error: string }>(
      `/api/workspaces/${workspace.id}/provider-binaries/update`,
      {
        method: "POST",
        body: JSON.stringify({ adapter: "codex" }),
      },
      400,
    );
    expect(disabledUpdate.data.error).toBe("provider_binary_not_enabled");

    // 3. Updating copilot & opencode2 via workspace endpoint runs each native command and re-probes.
    const copilotUpdate = (await application.json<UpdateProviderBinaryResponse>(
      `/api/workspaces/${workspace.id}/provider-binaries/update`,
      {
        method: "POST",
        body: JSON.stringify({ adapter: "copilot" }),
      },
    )).data;
    expect(copilotUpdate).toMatchObject({
      updated: true,
      previousVersion: "1.0.100",
      command: "copilot update",
      exitCode: 0,
      binary: {
        adapter: "copilot",
        installedVersion: "1.0.129",
        latestVersion: "1.0.129",
        status: "up_to_date",
      },
    });

    const opencodeUpdate = (await application.json<UpdateProviderBinaryResponse>(
      `/api/workspaces/${workspace.id}/provider-binaries/update`,
      {
        method: "POST",
        body: JSON.stringify({ adapter: "opencode2" }),
      },
    )).data;
    expect(opencodeUpdate).toMatchObject({
      updated: true,
      previousVersion: "2.6.0",
      command: "opencode2 upgrade",
      exitCode: 0,
      binary: {
        adapter: "opencode2",
        installedVersion: "2.7.0",
        latestVersion: "2.7.0",
        status: "up_to_date",
      },
    });

    // 4. Execution host endpoint checks all 4 providers and surfaces native command errors.
    const hostStatus = (await application.json<ProviderBinariesStatusResponse>(
      localHostBinariesPath,
    )).data;
    const byAdapter = new Map(hostStatus.binaries.map((item) => [item.adapter, item]));
    expect(byAdapter.get("copilot")?.status).toBe("up_to_date");
    expect(byAdapter.get("opencode2")?.status).toBe("up_to_date");
    expect(byAdapter.get("codex")).toMatchObject({
      installedVersion: "0.180.0",
      latestVersion: "0.180.0",
      status: "up_to_date",
      updateCommand: "codex update",
    });
    expect(byAdapter.get("claude")).toMatchObject({
      installedVersion: "2.1.300",
      latestVersion: "2.1.358",
      status: "update_available",
      updateCommand: "claude update",
    });

    const claudeUpdate = (await application.json<UpdateProviderBinaryResponse>(
      `${localHostBinariesPath}/update`,
      {
        method: "POST",
        body: JSON.stringify({ adapter: "claude" }),
      },
    )).data;
    expect(claudeUpdate.updated).toBe(false);
    expect(claudeUpdate.exitCode).toBe(1);
    expect(claudeUpdate.command).toBe("claude update");
    expect(claudeUpdate.output).toContain("Simulated claude update failure");
    expect(claudeUpdate.binary.installedVersion).toBe("2.1.300");
    expect(claudeUpdate.binary.status).toBe("update_available");

    // 5. Refresh flag bypasses registry cache and picks up newly published versions.
    registry.versions["@openai/codex"] = "0.181.0";
    const cachedCheck = (await application.json<ProviderBinariesStatusResponse>(
      localHostBinariesPath,
    )).data;
    expect(cachedCheck.binaries.find((b) => b.adapter === "codex")?.latestVersion).toBe("0.180.0");

    const refreshedCheck = (await application.json<ProviderBinariesStatusResponse>(
      `${localHostBinariesPath}?refresh=true`,
    )).data;
    expect(refreshedCheck.binaries.find((b) => b.adapter === "codex")).toMatchObject({
      installedVersion: "0.180.0",
      latestVersion: "0.181.0",
      status: "update_available",
    });
  } finally {
    registry.stop();
    await application.cleanup();
  }
});

test.concurrent("enrolled Mesh worker checks and updates provider binaries via native commands", async () => {
  const registry = startFakeNpmRegistry({
    "@github/copilot": "1.0.129",
    "@openai/codex": "0.181.0",
    "@opencode/cli": "2.7.0",
    "@anthropic-ai/claude-code": "2.1.358",
  });
  const root = await mkdtemp(join(tmpdir(), "clanky-mesh-binaries-"));
  const workerBinDir = join(root, "worker-bin");
  const workerStateDir = join(root, "worker-state");
  const controllerHome = join(root, "controller-home");
  const workerHome = join(root, "worker-home");
  const nodes: ManagedMeshNode[] = [];

  try {
    await Promise.all([
      installFakeProviderBinaries(workerBinDir, workerStateDir),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(workerHome, { mode: 0o700 }),
    ]);
    const command = await compiledClankyCommand();

    const startups = [
      startMeshNode({
        role: "controller",
        command,
        environment: {
          HOME: controllerHome,
          npm_config_registry: registry.url,
          BASH_ENV: undefined,
          ENV: undefined,
        },
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "binaries-mesh-worker",
        environment: {
          HOME: workerHome,
          PATH: `${workerBinDir}${delimiter}${process.env["PATH"] ?? ""}`,
          BASH_ENV: undefined,
          ENV: undefined,
        },
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
    ] as const;

    await Promise.allSettled(startups);
    const [controller, worker] = await Promise.all(startups);
    await enrollMeshWorker(controller, worker);

    const hosts = await pollUntil(
      async (signal) => await meshJsonRequest<Array<{ ref: { kind: string; nodeId?: string } }>>(
        controller,
        "/api/execution-hosts",
        { signal },
      ),
      (response) => response.status === 200
        && response.body.some((entry) => entry.ref.kind === "mesh"),
      {
        description: "enrolled mesh worker host",
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      },
    );
    const meshHost = hosts.body.find((entry) => entry.ref.kind === "mesh")!;
    const basePath = `/api/execution-hosts/mesh/${encodeURIComponent(meshHost.ref.nodeId!)}/provider-binaries`;

    const check = await meshJsonRequest<ProviderBinariesStatusResponse>(controller, basePath);
    expect(check.status).toBe(200);
    const codex = check.body.binaries.find((entry) => entry.adapter === "codex");
    expect(codex).toMatchObject({
      adapter: "codex",
      installed: true,
      installedVersion: "0.180.0",
      latestVersion: "0.181.0",
      status: "update_available",
      updateCommand: "codex update",
      canUpdate: true,
    });

    const update = await meshJsonRequest<UpdateProviderBinaryResponse>(
      controller,
      `${basePath}/update`,
      {
        method: "POST",
        body: { adapter: "codex" },
      },
    );
    expect(update.status).toBe(200);
    expect(update.body).toMatchObject({
      updated: true,
      previousVersion: "0.180.0",
      command: "codex update",
      exitCode: 0,
      binary: {
        adapter: "codex",
        installedVersion: "0.181.0",
        latestVersion: "0.181.0",
        status: "up_to_date",
      },
    });
  } finally {
    registry.stop();
    await runMeshCleanup([
      ...nodes.map((node) => () => stopMeshNode(node)),
      () => rm(root, { recursive: true, force: true }),
    ]);
  }
}, MESH_OPERATION_TIMEOUT_MS);

test.concurrent("updates Clanky-managed runtimes via staged npm prefix across all providers and isolates shared registry cancellation", async () => {
  const registry = startFakeNpmRegistry(
    {
      "@github/copilot": "1.0.129",
      "@openai/codex": "0.181.0",
      "@opencode/cli": "2.7.0",
      "@anthropic-ai/claude-code": "2.1.358",
    },
    { delayMs: 250 },
  );
  const application = await E2EApplication.create();
  try {
    const runtimeRoot = join(application.runDirectory, "runtime");
    const runtimeBinDir = join(runtimeRoot, "bin");
    const fakeNpmBinDir = join(application.runDirectory, "fake-npm-bin");
    const stateDir = join(application.runDirectory, "fake-state");
    await mkdir(runtimeBinDir, { recursive: true });
    await mkdir(fakeNpmBinDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const nativeUpdateMarker = join(stateDir, "native-update-called");
    const failClaudeMarker = join(stateDir, "fail-claude-npm");
    const slowCodexMarker = join(stateDir, "slow-codex-npm");
    const codexStageStartedMarker = join(stateDir, "codex-stage-started");

    const managedFixtures = [
      {
        adapter: "copilot",
        pkg: "@github/copilot",
        executable: "copilot",
        linkName: "copilot",
        initialVersion: "1.0.100",
        updatedVersion: "1.0.129",
        versionFormat: (ver: string) => `GitHub Copilot CLI ${ver}`,
      },
      {
        adapter: "codex",
        pkg: "@openai/codex",
        executable: "codex",
        linkName: "codex",
        initialVersion: "0.180.0",
        updatedVersion: "0.181.0",
        versionFormat: (ver: string) => `codex-cli ${ver}`,
      },
      {
        adapter: "opencode2",
        pkg: "@opencode/cli",
        executable: "opencode",
        linkName: "opencode2",
        initialVersion: "2.6.7",
        updatedVersion: "2.7.0",
        versionFormat: (ver: string) => `opencode v${ver}`,
      },
      {
        adapter: "claude",
        pkg: "@anthropic-ai/claude-code",
        executable: "claude",
        linkName: "claude",
        initialVersion: "2.1.357",
        updatedVersion: "2.1.358",
        versionFormat: (ver: string) => `${ver} (Claude Code)`,
      },
    ] as const;

    for (const fixture of managedFixtures) {
      const prefixDir = join(runtimeRoot, `${fixture.adapter}-linux-x64`);
      const binDir = join(prefixDir, "node_modules", ".bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(
        join(prefixDir, "package.json"),
        JSON.stringify({
          name: "clanky-workspace-runtime",
          private: true,
          allowScripts: { [fixture.pkg]: true },
        }),
        "utf8",
      );
      await writeExecutable(
        join(binDir, fixture.executable),
        `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf '%s\\n' '${fixture.versionFormat(fixture.initialVersion)}'
  exit 0
fi
printf '%s %s\\n' '${fixture.adapter}' "$*" >> '${nativeUpdateMarker}'
exit 99
`,
      );
      await symlink(
        `../${fixture.adapter}-linux-x64/node_modules/.bin/${fixture.executable}`,
        join(runtimeBinDir, fixture.linkName),
      );
    }

    await writeExecutable(
      join(fakeNpmBinDir, "npm"),
      `#!/bin/sh
set -eu
prefix=""
pkg_spec=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)
      prefix="$2"
      shift 2
      ;;
    install|--omit=dev|--no-audit|--no-fund)
      shift
      ;;
    *)
      pkg_spec="$1"
      shift
      ;;
  esac
done
if [ -z "$prefix" ] || [ -z "$pkg_spec" ]; then
  echo "Unexpected npm args" >&2
  exit 2
fi
pkg="\${pkg_spec%@latest}"
node -e '
const fs = require("node:fs");
const manifest = JSON.parse(fs.readFileSync(process.argv[1] + "/package.json", "utf8"));
if (manifest.name !== "clanky-workspace-runtime" || manifest.allowScripts?.[process.argv[2]] !== true) {
  console.error("Missing allowScripts manifest in staged prefix");
  process.exit(3);
}
' "$prefix" "$pkg"
if [ "$pkg" = "@anthropic-ai/claude-code" ] && [ -f '${failClaudeMarker}' ]; then
  echo "Simulated managed npm install failure for claude" >&2
  exit 1
fi
if [ "$pkg" = "@openai/codex" ] && [ -f '${slowCodexMarker}' ]; then
  mkdir -p "$prefix/node_modules/partial"
  printf 'started' > '${codexStageStartedMarker}'
  exec sleep 30
fi
case "$pkg_spec" in
  "@github/copilot@latest") exe="copilot"; line="GitHub Copilot CLI 1.0.129" ;;
  "@openai/codex@latest") exe="codex"; line="codex-cli 0.181.0" ;;
  "@opencode/cli@latest") exe="opencode"; line="opencode v2.7.0" ;;
  "@anthropic-ai/claude-code@latest") exe="claude"; line="2.1.358 (Claude Code)" ;;
  *) echo "Unexpected package spec: $pkg_spec" >&2; exit 4 ;;
esac
mkdir -p "$prefix/node_modules/.bin"
cat > "$prefix/node_modules/.bin/$exe" <<EOF
#!/bin/sh
set -eu
if [ "\\\${1:-}" = "--version" ]; then
  printf '%s\\n' '$line'
  exit 0
fi
printf 'unexpected-post-update\\n' >> '${nativeUpdateMarker}'
exit 99
EOF
chmod 755 "$prefix/node_modules/.bin/$exe"
printf 'Installed %s into %s\\n' "$pkg_spec" "$prefix"
`,
    );

    await writeFile(failClaudeMarker, "1", "utf8");

    await application.start({
      env: {
        PATH: `${fakeNpmBinDir}${delimiter}${runtimeBinDir}${delimiter}${application.providerBinDirectory}${delimiter}${process.env["PATH"] ?? ""}`,
        npm_config_registry: registry.url,
      },
    });

    const localHost = (await application.json<Array<{ ref: { kind: string; nodeId?: string } }>>(
      "/api/execution-hosts",
    )).data.find((entry) => entry.ref.kind === "local");
    expect(localHost?.ref.nodeId).toBeTruthy();
    const localHostBinariesPath =
      `/api/execution-hosts/local/${encodeURIComponent(localHost!.ref.nodeId!)}/provider-binaries`;

    // 1. Concurrent cold-cache checks: cancelling the first request must not fail the second.
    const abortFirst = new AbortController();
    const firstRequest = fetch(`${application.baseUrl}${localHostBinariesPath}`, {
      signal: abortFirst.signal,
    }).catch(() => null);
    await Bun.sleep(40);
    const secondRequest = application.json<ProviderBinariesStatusResponse>(localHostBinariesPath);
    await Bun.sleep(20);
    abortFirst.abort();
    await firstRequest;

    const hostStatus = (await secondRequest).data;
    const byAdapter = new Map(hostStatus.binaries.map((entry) => [entry.adapter, entry]));

    // 2. All four Clanky-managed providers expose managed npm prefix updates.
    for (const fixture of managedFixtures) {
      expect(byAdapter.get(fixture.adapter)).toMatchObject({
        adapter: fixture.adapter,
        installed: true,
        installedVersion: fixture.initialVersion,
        latestVersion: fixture.updatedVersion,
        status: "update_available",
        canUpdate: true,
        updateCommand: `npm install ${fixture.pkg}@latest`,
        updateUnavailableReason: null,
      });
    }

    // 3. A failed managed npm install preserves the existing runtime and cleans up staging dirs.
    const failedClaude = (await application.json<UpdateProviderBinaryResponse>(
      `${localHostBinariesPath}/update`,
      {
        method: "POST",
        body: JSON.stringify({ adapter: "claude" }),
      },
    )).data;
    expect(failedClaude).toMatchObject({
      updated: false,
      previousVersion: "2.1.357",
      command: "npm install @anthropic-ai/claude-code@latest",
      exitCode: 1,
      binary: {
        adapter: "claude",
        installed: true,
        installedVersion: "2.1.357",
        status: "update_available",
      },
    });
    expect(failedClaude.output).toContain("Simulated managed npm install failure for claude");

    // 4. Cancelling an in-progress managed npm install cleans up its staging directory.
    await writeFile(slowCodexMarker, "1", "utf8");
    const abortUpdate = new AbortController();
    const cancelledUpdate = application.request(`${localHostBinariesPath}/update`, {
      method: "POST",
      body: JSON.stringify({ adapter: "codex" }),
      signal: abortUpdate.signal,
    }).catch(() => null);
    await pollUntil(
      async () => await Bun.file(codexStageStartedMarker).exists(),
      (started) => started,
      { description: "managed codex npm staging start", timeoutMs: 5_000, intervalMs: 25 },
    );
    abortUpdate.abort();
    await cancelledUpdate;
    await pollUntil(
      async () => (await readdir(runtimeRoot)).filter((entry) => entry.startsWith(".update-") || entry.startsWith(".previous-")),
      (leftovers) => leftovers.length === 0,
      { description: "managed staging cleanup after SIGTERM", timeoutMs: 5_000, intervalMs: 25 },
    );
    await rm(slowCodexMarker, { force: true });

    // 5. Clearing the failure allows all four managed providers to update atomically.
    await rm(failClaudeMarker, { force: true });
    for (const fixture of managedFixtures) {
      const updated = await pollUntil(
        async () => {
          const response = await application.request(`${localHostBinariesPath}/update`, {
            method: "POST",
            body: JSON.stringify({ adapter: fixture.adapter }),
          });
          if (response.status === 409) {
            await response.body?.cancel().catch(() => {});
            return null;
          }
          expect(response.status).toBe(200);
          return await response.json() as UpdateProviderBinaryResponse;
        },
        (result): result is UpdateProviderBinaryResponse => result !== null,
        { description: `managed update for ${fixture.adapter}`, timeoutMs: 5_000, intervalMs: 25 },
      );
      expect(updated).toMatchObject({
        updated: true,
        previousVersion: fixture.initialVersion,
        command: `npm install ${fixture.pkg}@latest`,
        exitCode: 0,
        binary: {
          adapter: fixture.adapter,
          installed: true,
          installedVersion: fixture.updatedVersion,
          latestVersion: fixture.updatedVersion,
          status: "up_to_date",
        },
      });
    }

    expect(await Bun.file(nativeUpdateMarker).exists()).toBe(false);
    const runtimeEntries = await readdir(runtimeRoot);
    expect(runtimeEntries.filter((entry) => entry.startsWith(".update-") || entry.startsWith(".previous-"))).toEqual([]);
  } finally {
    registry.stop();
    await application.cleanup();
  }
});
