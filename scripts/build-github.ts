/**
 * Dispatch a rolling GitHub Actions binary build from the remote default branch.
 *
 * Defaults to `auto` (detecting `core` vs `full` from desktop-impacting changes
 * since the last published full desktop build), with explicit `core` or `full`
 * overrides.
 */

import { z } from "zod";
import {
  detectGithubBuildScope,
  type RequestedBuildScope,
} from "./github-build-scope";
import { github } from "./release-version";

const workflow = "binary-release.yml";
const requestedScopeSchema = z.enum(["auto", "core", "full"]);

const dispatchResponseSchema = z.object({
  workflow_run_id: z.number().int().positive(),
  html_url: z.string().url().optional(),
});

const usage = "Usage: bun run build:github [auto|core|full]";

export function parseBuildGithubScopeArg(argv: readonly string[]): RequestedBuildScope {
  if (argv.length > 1) {
    throw new Error(usage);
  }
  if (argv.length === 0) {
    return "auto";
  }
  const parsed = requestedScopeSchema.safeParse(argv[0]?.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`Invalid build scope "${argv[0]}". ${usage}`);
  }
  return parsed.data;
}

async function main(): Promise<void> {
  const requestedScope = parseBuildGithubScopeArg(Bun.argv.slice(2));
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

  const commit = await github([
    "api", `repos/${repository}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha",
  ]);
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the remote default branch to a commit SHA.");
  }

  console.log(`Repository: ${repository}`);
  console.log(`Source: ${branch} (${commit})`);

  if (requestedScope === "auto") {
    const decision = await detectGithubBuildScope(repository, commit);
    if (decision.baseRevision) {
      console.log(`Published desktop build: ${decision.baseRevision}`);
    }
    console.log(`Predicted scope for ${commit.slice(0, 7)}: ${decision.scope} (${decision.reason})`);
    if (decision.matchedFiles.length > 0) {
      const preview = decision.matchedFiles.slice(0, 10);
      const suffix = decision.matchedFiles.length > preview.length
        ? ` (+${decision.matchedFiles.length - preview.length} more)`
        : "";
      console.log(`Desktop-impacting files: ${preview.join(", ")}${suffix}`);
    }
    console.log("Dispatching scope=auto so the workflow resolves against the exact checked-out revision.");
  } else {
    console.log(`Scope: ${requestedScope} (manual override)`);
  }

  const dispatch = dispatchResponseSchema.parse(JSON.parse(await github([
    "api", `repos/${repository}/actions/workflows/${workflow}/dispatches`,
    "--method", "POST",
    "--header", "X-GitHub-Api-Version: 2026-03-10",
    "--raw-field", `ref=${branch}`,
    "-F", "return_run_details=true",
    "--raw-field", `inputs[scope]=${requestedScope}`,
  ])));
  const url = dispatch.html_url ?? `https://github.com/${repository}/actions/runs/${dispatch.workflow_run_id}`;
  console.log(`Started GitHub build: ${url}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`GitHub build dispatch failed: ${String(error)}`);
    process.exitCode = 1;
  }
}
