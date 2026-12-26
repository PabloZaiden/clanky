import { z } from "zod";
import { github } from "./release-version";

if (process.argv.length > 2) {
  throw new Error("Usage: bun scripts/check-main-publication.ts");
}

const {
  GITHUB_EVENT_NAME: event,
  GITHUB_REF: ref,
  GITHUB_SHA: revision,
  GITHUB_REPOSITORY: repository,
} = process.env;
if (event !== "workflow_dispatch" || ref !== "refs/heads/main"
  || !revision || !/^[a-f0-9]{40}$/.test(revision)
  || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
  throw new Error("Main publication requires a manual workflow_dispatch run on main with valid GitHub context.");
}

const latestManifestAsset = await github([
  "api",
  `repos/${repository}/releases?per_page=100`,
  "--paginate",
  "--jq",
  '.[] | select(.tag_name == "latest") | (.assets // [])[] | select(.name == "release.json") | .id',
]);
if (latestManifestAsset) {
  const manifest = z.object({
    schemaVersion: z.literal(1),
    channel: z.literal("latest"),
    revision: z.string().regex(/^[a-f0-9]{40}$/),
  }).parse(JSON.parse(await github([
    "release", "download", "latest", "--repo", repository, "--pattern", "release.json", "--output", "-",
  ])));
  if (manifest.revision !== revision) {
    const status = await github([
      "api", `repos/${repository}/compare/${manifest.revision}...${revision}`, "--jq", ".status",
    ]);
    if (status !== "ahead" && status !== "identical") {
      throw new Error(
        `Main revision ${revision} was superseded by already-published latest revision ${manifest.revision} (${status}).`,
      );
    }
  }
}

console.log(`Publishing main ${revision}.`);
