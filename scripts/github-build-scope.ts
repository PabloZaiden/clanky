/**
 * Auto-detect whether a rolling GitHub build needs `full` (including macOS and
 * Linux desktop apps) or can run as `core` (Docker, CLIs, and Pages only).
 *
 * Desktop apps align their web UI against the connected controller via
 * `/api/frontend/*`, so `full` is only required automatically when changes
 * since the last aligned desktop publication affect the desktop native shell,
 * desktop build/signing/updater tooling, or pre-connection chooser/packaging.
 */

import { z } from "zod";
import { linuxDesktopBuildVersion } from "./linux-desktop-version";
import { github } from "./release-version";

export type BuildScope = "core" | "full";
export type RequestedBuildScope = "auto" | BuildScope;

export interface CompareFileEntry {
  readonly filename: string;
  readonly previous_filename?: string | null;
}

export interface BuildScopeDecision {
  readonly scope: BuildScope;
  readonly baseRevision: string | null;
  readonly matchedFiles: readonly string[];
  readonly reason: string;
}

export const GITHUB_COMPARE_FILE_LIMIT = 300;

const SAFE_ASSET_NAME = /^[A-Za-z0-9._+-]+$/;
const LINUX_FEED_ASSET = "clanky-linux-desktop-update.json";

const IOS_ONLY_NATIVE_PATHS = new Set([
  "native/Configuration/iOS.plist",
  "native/Clanky.xcodeproj/xcshareddata/xcschemes/Clanky-iOS.xcscheme",
  "native/Shared/Assets.xcassets/AppIcon.appiconset/ios-1024.png",
]);

const IOS_ONLY_NATIVE_PREFIXES = [
  "native/Configuration/ios-assets/",
] as const;

const DESKTOP_PATH_PREFIXES = [
  "assets/privacy/",
] as const;

const DESKTOP_EXACT_PATHS = new Set([
  ".devcontainer/install-apple-toolchain.sh",
  ".github/workflows/binary-release.yml",
  "scripts/apple-build-settings.ts",
  "scripts/apple-distribution.ts",
  "scripts/build-apple.ts",
  "scripts/build-linux-desktop.ts",
  "scripts/linux-desktop-checksum.ts",
  "scripts/linux-desktop-version.ts",
  "scripts/macos-appcast.ts",
  "scripts/macos-build-uuid.py",
  "scripts/macos-distribution.ts",
  "scripts/macos-update-metadata.ts",
  "scripts/publish-linux-desktop.ts",
  "scripts/sparkle.ts",
  "scripts/verify-apple-frontend.ts",
  "scripts/verify-arm64-macho.ts",
  "src/build-pages.ts",
  "src/favicon.svg",
  "src/frontend-package.ts",
  "src/pages-site.ts",
]);

const macDesktopUpdateSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.literal("latest"),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  archive: z.string().regex(/^Clanky-v[0-9A-Za-z.+-]+-macos-arm64-notarized\.zip$/),
});

const linuxDesktopFeedSchema = z.object({
  version: z.string().min(1),
  platforms: z.object({
    "linux-x86_64": z.object({ url: z.string().url() }),
    "linux-aarch64": z.object({ url: z.string().url() }),
  }),
});

const latestReleaseAssetsSchema = z.object({
  assets: z.array(z.string()),
});

const compareResponseSchema = z.object({
  status: z.string(),
  files: z.array(z.object({
    filename: z.string(),
    previous_filename: z.string().nullish(),
  })),
});

export function isDesktopImpactingPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/^(?:\.\/|\/)+/, "");
  if (normalized.startsWith("native/")) {
    if (IOS_ONLY_NATIVE_PATHS.has(normalized)) return false;
    if (IOS_ONLY_NATIVE_PREFIXES.some(prefix => normalized.startsWith(prefix))) return false;
    return true;
  }
  if (DESKTOP_PATH_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
    return true;
  }
  return DESKTOP_EXACT_PATHS.has(normalized);
}

function assetBasenameFromUrl(url: string): string | null {
  try {
    const segment = new URL(url).pathname.split("/").pop();
    return segment ? decodeURIComponent(segment) : null;
  } catch {
    return null;
  }
}

export function resolveDesktopBaseRevision(input: {
  readonly macMetadataRaw: unknown;
  readonly linuxFeedRaw: unknown;
  readonly assetNames: readonly string[];
}): { readonly revision: string } | { readonly fallbackReason: string } {
  const assets = new Set(input.assetNames);
  const macParsed = macDesktopUpdateSchema.safeParse(input.macMetadataRaw);
  if (!macParsed.success) {
    return { fallbackReason: "Published latest macOS desktop metadata is invalid." };
  }
  const mac = macParsed.data;
  if (!assets.has(mac.archive)) {
    return { fallbackReason: `Published macOS desktop archive ${mac.archive} is missing from latest.` };
  }

  const linuxParsed = linuxDesktopFeedSchema.safeParse(input.linuxFeedRaw);
  if (!linuxParsed.success) {
    return { fallbackReason: "Published latest Linux desktop update feed is invalid." };
  }
  const linux = linuxParsed.data;
  const linuxBuildVersion = linux.version.split("+", 1)[0];
  if (linuxBuildVersion !== linuxDesktopBuildVersion(mac.version)) {
    return { fallbackReason: "Published macOS and Linux desktop builds are out of sync." };
  }
  for (const platform of [linux.platforms["linux-x86_64"], linux.platforms["linux-aarch64"]]) {
    const filename = assetBasenameFromUrl(platform.url);
    if (!filename || !assets.has(filename)) {
      return { fallbackReason: "Published Linux desktop AppImage assets are incomplete." };
    }
  }

  return { revision: mac.revision };
}

export function decideBuildScopeFromCompare(params: {
  readonly baseRevision: string;
  readonly targetRevision: string;
  readonly status: string;
  readonly files: readonly CompareFileEntry[];
}): BuildScopeDecision {
  const baseShort = params.baseRevision.slice(0, 7);
  const targetShort = params.targetRevision.slice(0, 7);

  if (params.baseRevision === params.targetRevision) {
    return {
      scope: "core",
      baseRevision: params.baseRevision,
      matchedFiles: [],
      reason: `Target commit ${targetShort} already matches the published desktop build.`,
    };
  }

  if (params.status !== "ahead" && params.status !== "identical") {
    return {
      scope: "full",
      baseRevision: params.baseRevision,
      matchedFiles: [],
      reason: `Published desktop build ${baseShort} is not an ancestor of ${targetShort} (${params.status}); falling back to full.`,
    };
  }

  if (params.files.length >= GITHUB_COMPARE_FILE_LIMIT) {
    return {
      scope: "full",
      baseRevision: params.baseRevision,
      matchedFiles: [],
      reason: `Diff since ${baseShort} reached GitHub's ${GITHUB_COMPARE_FILE_LIMIT}-file compare limit; falling back to full.`,
    };
  }

  const matched = new Set<string>();
  for (const file of params.files) {
    if (isDesktopImpactingPath(file.filename)) {
      matched.add(file.filename);
    }
    if (file.previous_filename && isDesktopImpactingPath(file.previous_filename)) {
      matched.add(file.previous_filename);
    }
  }
  const matchedFiles = [...matched].sort();
  if (matchedFiles.length > 0) {
    return {
      scope: "full",
      baseRevision: params.baseRevision,
      matchedFiles,
      reason: `Desktop-impacting changes found since ${baseShort}.`,
    };
  }

  return {
    scope: "core",
    baseRevision: params.baseRevision,
    matchedFiles: [],
    reason: `No desktop-impacting changes since ${baseShort}.`,
  };
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function detectGithubBuildScope(
  repository: string,
  targetRevision: string,
): Promise<BuildScopeDecision> {
  const latestLine = await github([
    "api",
    `repos/${repository}/releases?per_page=100`,
    "--paginate",
    "--jq",
    '.[] | select(.tag_name == "latest") | {assets: [.assets[]? | .name]} | @json',
  ]);
  const firstLine = latestLine.split("\n").find(Boolean);
  if (!firstLine) {
    return {
      scope: "full",
      baseRevision: null,
      matchedFiles: [],
      reason: "No published latest release found; building full.",
    };
  }

  const { assets } = latestReleaseAssetsSchema.parse(JSON.parse(firstLine));
  const macAssets = assets.filter(name => name.endsWith("-macos-arm64-update.json"));
  if (macAssets.length !== 1 || !SAFE_ASSET_NAME.test(macAssets[0]!)) {
    return {
      scope: "full",
      baseRevision: null,
      matchedFiles: [],
      reason: macAssets.length === 0
        ? "No published latest macOS desktop build found; building full."
        : "Published latest macOS desktop metadata is ambiguous; building full.",
    };
  }
  if (!assets.includes(LINUX_FEED_ASSET)) {
    return {
      scope: "full",
      baseRevision: null,
      matchedFiles: [],
      reason: "No published latest Linux desktop update feed found; building full.",
    };
  }

  const [macText, linuxText] = await Promise.all([
    github(["release", "download", "latest", "--repo", repository, "--pattern", macAssets[0]!, "--output", "-"]),
    github(["release", "download", "latest", "--repo", repository, "--pattern", LINUX_FEED_ASSET, "--output", "-"]),
  ]);

  const base = resolveDesktopBaseRevision({
    macMetadataRaw: parseJsonOrNull(macText),
    linuxFeedRaw: parseJsonOrNull(linuxText),
    assetNames: assets,
  });
  if ("fallbackReason" in base) {
    return {
      scope: "full",
      baseRevision: null,
      matchedFiles: [],
      reason: `${base.fallbackReason} Building full.`,
    };
  }

  if (base.revision === targetRevision) {
    return decideBuildScopeFromCompare({
      baseRevision: base.revision,
      targetRevision,
      status: "identical",
      files: [],
    });
  }

  const compare = compareResponseSchema.parse(JSON.parse(await github([
    "api",
    `repos/${repository}/compare/${base.revision}...${targetRevision}`,
    "--jq",
    "{status, files: [.files[]? | if .previous_filename then {filename, previous_filename} else {filename} end]}",
  ])));

  return decideBuildScopeFromCompare({
    baseRevision: base.revision,
    targetRevision,
    status: compare.status,
    files: compare.files,
  });
}

if (import.meta.main) {
  const [revision, repository, ...extra] = Bun.argv.slice(2);
  if (
    !revision || !repository || extra.length
    || !/^[a-f0-9]{40}$/.test(revision)
    || !/^[\w.-]+\/[\w.-]+$/.test(repository)
  ) {
    throw new Error("Usage: bun scripts/github-build-scope.ts <revision> <repository>");
  }
  const decision = await detectGithubBuildScope(repository, revision);
  console.error(`Auto-detected build scope: ${decision.scope} (${decision.reason})`);
  if (decision.matchedFiles.length > 0) {
    const preview = decision.matchedFiles.slice(0, 10);
    const suffix = decision.matchedFiles.length > preview.length
      ? ` (+${decision.matchedFiles.length - preview.length} more)`
      : "";
    console.error(`Desktop-impacting files: ${preview.join(", ")}${suffix}`);
  }
  console.log(decision.scope);
}
