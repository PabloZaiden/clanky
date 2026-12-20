import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildWebAppBinary,
  getBunCompileTargetFromArgs,
  isHostBunCompileTarget,
  type WebAppBrowserBuild,
} from "@pablozaiden/webapp/build";
import { buildClient } from "./build-client";
import {
  collectClientArtifactsFromBrowserBuild,
  createEmbeddedFrontendPackageMeta,
  deriveFallbackRevision,
  resolveGitRevision,
} from "./frontend-package";
import { CLANKY_VERSION } from "./version";

function formatContentDerivedUuidV8(digest: Uint8Array): string {
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function computeMacosAotBuildUuid(params: {
  define: Record<string, string>;
  client: WebAppBrowserBuild;
  permissionWorkerSource: string;
  frontendPackageMetaJson: string;
}): Promise<string> {
  const bundle = await Bun.build({
    entrypoints: ["src/index.ts"],
    target: "bun",
    minify: true,
    define: {
      ...params.define,
      __WEBAPP_COMPILED__: "true",
    },
  });
  if (!bundle.success) {
    for (const log of bundle.logs) {
      console.error(log);
    }
    throw new Error("Server bundle failed while computing macOS AOT build UUID");
  }
  const digest = createHash("sha256");
  digest.update("clanky-macos-aot-uuid-v1\0");
  digest.update(`${Bun.version}\0${Bun.revision}\0${process.arch}\0${CLANKY_VERSION}\0`);
  digest.update(readFileSync(process.execPath));
  digest.update("\0");
  digest.update(params.permissionWorkerSource);
  digest.update("\0");
  digest.update(params.frontendPackageMetaJson);
  const outputs = [...bundle.outputs].sort((left, right) => left.path.localeCompare(right.path));
  for (const output of outputs) {
    digest.update(`\0out:${output.path}\0`);
    digest.update(new Uint8Array(await output.arrayBuffer()));
  }
  for (const asset of params.client.assets) {
    digest.update(`\0asset:${asset.path}\0${asset.contentType}\0${asset.kind}\0${asset.role}\0`);
    digest.update(asset.content);
  }
  for (const publicBundle of params.client.publicAssetBundles) {
    digest.update(`\0public:${publicBundle.entry}\0`);
    for (const artifact of publicBundle.artifacts) {
      digest.update(`\0artifact:${artifact.path}\0${artifact.contentType}\0${artifact.kind}\0`);
      digest.update(artifact.content);
    }
  }
  return formatContentDerivedUuidV8(digest.digest());
}

async function prepareMacosAotCarrier(params: {
  define: Record<string, string>;
  client: WebAppBrowserBuild;
  permissionWorkerSource: string;
  frontendPackageMetaJson: string;
}): Promise<{ carrierDir: string; carrierPath: string }> {
  const buildUuid = await computeMacosAotBuildUuid(params);
  const carrierDir = mkdtempSync(join(tmpdir(), "clanky-bun-carrier-"));
  const carrierPath = join(carrierDir, "bun");
  try {
    copyFileSync(process.execPath, carrierPath);
    chmodSync(carrierPath, 0o755);
    const uuidHelper = resolve(import.meta.dir, "../scripts/macos-build-uuid.py");
    const result = Bun.spawnSync(["python3", uuidHelper, "--set-uuid", buildUuid, carrierPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      const stderr = new TextDecoder().decode(result.stderr).trim();
      throw new Error(`Failed to assign macOS AOT carrier build UUID (${String(result.exitCode)}): ${stderr}`);
    }
    return { carrierDir, carrierPath };
  } catch (error) {
    rmSync(carrierDir, { recursive: true, force: true });
    throw error;
  }
}

const target = getBunCompileTargetFromArgs();
const releaseTarget = target?.startsWith("bun-") ? target.slice("bun-".length) : target;
const outfile = releaseTarget ? `dist/clanky-${releaseTarget}` : "dist/clanky";
// The shared webapp builder compiles one server entrypoint, so embed the worker
// bundle so both AOT and cross-compiled non-AOT binaries can spawn it.
const permissionWorkerBuild = await Bun.build({
  entrypoints: ["src/core/macos-worker-permissions.worker.ts"],
  target: "bun",
  format: "esm",
  minify: true,
});
if (!permissionWorkerBuild.success) {
  for (const log of permissionWorkerBuild.logs) {
    console.error(log);
  }
  throw new Error("macOS worker permission preflight build failed");
}
const permissionWorkerOutput = permissionWorkerBuild.outputs[0];
if (!permissionWorkerOutput) {
  throw new Error("macOS worker permission preflight build produced no output");
}
const permissionWorkerSource = await permissionWorkerOutput.text();

const client = await buildClient();
const clientArtifacts = collectClientArtifactsFromBrowserBuild(client);
const frontendRevision = resolveGitRevision() ?? deriveFallbackRevision(CLANKY_VERSION, clientArtifacts);
const frontendPackageMeta = await createEmbeddedFrontendPackageMeta({
  revision: frontendRevision,
});
const frontendPackageMetaJson = JSON.stringify(frontendPackageMeta);
const define = {
  "process.env.NODE_ENV": JSON.stringify("production"),
  __CLANKY_MACOS_WORKER_PERMISSION_PREFLIGHT_SOURCE__: JSON.stringify(permissionWorkerSource),
  __CLANKY_FRONTEND_PACKAGE_META__: JSON.stringify(frontendPackageMetaJson),
};

// Bun 1.5 AOT binds the compiled image identity and stamp to the carrier's Mach-O LC_UUID at compile time.
const macosAotCarrier = process.platform === "darwin" && isHostBunCompileTarget(target)
  ? await prepareMacosAotCarrier({
      define,
      client,
      permissionWorkerSource,
      frontendPackageMetaJson,
    })
  : undefined;

try {
  await buildWebAppBinary({
    entrypoint: "src/index.ts",
    outfile,
    target,
    ...(macosAotCarrier ? { executablePath: macosAotCarrier.carrierPath } : {}),
    web: { client },
    define,
  });
} finally {
  if (macosAotCarrier) {
    rmSync(macosAotCarrier.carrierDir, { recursive: true, force: true });
  }
}
