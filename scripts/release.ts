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
  event: z.literal("workflow_dispatch"),
  display_title: z.string().optional(),
  status: z.enum(["queued", "requested", "waiting", "pending", "in_progress", "completed"]),
  conclusion: z.string().nullable(),
  updated_at: z.iso.datetime(),
});
type PublicationRun = z.infer<typeof publicationRunSchema>;

const publicationJobSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
});
export type PublicationJob = z.infer<typeof publicationJobSchema>;

export type MainPublicationRunKind = "full" | "core" | "pending-auto";

const METADATA_JOB_NAME = "metadata";
const MACOS_BUILD_JOB_NAME = "Build macOS app";
const MACOS_PUBLISH_JOB_NAME = "Publish macOS app assets";
const LINUX_PUBLISH_JOB_NAME = "Publish Linux desktop assets";

export function classifyMainPublicationRun(
  run: Pick<PublicationRun, "display_title" | "status" | "conclusion">,
  jobs: readonly PublicationJob[] = [],
): MainPublicationRunKind {
  const title = run.display_title ?? "";
  if (title.endsWith("(full)")) return "full";
  if (title.endsWith("(core)")) return "core";
  if (!title.endsWith("(auto)")) return "core";

  const metadata = jobs.find(job => job.name === METADATA_JOB_NAME);
  const macBuild = jobs.find(job => job.name === MACOS_BUILD_JOB_NAME);
  const macPublish = jobs.find(job => job.name === MACOS_PUBLISH_JOB_NAME);
  const linuxPublish = jobs.find(job => job.name === LINUX_PUBLISH_JOB_NAME);

  if (run.status === "completed") {
    if (run.conclusion === "success") {
      return macPublish?.conclusion === "success" && linuxPublish?.conclusion === "success"
        ? "full"
        : "core";
    }
    return metadata?.conclusion === "success"
      && macBuild?.conclusion === "skipped"
      && macPublish?.conclusion === "skipped"
      && linuxPublish?.conclusion === "skipped"
      ? "core"
      : "full";
  }

  return metadata?.conclusion === "success" && macBuild?.conclusion === "skipped"
    ? "core"
    : "pending-auto";
}

async function readRunJobs(repository: string, runId: number): Promise<PublicationJob[]> {
  const raw = await github([
    "api",
    `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
    "--paginate",
    "--jq",
    ".jobs[] | {name, status, conclusion} | @json",
  ]);
  return raw.split("\n").filter(Boolean).map(line => publicationJobSchema.parse(JSON.parse(line)));
}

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
    '.workflow_runs[] | select(.event == "workflow_dispatch" and (((.display_title // "") | endswith("(full)")) or ((.display_title // "") | endswith("(auto)")))) | @json',
  ]);
  const candidates = history.split("\n").filter(Boolean)
    .map(line => publicationRunSchema.parse(JSON.parse(line)))
    .filter(run => run.head_sha === commit && run.head_branch === branch)
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at) || right.id - left.id);

  const classified: Array<{ run: PublicationRun; kind: MainPublicationRunKind }> = [];
  for (const run of candidates) {
    const jobs = (run.display_title ?? "").endsWith("(auto)")
      ? await readRunJobs(repository, run.id)
      : [];
    const kind = classifyMainPublicationRun(run, jobs);
    if (kind !== "core") {
      classified.push({ run, kind });
    }
  }

  const previous = classified.find(entry => entry.run.status !== "completed") ?? classified[0];
  if (previous?.kind === "full" && previous.run.status === "completed" && previous.run.conclusion === "success") {
    console.log(`Complete main publication already succeeded: https://github.com/${repository}/actions/runs/${previous.run.id}`);
    return;
  }

  const readRun = async (runId: number) => publicationRunSchema.parse(JSON.parse(await github([
    "api", `repos/${repository}/actions/runs/${runId}`,
  ])));

  const watchAndVerify = async (runId: number, allowAutoCoreFallback: boolean): Promise<boolean> => {
    const selected = await readRun(runId);
    if (selected.id !== runId || selected.head_sha !== commit || selected.head_branch !== branch) {
      throw new Error(`Main publication run ${runId} does not match the confirmed commit; no release was created.`);
    }
    console.log(`Waiting for complete main publication: https://github.com/${repository}/actions/runs/${runId}`);
    await github(["run", "watch", String(runId), "--repo", repository, "--exit-status", "--interval", "10"]);
    const completed = await readRun(runId);
    if (completed.id !== runId || completed.head_sha !== commit || completed.head_branch !== branch
      || completed.status !== "completed" || completed.conclusion !== "success") {
      throw new Error(`Main publication run ${runId} did not complete successfully (${completed.status}/${completed.conclusion}); no release was created.`);
    }
    if ((completed.display_title ?? "").endsWith("(auto)")) {
      const finalKind = classifyMainPublicationRun(completed, await readRunJobs(repository, runId));
      if (finalKind !== "full") {
        if (allowAutoCoreFallback) {
          console.log(`Active auto run ${runId} resolved to core; starting a full main publication...`);
          return false;
        }
        throw new Error(`Main publication run ${runId} did not publish native desktop apps; no release was created.`);
      }
    }
    return true;
  };

  if (previous && previous.run.status !== "completed") {
    const completedFull = await watchAndVerify(previous.run.id, previous.kind === "pending-auto");
    if (completedFull) {
      console.log("Complete main publication succeeded.");
      return;
    }
  }

  await assertCurrentMain(repository, branch, commit);
  console.log("Starting complete main publication (binaries, Docker, native desktop apps, and Pages)...");
  const dispatch = z.object({ workflow_run_id: z.number().int().positive() }).parse(JSON.parse(await github([
    "api", `repos/${repository}/actions/workflows/${mainPublicationWorkflow}/dispatches`,
    "--method", "POST",
    "--header", "X-GitHub-Api-Version: 2026-03-10",
    "--raw-field", `ref=${branch}`,
    "-F", "return_run_details=true",
    "--raw-field", "inputs[scope]=full",
  ])));
  await watchAndVerify(dispatch.workflow_run_id, false);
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

if (import.meta.main) {
  try {
    await release();
  } catch (error) {
    console.error(`Release failed: ${String(error)}`);
    process.exitCode = 1;
  }
}
