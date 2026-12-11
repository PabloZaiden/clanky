/**
 * Dispatch a rolling GitHub Actions binary build from the remote default branch.
 *
 * Requires an explicit scope choice (`linux` or `full`) with no default.
 */

import { z } from "zod";
import { github } from "./release-version";

const workflow = "binary-release.yml";
const scopeSchema = z.enum(["linux", "full"]);
type BuildScope = z.infer<typeof scopeSchema>;

const dispatchResponseSchema = z.object({
  workflow_run_id: z.number().int().positive(),
  html_url: z.string().url().optional(),
});

const usage = "Usage: bun run build:github <linux|full>";

function resolveScope(argv: readonly string[]): BuildScope | null {
  if (argv.length > 1) {
    throw new Error(usage);
  }
  if (argv.length === 1) {
    const parsed = scopeSchema.safeParse(argv[0]?.trim().toLowerCase());
    if (!parsed.success) {
      throw new Error(`Invalid build scope "${argv[0]}". ${usage}`);
    }
    return parsed.data;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`Build scope is required. ${usage}`);
  }

  console.log("Choose a GitHub build scope:");
  console.log("  linux - server Docker images, Linux CLIs, and Pages");
  console.log("  full  - server Docker images, Linux/macOS CLIs, macOS/Linux desktop apps, and Pages");
  while (true) {
    const answer = prompt("Build scope (linux/full; Enter to cancel):")?.trim().toLowerCase();
    if (!answer) return null;
    const parsed = scopeSchema.safeParse(answer);
    if (parsed.success) return parsed.data;
    console.error("Choose linux or full.");
  }
}

async function main(): Promise<void> {
  const scope = resolveScope(Bun.argv.slice(2));
  if (scope === null) {
    console.log("Build cancelled.");
    return;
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

  const commit = await github([
    "api", `repos/${repository}/commits/${encodeURIComponent(branch)}`, "--jq", ".sha",
  ]);
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Could not resolve the remote default branch to a commit SHA.");
  }

  console.log(`Repository: ${repository}`);
  console.log(`Source: ${branch} (${commit})`);
  console.log(`Scope: ${scope}`);

  const dispatch = dispatchResponseSchema.parse(JSON.parse(await github([
    "api", `repos/${repository}/actions/workflows/${workflow}/dispatches`,
    "--method", "POST",
    "--header", "X-GitHub-Api-Version: 2026-03-10",
    "--raw-field", `ref=${branch}`,
    "-F", "return_run_details=true",
    "--raw-field", `inputs[scope]=${scope}`,
  ])));
  const url = dispatch.html_url ?? `https://github.com/${repository}/actions/runs/${dispatch.workflow_run_id}`;
  console.log(`Started GitHub build: ${url}`);
}

try {
  await main();
} catch (error) {
  console.error(`GitHub build dispatch failed: ${String(error)}`);
  process.exitCode = 1;
}
