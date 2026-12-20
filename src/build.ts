import { buildWebAppBinary, getBunCompileTargetFromArgs } from "@pablozaiden/webapp/build";
import { buildClient } from "./build-client";
import {
  collectClientArtifactsFromBrowserBuild,
  createEmbeddedFrontendPackageMeta,
  deriveFallbackRevision,
  resolveGitRevision,
} from "./frontend-package";
import { CLANKY_VERSION } from "./version";

const target = getBunCompileTargetFromArgs();
const releaseTarget = target?.startsWith("bun-") ? target.slice("bun-".length) : target;
const outfile = releaseTarget ? `dist/clanky-${releaseTarget}` : "dist/clanky";

const client = await buildClient();
const clientArtifacts = collectClientArtifactsFromBrowserBuild(client);
const frontendRevision = resolveGitRevision() ?? deriveFallbackRevision(CLANKY_VERSION, clientArtifacts);
const frontendPackageMeta = await createEmbeddedFrontendPackageMeta({
  revision: frontendRevision,
});

await buildWebAppBinary({
  entrypoint: "src/index.ts",
  outfile,
  target,
  web: { client },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    __CLANKY_FRONTEND_PACKAGE_META__: JSON.stringify(JSON.stringify(frontendPackageMeta)),
  },
});
