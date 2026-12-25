import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface MetadataResponse {
  workspaceId: string;
  file: {
    name: string;
    path: string;
    absolutePath: string;
    kind: "file" | "directory";
  };
}

async function writeFixtureFile(root: string, relativePath: string, content = "export {};\n"): Promise<void> {
  const fullPath = join(root, relativePath);
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

function runGit(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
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
    await mkdir(gitDir, { recursive: true });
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
    runGit(gitDir, ["init", "-q"]);
    runGit(gitDir, ["config", "user.email", "test@example.com"]);
    runGit(gitDir, ["config", "user.name", "Test"]);
    runGit(gitDir, ["add", "."]);
    runGit(gitDir, ["commit", "-q", "-m", "initial"]);

    // Untracked and gitignored files added after commit
    await writeFixtureFile(gitDir, "src/utils/untracked-helper.ts", "export const untracked = true;\n");
    await writeFixtureFile(gitDir, "ignored-dir/ignored-secret.ts", "export const ignored = true;\n");
    await writeFixtureFile(application.runDirectory, "outside.ts", "export const outside = true;\n");

    const gitWorkspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Git fallback repo",
        directory: gitDir,
        executionHost: host.ref,
        workspaceType: "git",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const getMetadata = async (workspaceId: string, path: string, resolveFallback?: boolean) => {
      const params = new URLSearchParams({ path });
      if (resolveFallback) {
        params.set("resolveFallback", "true");
      }
      return await application.request(`/api/workspaces/${workspaceId}/files/metadata?${params.toString()}`);
    };

    // Without resolveFallback, bare filename misses with 404
    expect((await getMetadata(gitWorkspace.id, "markdown-table.tsx")).status).toBe(404);

    // Direct exact path still resolves
    const exactRes = await getMetadata(gitWorkspace.id, "src/components/markdown-table.tsx", true);
    expect(exactRes.status).toBe(200);
    expect(((await exactRes.json()) as MetadataResponse).file.path).toBe("src/components/markdown-table.tsx");

    // Tracked bare filename & partial suffix
    const bareRes = await getMetadata(gitWorkspace.id, "markdown-table.tsx", true);
    expect(bareRes.status).toBe(200);
    expect(((await bareRes.json()) as MetadataResponse).file.path).toBe("src/components/markdown-table.tsx");

    const partialRes = await getMetadata(gitWorkspace.id, "log-viewer/tool-entry.tsx", true);
    expect(partialRes.status).toBe(200);
    expect(((await partialRes.json()) as MetadataResponse).file.path).toBe("src/components/log-viewer/tool-entry.tsx");

    // Untracked file resolves, gitignored file stays hidden
    const untrackedRes = await getMetadata(gitWorkspace.id, "untracked-helper.ts", true);
    expect(untrackedRes.status).toBe(200);
    expect(((await untrackedRes.json()) as MetadataResponse).file.path).toBe("src/utils/untracked-helper.ts");
    expect((await getMetadata(gitWorkspace.id, "ignored-secret.ts", true)).status).toBe(404);

    // Special path characters (parentheses and brackets) are escaped safely
    const parenRes = await getMetadata(gitWorkspace.id, "(auth)/page.tsx", true);
    expect(parenRes.status).toBe(200);
    expect(((await parenRes.json()) as MetadataResponse).file.path).toBe("src/app/(auth)/page.tsx");

    const bracketRes = await getMetadata(gitWorkspace.id, "[id]/route.ts", true);
    expect(bracketRes.status).toBe(200);
    expect(((await bracketRes.json()) as MetadataResponse).file.path).toBe("src/app/[id]/route.ts");

    // Auto-tiebreaking: case-sensitive > depth > length > lexicographical
    const caseRes = await getMetadata(gitWorkspace.id, "config.ts", true);
    expect(caseRes.status).toBe(200);
    expect(((await caseRes.json()) as MetadataResponse).file.path).toBe("src/nested/config.ts");

    const caseInsensitiveRes = await getMetadata(gitWorkspace.id, "markdown-TABLE.tsx", true);
    expect(caseInsensitiveRes.status).toBe(200);
    expect(((await caseInsensitiveRes.json()) as MetadataResponse).file.path).toBe("src/components/markdown-table.tsx");

    const depthRes = await getMetadata(gitWorkspace.id, "utils.ts", true);
    expect(depthRes.status).toBe(200);
    expect(((await depthRes.json()) as MetadataResponse).file.path).toBe("translations/utils.ts");

    const lengthRes = await getMetadata(gitWorkspace.id, "index.ts", true);
    expect(lengthRes.status).toBe(200);
    expect(((await lengthRes.json()) as MetadataResponse).file.path).toBe("ui/index.ts");

    const lexRes = await getMetadata(gitWorkspace.id, "shared.ts", true);
    expect(lexRes.status).toBe(200);
    expect(((await lexRes.json()) as MetadataResponse).file.path).toBe("aaa/shared.ts");

    // Leading spaces in directory names are preserved verbatim
    const spacedRes = await getMetadata(gitWorkspace.id, "lead-space.ts", true);
    expect(spacedRes.status).toBe(200);
    expect(((await spacedRes.json()) as MetadataResponse).file.path).toBe(" spaced/lead-space.ts");

    // ENOTDIR on direct lookup (regular file "cli" at root) still falls back to src/cli/commands.ts
    const enotdirRes = await getMetadata(gitWorkspace.id, "cli/commands.ts", true);
    expect(enotdirRes.status).toBe(200);
    expect(((await enotdirRes.json()) as MetadataResponse).file.path).toBe("src/cli/commands.ts");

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

    const plainWorkspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Plain fallback dir",
        directory: plainDir,
        executionHost: host.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const plainRes = await getMetadata(plainWorkspace.id, "summary.md", true);
    expect(plainRes.status).toBe(200);
    expect(((await plainRes.json()) as MetadataResponse).file.path).toBe("notes/summary.md");

    const plainTieRes = await getMetadata(plainWorkspace.id, "report.md", true);
    expect(plainTieRes.status).toBe(200);
    expect(((await plainTieRes.json()) as MetadataResponse).file.path).toBe("top/report.md");

    expect((await getMetadata(plainWorkspace.id, "ignored-mod.ts", true)).status).toBe(404);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
}, LIFECYCLE_TIMEOUT_MS);
