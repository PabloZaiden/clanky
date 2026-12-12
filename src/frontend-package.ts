/**
 * Build and serve the static frontend alignment package shared by GitHub Pages,
 * native app bundles, and the controller `/api/frontend/*` endpoint.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_APP_CLIENT_CONFIG_PATH,
  type WebAppClientBootstrap,
} from "@pablozaiden/webapp/contracts";
import type { WebAppBrowserBuild } from "@pablozaiden/webapp/build";
import { renderPagesChooser } from "./pages-site";
import { CLANKY_VERSION } from "./version";

export const FRONTEND_BUILD_INFO_PATH = "build-info.json";
export const FRONTEND_MANIFEST_PATH = "frontend-update.json";
const REVISION_PATTERN = /^[a-f0-9]{40}$/;
const COMPILED_CLIENT_SYMBOL = Symbol.for("webapp.compiledClient");
const COMPILED_PUBLIC_ASSETS_SYMBOL = Symbol.for("webapp.compiledPublicAssets");

export interface FrontendPackageFile {
  readonly path: string;
  readonly contentType: string;
  readonly content: Uint8Array;
}

export interface FrontendPackageManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface FrontendPackageManifest {
  readonly revision: string;
  readonly version: string;
  readonly files: readonly FrontendPackageManifestFile[];
}

export interface FrontendPackageBuildInfo {
  readonly revision: string;
  readonly version: string;
  readonly builtAt: string;
  readonly update: {
    readonly manifest: typeof FRONTEND_MANIFEST_PATH;
    readonly bytes: number;
    readonly sha256: string;
  };
}

export interface FrontendPackage {
  readonly buildInfo: FrontendPackageBuildInfo;
  readonly manifest: FrontendPackageManifest;
  readonly files: ReadonlyMap<string, FrontendPackageFile>;
}

export interface EmbeddedFrontendPackageMeta {
  readonly revision: string;
  readonly builtAt: string;
  readonly faviconSvgBase64: string;
  readonly privacyFiles: ReadonlyArray<{
    readonly path: string;
    readonly contentType: string;
    readonly body: string;
  }>;
}

export interface BuildFrontendPackageInput {
  readonly version: string;
  readonly revision: string;
  readonly builtAt?: string;
  readonly desktop?: boolean;
  readonly clientArtifacts: ReadonlyArray<FrontendPackageFile>;
  readonly faviconSvg: Uint8Array;
  readonly privacyFiles: ReadonlyArray<FrontendPackageFile>;
}

const encoder = new TextEncoder();

function sha256Hex(content: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

function contentTypeForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function normalizeRelativePackagePath(rawPath: string): string {
  const decoded = decodeURIComponent(rawPath);
  const stripped = decoded.replace(/^\/+/, "");
  if (!stripped || stripped.includes("\0") || stripped.includes("\\")) {
    throw new Error(`Invalid frontend package asset path: ${rawPath}`);
  }
  const segments = stripped.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid frontend package asset path segment: ${rawPath}`);
  }
  return segments.join("/");
}

export function buildFrontendPackage(input: BuildFrontendPackageInput): FrontendPackage {
  const version = input.version.trim();
  if (!version) {
    throw new Error("Frontend package version must be non-empty.");
  }
  const revision = input.revision.trim();
  if (!REVISION_PATTERN.test(revision)) {
    throw new Error(`Frontend package revision must be a 40-character lowercase hex SHA; received ${JSON.stringify(revision)}.`);
  }
  const builtAt = input.builtAt ?? new Date().toISOString();
  const desktop = input.desktop ?? false;
  const clientConfigRelPath = WEB_APP_CLIENT_CONFIG_PATH.replace(/^\/+/, "");

  const files = new Map<string, FrontendPackageFile>();
  const putFile = (path: string, contentType: string, content: Uint8Array): void => {
    const normalized = normalizeRelativePackagePath(path);
    files.set(normalized, { path: normalized, contentType, content });
  };

  for (const artifact of input.clientArtifacts) {
    const relPath = normalizeRelativePackagePath(artifact.path);
    putFile(`api/${relPath}`, artifact.contentType, artifact.content);
    putFile(`collaboration/${relPath}`, artifact.contentType, artifact.content);
  }

  const remoteBootstrap: WebAppClientBootstrap = { mode: "remote", version };
  putFile(
    `api/${clientConfigRelPath}`,
    "application/json; charset=utf-8",
    encoder.encode(JSON.stringify(remoteBootstrap)),
  );
  const collaborationBootstrap: WebAppClientBootstrap = { mode: "external", version };
  putFile(
    `collaboration/${clientConfigRelPath}`,
    "application/json; charset=utf-8",
    encoder.encode(JSON.stringify(collaborationBootstrap)),
  );

  putFile("favicon.svg", "image/svg+xml", input.faviconSvg);
  for (const privacyFile of input.privacyFiles) {
    const relPath = normalizeRelativePackagePath(privacyFile.path);
    putFile(`privacy/${relPath}`, privacyFile.contentType, privacyFile.content);
  }

  const chooserHtml = renderPagesChooser({
    prompt: desktop ? undefined : "Choose how to connect.",
    navigation: "Client connections",
    choices: [
      { href: "./api/", label: "Connect to an API", description: desktop ? undefined : "Use your own Clanky server." },
      { href: "./collaboration/", label: "Connect through collaboration", description: desktop ? undefined : "Connect with a controller invitation." },
    ],
    revision: desktop ? undefined : revision,
  });
  putFile("index.html", "text/html; charset=utf-8", encoder.encode(chooserHtml));

  const manifestFiles: FrontendPackageManifestFile[] = Array.from(files.keys())
    .sort()
    .map(path => {
      const entry = files.get(path)!;
      return {
        path,
        bytes: entry.content.byteLength,
        sha256: sha256Hex(entry.content),
      };
    });

  const manifest: FrontendPackageManifest = {
    revision,
    version,
    files: manifestFiles,
  };
  const manifestBytes = encoder.encode(`${JSON.stringify(manifest)}\n`);
  putFile(FRONTEND_MANIFEST_PATH, "application/json; charset=utf-8", manifestBytes);

  const buildInfo: FrontendPackageBuildInfo = {
    revision,
    version,
    builtAt,
    update: {
      manifest: FRONTEND_MANIFEST_PATH,
      bytes: manifestBytes.byteLength,
      sha256: sha256Hex(manifestBytes),
    },
  };
  const buildInfoBytes = encoder.encode(`${JSON.stringify(buildInfo, null, 2)}\n`);
  putFile(FRONTEND_BUILD_INFO_PATH, "application/json; charset=utf-8", buildInfoBytes);

  return { buildInfo, manifest, files };
}

export function deriveFallbackRevision(
  version: string,
  clientArtifacts: ReadonlyArray<FrontendPackageFile>,
): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${version}\0`);
  const sorted = [...clientArtifacts].sort((left, right) => left.path.localeCompare(right.path));
  for (const artifact of sorted) {
    hasher.update(`${artifact.path}\0${sha256Hex(artifact.content)}\n`);
  }
  return hasher.digest("hex").slice(0, 40);
}

export function resolveGitRevision(options?: { envRevision?: string }): string | undefined {
  const envCandidate = (
    options?.envRevision
    ?? process.env["CLANKY_REVISION"]
    ?? process.env["GITHUB_SHA"]
    ?? ""
  ).trim();
  if (REVISION_PATTERN.test(envCandidate)) {
    return envCandidate;
  }
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode === 0) {
      const head = result.stdout.toString().trim();
      if (REVISION_PATTERN.test(head)) {
        return head;
      }
    }
  } catch {
    // Git may not be installed or `.git` may be absent in container builds.
  }
  return undefined;
}

export function collectClientArtifactsFromBrowserBuild(build: WebAppBrowserBuild): FrontendPackageFile[] {
  const artifacts: FrontendPackageFile[] = [];
  for (const asset of build.assets) {
    artifacts.push({
      path: normalizeRelativePackagePath(asset.path),
      contentType: asset.contentType,
      content: asset.content,
    });
  }
  for (const bundle of build.publicAssetBundles) {
    for (const asset of bundle.artifacts) {
      artifacts.push({
        path: normalizeRelativePackagePath(asset.path),
        contentType: asset.contentType,
        content: asset.content,
      });
    }
  }
  return artifacts;
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

export function collectCompiledClientArtifacts(): FrontendPackageFile[] | undefined {
  const compiledClient = (globalThis as { [key: symbol]: unknown })[COMPILED_CLIENT_SYMBOL];
  if (compiledClient === undefined) {
    return undefined;
  }
  if (typeof compiledClient !== "object" || compiledClient === null) {
    throw new Error("Invalid compiled client metadata.");
  }
  const clientAssets = (compiledClient as { assets?: unknown }).assets;
  if (!Array.isArray(clientAssets)) {
    throw new Error("Compiled client metadata is missing assets.");
  }
  const artifacts: FrontendPackageFile[] = [];
  for (const item of clientAssets) {
    if (typeof item !== "object" || item === null) {
      throw new Error("Invalid compiled client asset entry.");
    }
    const record = item as { path?: unknown; contentType?: unknown; body?: unknown };
    if (
      typeof record.path !== "string"
      || typeof record.contentType !== "string"
      || typeof record.body !== "string"
    ) {
      throw new Error("Invalid compiled client asset fields.");
    }
    artifacts.push({
      path: normalizeRelativePackagePath(record.path),
      contentType: record.contentType,
      content: decodeBase64(record.body),
    });
  }

  const compiledPublic = (globalThis as { [key: symbol]: unknown })[COMPILED_PUBLIC_ASSETS_SYMBOL];
  if (compiledPublic && typeof compiledPublic === "object") {
    const bundles = (compiledPublic as { bundles?: unknown }).bundles;
    if (Array.isArray(bundles)) {
      for (const bundle of bundles) {
        if (!bundle || typeof bundle !== "object") continue;
        const bundleArtifacts = (bundle as { artifacts?: unknown }).artifacts;
        if (!Array.isArray(bundleArtifacts)) continue;
        for (const asset of bundleArtifacts) {
          if (!asset || typeof asset !== "object") continue;
          const record = asset as { path?: unknown; contentType?: unknown; body?: unknown };
          if (
            typeof record.path === "string"
            && typeof record.contentType === "string"
            && typeof record.body === "string"
          ) {
            artifacts.push({
              path: normalizeRelativePackagePath(record.path),
              contentType: record.contentType,
              content: decodeBase64(record.body),
            });
          }
        }
      }
    }
  }

  return artifacts;
}

export async function readRepoStaticFrontendExtras(repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")): Promise<{
  faviconSvg: Uint8Array;
  privacyFiles: FrontendPackageFile[];
}> {
  const faviconSvg = new Uint8Array(await Bun.file(join(repoRoot, "src", "favicon.svg")).arrayBuffer());
  const privacyDir = join(repoRoot, "assets", "privacy");
  const privacyPaths = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: privacyDir, onlyFiles: true }))).sort();
  const privacyFiles: FrontendPackageFile[] = [];
  for (const relPath of privacyPaths) {
    const content = new Uint8Array(await Bun.file(join(privacyDir, relPath)).arrayBuffer());
    privacyFiles.push({
      path: normalizeRelativePackagePath(relPath),
      contentType: contentTypeForPath(relPath),
      content,
    });
  }
  return { faviconSvg, privacyFiles };
}

export async function createEmbeddedFrontendPackageMeta(options: {
  revision: string;
  builtAt?: string;
  repoRoot?: string;
}): Promise<EmbeddedFrontendPackageMeta> {
  const { faviconSvg, privacyFiles } = await readRepoStaticFrontendExtras(options.repoRoot);
  return {
    revision: options.revision,
    builtAt: options.builtAt ?? new Date().toISOString(),
    faviconSvgBase64: Buffer.from(faviconSvg).toString("base64"),
    privacyFiles: privacyFiles.map(file => ({
      path: file.path,
      contentType: file.contentType,
      body: Buffer.from(file.content).toString("base64"),
    })),
  };
}

export async function writeFrontendPackageToDisk(pkg: FrontendPackage, outdir: string): Promise<void> {
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  for (const file of pkg.files.values()) {
    const destination = join(outdir, file.path);
    await mkdir(dirname(destination), { recursive: true });
    await Bun.write(destination, file.content);
  }
}

let cachedServerFrontendPackagePromise: Promise<FrontendPackage> | undefined;

async function synthesizeServerFrontendPackage(): Promise<FrontendPackage> {
  const compiledArtifacts = collectCompiledClientArtifacts();
  if (compiledArtifacts) {
    const rawMeta = typeof __CLANKY_FRONTEND_PACKAGE_META__ === "string"
      ? __CLANKY_FRONTEND_PACKAGE_META__
      : undefined;
    if (!rawMeta) {
      throw new Error("Standalone binary is missing embedded frontend package metadata.");
    }
    const meta = JSON.parse(rawMeta) as EmbeddedFrontendPackageMeta;
    return buildFrontendPackage({
      version: CLANKY_VERSION,
      revision: meta.revision,
      builtAt: meta.builtAt,
      desktop: false,
      clientArtifacts: compiledArtifacts,
      faviconSvg: decodeBase64(meta.faviconSvgBase64),
      privacyFiles: meta.privacyFiles.map(file => ({
        path: file.path,
        contentType: file.contentType,
        content: decodeBase64(file.body),
      })),
    });
  }

  // Dev/source runtime: build the static client package once on demand and cache it in memory.
  const { buildClient } = await import("./build-client");
  const tempOutdir = await mkdtemp(join(tmpdir(), "clanky-frontend-package-"));
  try {
    const browserBuild = await buildClient({
      outdir: tempOutdir,
      clientMode: "remote",
      version: CLANKY_VERSION,
    });
    const clientArtifacts = collectClientArtifactsFromBrowserBuild(browserBuild);
    const { faviconSvg, privacyFiles } = await readRepoStaticFrontendExtras();
    const revision = resolveGitRevision() ?? deriveFallbackRevision(CLANKY_VERSION, clientArtifacts);
    return buildFrontendPackage({
      version: CLANKY_VERSION,
      revision,
      desktop: false,
      clientArtifacts,
      faviconSvg,
      privacyFiles,
    });
  } finally {
    await rm(tempOutdir, { recursive: true, force: true });
  }
}

export function getServerFrontendPackage(): Promise<FrontendPackage> {
  if (!cachedServerFrontendPackagePromise) {
    cachedServerFrontendPackagePromise = synthesizeServerFrontendPackage().catch(error => {
      cachedServerFrontendPackagePromise = undefined;
      throw error;
    });
  }
  return cachedServerFrontendPackagePromise;
}
