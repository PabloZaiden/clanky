/**
 * Package both static client modes from one clean browser build for GitHub Pages
 * and native app bundles.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildClient } from "./build-client";
import {
  buildFrontendPackage,
  collectClientArtifactsFromBrowserBuild,
  readRepoStaticFrontendExtras,
  resolveGitRevision,
  writeFrontendPackageToDisk,
} from "./frontend-package";
import { checkPagesSize } from "./pages-site";
import { CLANKY_VERSION } from "./version";

const args = process.argv.slice(2);
const desktop = args[0] === "--desktop";
const [version = CLANKY_VERSION, ...extra] = desktop ? args.slice(1) : args;
if (extra.length || !version.trim()) {
  throw new Error("Usage: bun run build:pages [--desktop] [frontend-version]");
}
const outdir = resolve(desktop ? "dist/linux-desktop/web" : "dist/pages");
const revision = resolveGitRevision();
if (!revision) {
  throw new Error("Pages publishing requires a full Git commit SHA.");
}

const tempApiDirectory = await mkdtemp(join(tmpdir(), "clanky-pages-client-"));
try {
  const clientBuild = await buildClient({ outdir: tempApiDirectory, clientMode: "remote", version });
  const clientArtifacts = collectClientArtifactsFromBrowserBuild(clientBuild);
  const { faviconSvg, privacyFiles } = await readRepoStaticFrontendExtras();
  const pkg = buildFrontendPackage({
    version,
    revision,
    desktop,
    clientArtifacts,
    faviconSvg,
    privacyFiles,
  });
  await writeFrontendPackageToDisk(pkg, outdir);
} finally {
  await rm(tempApiDirectory, { recursive: true, force: true });
}

await checkPagesSize(outdir);
console.log(`Revision: ${revision}`);
