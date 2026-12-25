import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { git } from "./support/git";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface MetadataResponse {
  file: { path: string };
}

async function writeFixtureFile(root: string, relativePath: string, content = "export {};\n"): Promise<void> {
  const fullPath = join(root, relativePath);
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

test("resolves bare and partial transcript file links via metadata fallback in git and non-git workspaces", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) {
      throw new Error("Local execution host unavailable");
    }

    const gitDir = join(application.runDirectory, "git-repo");
    await writeFixtureFile(gitDir, ".gitignore", "ignored-dir/\n");
    await writeFixtureFile(gitDir, "src/components/markdown-table.tsx", "export const table = true;\n");
    await writeFixtureFile(gitDir, "src/components/log-viewer/tool-entry.tsx", "export const tool = true;\n");
    await writeFixtureFile(gitDir, "src/app/(auth)/page.tsx", "export default function Page() {}\n");
    await writeFixtureFile(gitDir, "src/app/[id]/route.ts", "export function GET() {}\n");
    await writeFixtureFile(gitDir, "app/Config.ts", "export const upper = true;\n");
    await writeFixtureFile(gitDir, "src/nested/config.ts", "export const lower = true;\n");
    await writeFixtureFile(gitDir, "translations/utils.ts", "export const shallow = true;\n");
    await writeFixtureFile(gitDir, "src/deep/utils.ts", "export const deep = true;\n");
    await writeFixtureFile(gitDir, "ui/index.ts", "export const short = true;\n");
    await writeFixtureFile(gitDir, "src/index.ts", "export const longer = true;\n");
    await writeFixtureFile(gitDir, "aaa/shared.ts", "export const first = true;\n");
    await writeFixtureFile(gitDir, "bbb/shared.ts", "export const second = true;\n");
    await writeFixtureFile(gitDir, " spaced/lead-space.ts", "export const spaced = true;\n");
    await writeFixtureFile(gitDir, "cli", "#!/bin/sh\n");
    await writeFixtureFile(gitDir, "src/cli/commands.ts", "export const commands = true;\n");
    await git(gitDir, ["init", "-q"]);
    await git(gitDir, ["config", "user.email", "test@example.com"]);
    await git(gitDir, ["config", "user.name", "Test"]);
    await git(gitDir, ["add", "."]);
    await git(gitDir, ["commit", "-q", "-m", "initial"]);

    // Untracked and gitignored files added after commit
    await writeFixtureFile(gitDir, "src/utils/untracked-helper.ts", "export const untracked = true;\n");
    await writeFixtureFile(gitDir, "ignored-dir/ignored-secret.ts", "export const ignored = true;\n");

    const createWorkspace = async (name: string, directory: string, workspaceType: "git" | "directory") =>
      (await application.json<{ id: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name, directory, executionHost: host.ref, workspaceType,
          allowWorktrees: false, allowClankyContext: false,
          serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
        }),
      }, 201)).data;
    const gitWorkspace = await createWorkspace("Git fallback repo", gitDir, "git");

    const getMetadata = async (workspaceId: string, path: string, resolveFallback?: boolean) => {
      const params = new URLSearchParams({ path });
      if (resolveFallback) {
        params.set("resolveFallback", "true");
      }
      return await application.request(`/api/workspaces/${workspaceId}/files/metadata?${params.toString()}`);
    };

    const expectResolved = async (workspaceId: string, query: string, expected: string) => {
      const response = await getMetadata(workspaceId, query, true);
      expect(response.status, query).toBe(200);
      const metadata: MetadataResponse = await response.json();
      expect(metadata.file.path, query).toBe(expected);
    };

    // Without resolveFallback, bare filename misses with 404
    expect((await getMetadata(gitWorkspace.id, "markdown-table.tsx")).status).toBe(404);
    await expectResolved(gitWorkspace.id, "src/components/markdown-table.tsx", "src/components/markdown-table.tsx");

    // Tracked bare filename & partial suffix
    await expectResolved(gitWorkspace.id, "markdown-table.tsx", "src/components/markdown-table.tsx");
    await expectResolved(gitWorkspace.id, "log-viewer/tool-entry.tsx", "src/components/log-viewer/tool-entry.tsx");

    // Untracked file resolves, gitignored file stays hidden
    await expectResolved(gitWorkspace.id, "untracked-helper.ts", "src/utils/untracked-helper.ts");
    expect((await getMetadata(gitWorkspace.id, "ignored-secret.ts", true)).status).toBe(404);

    // Special path characters (parentheses and brackets) are escaped safely
    await expectResolved(gitWorkspace.id, "(auth)/page.tsx", "src/app/(auth)/page.tsx");
    await expectResolved(gitWorkspace.id, "[id]/route.ts", "src/app/[id]/route.ts");

    // Auto-tiebreaking: case-sensitive > depth > length > lexicographical
    await expectResolved(gitWorkspace.id, "config.ts", "src/nested/config.ts");
    await expectResolved(gitWorkspace.id, "markdown-TABLE.tsx", "src/components/markdown-table.tsx");
    await expectResolved(gitWorkspace.id, "utils.ts", "translations/utils.ts");
    await expectResolved(gitWorkspace.id, "index.ts", "ui/index.ts");
    await expectResolved(gitWorkspace.id, "shared.ts", "aaa/shared.ts");

    // Leading spaces in directory names are preserved verbatim
    await expectResolved(gitWorkspace.id, "lead-space.ts", " spaced/lead-space.ts");

    // ENOTDIR on direct lookup (regular file "cli" at root) still falls back to src/cli/commands.ts
    await expectResolved(gitWorkspace.id, "cli/commands.ts", "src/cli/commands.ts");

    // Safety bounds & missing files
    expect((await getMetadata(gitWorkspace.id, "../missing-outside.ts", true)).status).toBe(404);
    expect((await getMetadata(gitWorkspace.id, "/nonexistent-abs.ts", true)).status).toBe(404);
    expect((await getMetadata(gitWorkspace.id, "does-not-exist.ts", true)).status).toBe(404);

    // Git search failure inside a valid Git repo propagates instead of falling back to tree walk (and never leaks .gitignore entries)
    await writeFile(join(gitDir, ".git/index"), "not-a-valid-git-index", "utf8");
    const brokenGitRes = await getMetadata(gitWorkspace.id, "ignored-secret.ts", true);
    expect(brokenGitRes.status).toBe(500);

    // Non-Git directory workspace falls back to walkDirectoryTree
    const plainDir = join(application.runDirectory, "plain-dir");
    await writeFixtureFile(plainDir, "notes/summary.md", "# Summary\n");
    await writeFixtureFile(plainDir, "deep/nested/report.md", "# Deep\n");
    await writeFixtureFile(plainDir, "top/report.md", "# Shallow\n");
    await writeFixtureFile(plainDir, "node_modules/pkg/ignored-mod.ts", "export {};\n");

    const plainWorkspace = await createWorkspace("Plain fallback dir", plainDir, "directory");
    await expectResolved(plainWorkspace.id, "summary.md", "notes/summary.md");
    await expectResolved(plainWorkspace.id, "report.md", "top/report.md");

    expect((await getMetadata(plainWorkspace.id, "ignored-mod.ts", true)).status).toBe(404);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
}, LIFECYCLE_TIMEOUT_MS);
