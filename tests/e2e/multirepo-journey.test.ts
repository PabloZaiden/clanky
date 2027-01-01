import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import { requireCommand } from "./support/process";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface Chat {
  config: { id: string };
  state: {
    status: string;
    error?: { message: string };
    worktree?: {
      worktreePath?: string;
      group?: {
        branch: string;
        repositories: Array<{ name: string; baseRef: string }>;
      };
    };
  };
}

test("a multi-git workspace discovers repositories and isolates each chat in its own repository group", async () => {
  const app = await E2EApplication.create();
  try {
    const root = join(app.runDirectory, "group");
    await mkdir(root);
    await app.start();
    const host = (await app.json<Array<{ ref: { kind: string } }>>("/api/execution-hosts"))
      .data.find(({ ref }) => ref.kind === "local")?.ref;
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = (await app.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Repository group", directory: root, executionHost: host, workspaceType: "multi-git",
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const git = async (directory: string, ...args: string[]) =>
      (await requireCommand(["git", "-C", directory, ...args], { cwd: root })).stdout.trim();
    async function commitFile(directory: string, file: string, content = file) {
      await writeFile(join(directory, file), content);
      await git(directory, "add", "--", file);
      await git(directory, "-c", "user.name=Clanky E2E", "-c", "user.email=e2e@clanky.test", "commit", "-m", file);
    }
    async function addRepository(name: string, branch: string) {
      const source = join(app.runDirectory, `source-${name}`);
      await git(root, "init", "-b", branch, source);
      await commitFile(source, "readme", name);
      const directory = join(root, name);
      await git(root, "clone", "--", source, directory);
      return directory;
    }

    const first = await addRepository("first", "main");
    const second = await addRepository("second", "trunk");
    const repositories = (await app.json<Array<{ name: string; defaultRef: string | null }>>(
      `/api/git/repositories?workspaceId=${workspace.id}`,
    )).data;
    expect(repositories.map(({ name, defaultRef }) => ({ name, defaultRef }))).toEqual([
      { name: "first", defaultRef: "refs/remotes/origin/main" },
      { name: "second", defaultRef: "refs/remotes/origin/trunk" },
    ]);

    const model = (await app.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.find(({ connected }) => connected);
    if (!model) throw new Error("No fixture model available");

    const { data: chat } = await app.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: workspace.id, useWorktree: true,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201);
    const path = `/api/chats/${chat.config.id}`;
    const prepared = await pollUntil(
      async (signal) => (await app.json<Chat>(path, { signal })).data,
      ({ state }) => Boolean(state.worktree?.worktreePath) || state.status === "failed",
      {
        description: `repository group for ${chat.config.id}`,
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
        formatLastObserved: ({ state }) => JSON.stringify({ status: state.status, error: state.error }),
      },
    );
    const worktree = prepared.state.worktree?.worktreePath;
    const group = prepared.state.worktree?.group;
    if (!worktree || !group) throw new Error(prepared.state.error?.message ?? "Missing repository group");
    expect(group.repositories.map(({ name }) => name)).toEqual(["first", "second"]);
    for (const repo of ["first", "second"]) {
      expect(await git(join(worktree, repo), "branch", "--show-current")).toBe(group.branch);
    }

    await writeFile(join(worktree, "second", "readme"), "changed");
    expect(await readFile(join(second, "readme"), "utf8")).toBe("second");
    const changes = (await app.json<Array<{ path: string }>>(`${path}/diff?repository=second`)).data;
    expect(changes.map(({ path }) => path)).toEqual(["readme"]);
    expect((await app.json(`${path}/diff?repository=first`)).data).toEqual([]);

    await app.json(path, { method: "DELETE" });
    await app.json(`/api/trash/${chat.config.id}`, { method: "DELETE" });
    for (const repo of [first, second]) {
      expect(await git(repo, "worktree", "list")).not.toContain(worktree);
    }
  } catch (error) {
    console.error(await app.diagnostics());
    throw error;
  } finally {
    await app.cleanup();
  }
});
