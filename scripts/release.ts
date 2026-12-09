/**
 * Publish a confirmed stable GitHub release from the remote default branch.
 */

import { formatVersion, github, latestVersion, nextStableTag } from "./release-version";
import { appStoreWhatsNewSchema, extractAppStoreReleaseNotes, formatAppStoreReleaseNotes } from "./app-store-release-notes";
import { z } from "zod";

const mainPublicationWorkflow = "binary-release.yml";
const publicationRunSchema = z.object({
  id: z.number().int().positive(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/),
  head_branch: z.string().min(1),
  event: z.enum(["schedule", "workflow_dispatch"]),
  display_title: z.string().optional(),
  status: z.enum(["queued", "requested", "waiting", "pending", "in_progress", "completed"]),
  conclusion: z.string().nullable(),
  updated_at: z.iso.datetime(),
});

async function assertCurrentMain(repository: string, branch: string, commit: string): Promise<void> {
  const head = await github([
    "api", `repos/${repository}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha",
  ]);
  if (head !== commit) {
    throw new Error("Main changed after the release preview; run bun run release again to confirm the new commit.");
  }
}

async function assertNextTag(repository: string, tag: string): Promise<void> {
  if (await nextStableTag(repository) !== tag) {
    throw new Error(`The UTC month or release sequence changed since the preview for ${tag}; run bun run release again.`);
  }
}

async function ensureMainPublication(repository: string, branch: string, commit: string): Promise<void> {
  await assertCurrentMain(repository, branch, commit);
  console.log(`Checking complete main publication for ${commit}...`);
  const history = await github([
    "api",
    `repos/${repository}/actions/workflows/${mainPublicationWorkflow}/runs?branch=${encodeURIComponent(branch)}&head_sha=${commit}&per_page=100`,
    "--paginate",
    "--jq",
    '.workflow_runs[] | select((.event == "schedule" or .event == "workflow_dispatch") and ((.display_title // "") | endswith("(linux)") | not)) | @json',
  ]);
  const runs = history.split("\n").filter(Boolean)
    .map(line => publicationRunSchema.parse(JSON.parse(line)))
    .filter(run => run.head_sha === commit && run.head_branch === branch && !(run.display_title ?? "").endsWith("(linux)"))
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at) || right.id - left.id);
  const previous = runs.find(run => run.status !== "completed") ?? runs[0];
  if (previous?.status === "completed" && previous.conclusion === "success") {
    console.log(`Complete main publication already succeeded: https://github.com/${repository}/actions/runs/${previous.id}`);
    return;
  }

  let runId: number;
  if (previous && previous.status !== "completed") {
    runId = previous.id;
  } else {
    await assertCurrentMain(repository, branch, commit);
    console.log("Starting complete main publication (binaries, Docker, Apple apps, and Pages)...");
    const dispatch = z.object({ workflow_run_id: z.number().int().positive() }).parse(JSON.parse(await github([
      "api", `repos/${repository}/actions/workflows/${mainPublicationWorkflow}/dispatches`,
      "--method", "POST",
      "--header", "X-GitHub-Api-Version: 2026-03-10",
      "--raw-field", `ref=${branch}`,
      "--raw-field", "inputs[scope]=full",
    ])));
    runId = dispatch.workflow_run_id;
  }

  const readRun = async () => publicationRunSchema.parse(JSON.parse(await github([
    "api", `repos/${repository}/actions/runs/${runId}`,
  ])));
  const selected = await readRun();
  if (selected.id !== runId || selected.head_sha !== commit || selected.head_branch !== branch) {
    throw new Error(`Main publication run ${runId} does not match the confirmed commit; no release was created.`);
  }
  console.log(`Waiting for complete main publication: https://github.com/${repository}/actions/runs/${runId}`);
  await github(["run", "watch", String(runId), "--repo", repository, "--exit-status", "--interval", "10"]);
  const completed = await readRun();
  if (completed.id !== runId || completed.head_sha !== commit || completed.head_branch !== branch
    || completed.status !== "completed" || completed.conclusion !== "success") {
    throw new Error(`Main publication run ${runId} did not complete successfully (${completed.status}/${completed.conclusion}); no release was created.`);
  }
  console.log("Complete main publication succeeded.");
}

async function readPreviousWhatsNew(repository: string, tag: string): Promise<string | null> {
  const body = await github(["release", "view", tag, "--repo", repository, "--json", "body", "--jq", '.body // ""']);
  const previous = appStoreWhatsNewSchema.safeParse(extractAppStoreReleaseNotes(body));
  if (previous.success) return previous.data;
  console.warn(`No valid App Store What's New in ${tag}; append and reuse are unavailable.`);
  return null;
}

function chooseWhatsNew(previousWhatsNew: string | null): string | null {
  console.log("App Store What's New must be in English and cover only changes relevant to iOS app users.");
  if (previousWhatsNew !== null) {
    console.log(`Previous App Store What's New (keep only if still accurate for this iOS release):\n${previousWhatsNew}`);
  }

  while (true) {
    let prefix = "";
    if (previousWhatsNew !== null) {
      const mode = prompt("App Store What's New (append/reuse/new; Enter to cancel):")?.trim().toLowerCase();
      if (!mode) return null;
      if (mode === "reuse") return previousWhatsNew;
      if (mode !== "append" && mode !== "new") {
        console.error("Choose append, reuse, or new.");
        continue;
      }
      if (mode === "append") prefix = `${previousWhatsNew}\n\n`;
    }

    const answer = prompt(prefix
      ? "iOS app changes to append (4000 characters total; Enter to cancel):"
      : "New App Store What's New (1-4000 characters; Enter to cancel):")?.trim();
    if (!answer) return null;
    const result = appStoreWhatsNewSchema.safeParse(prefix + answer);
    if (result.success) return result.data;
    console.error(result.error.issues.map(issue => issue.message).join("\n"));
  }
}

async function release(): Promise<void> {
  if (Bun.argv.length > 2) {
    throw new Error("Usage: bun run release (interactive; no arguments).");
  }
  if (!Bun.which("gh")) {
    throw new Error("GitHub CLI is required. Install gh and authenticate with gh auth login.");
  }

  const [repository, branch, ...extra] = (await github([
    "repo", "view",
    "--json", "nameWithOwner,defaultBranchRef",
    "--jq", ".nameWithOwner, .defaultBranchRef.name",
  ])).split("\n");
  if (!repository || !branch || branch === "null" || extra.length > 0) {
    throw new Error("Could not resolve the GitHub repository and its default branch.");
  }

  const [currentVersion, commit, tag] = await Promise.all([
    latestVersion(repository),
    github(["api", `repos/${repository}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha"]),
    nextStableTag(repository),
  ]);
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the remote default branch to a commit SHA.");
  }

  const currentTag = formatVersion(currentVersion);
  console.log(`Repository: ${repository}`);
  console.log(`Current stable release: ${currentTag}`);

  const whatsNew = chooseWhatsNew(await readPreviousWhatsNew(repository, currentTag));
  if (whatsNew === null) {
    console.log("Release cancelled.");
    return;
  }
  console.log(`\nTag and title: ${tag}`);
  console.log(`Source: ${branch} (${commit})`);
  console.log(`App Store What's New:\n${whatsNew}`);
  console.log("Description: App Store What's New and GitHub-generated release notes.");
  console.log("Before publishing, require a successful complete main build; wait for one or start it if needed.");
  console.log("Publishing triggers the binary and Docker release workflows.");
  const confirmation = prompt(`Publish ${tag}? Type yes to confirm:`);
  if (confirmation?.trim().toLowerCase() !== "yes") {
    console.log("Release cancelled.");
    return;
  }

  await assertNextTag(repository, tag);
  await ensureMainPublication(repository, branch, commit);
  await assertCurrentMain(repository, branch, commit);
  await assertNextTag(repository, tag);

  const url = await github([
    "release", "create", tag,
    "--repo", repository,
    "--target", commit,
    "--title", tag,
    "--latest",
    "--notes", formatAppStoreReleaseNotes(whatsNew),
    "--generate-notes",
  ]);
  console.log(url);
}

try {
  await release();
} catch (error) {
  console.error(`Release failed: ${String(error)}`);
  process.exitCode = 1;
}
