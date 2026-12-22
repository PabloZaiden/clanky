import { expect, test } from "bun:test";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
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
    worktree?: { worktreePath?: string; group?: { branch: string; repositories: Array<{
      name: string; baseRef: string; baseCommit: string; branch?: string; baseSyncWarning?: string;
    }> } };
  };
}

test("a workspace discovers new repositories and gives each chat its own repository group", async () => {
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
    const readRepositories = async () => (await app.json<Array<{ name: string; defaultRef: string | null }>>(
      `/api/git/repositories?workspaceId=${workspace.id}`,
    )).data;
    expect(await readRepositories()).toEqual([]);

    const git = async (directory: string, ...args: string[]) =>
      (await requireCommand(["git", "-C", directory, ...args], { cwd: root })).stdout.trim();
    async function commitFile(directory: string, file: string, content = file) {
      await writeFile(join(directory, file), content);
      await git(directory, "add", "--", file);
      await git(directory, "-c", "user.name=Clanky E2E", "-c", "user.email=e2e@clanky.test", "commit", "-m", file);
    }
    async function commitTip(directory: string, file: string): Promise<string> {
      await commitFile(directory, file);
      return await git(directory, "rev-parse", "HEAD");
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
    await git(second, "switch", "-c", "feature");
    await commitFile(second, "readme", "feature");
    await git(second, "switch", "trunk");
    await writeFile(join(root, ".settings"), "workspace copy", { mode: 0o600 });
    const repositories = await readRepositories();
    expect(repositories.map(({ name, defaultRef }) => ({ name, defaultRef }))).toEqual([
      { name: "first", defaultRef: "refs/remotes/origin/main" }, { name: "second", defaultRef: "refs/remotes/origin/trunk" },
    ]);

    const model = (await app.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.find(({ connected }) => connected);
    if (!model) throw new Error("No fixture model available");
    const request = {
      workspaceId: workspace.id, useWorktree: true,
      model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    };
    const localTrunk = [{ repository: "second", ref: "refs/heads/trunk" }];
    const saveBases = await app.json<{ repositoryBases: Array<{ identity: string }> }>(`/api/workspaces/${workspace.id}`, {
      method: "PUT",
      body: JSON.stringify({ repositoryBases: [{ repository: "second", ref: "refs/heads/feature" }] }),
    });
    expect(saveBases.data.repositoryBases[0]?.identity).toBeTruthy();

    async function createGroup(options: {
      quick?: boolean; repositoryBases?: Array<{ repository: string; ref: string; useSelectedBranch?: boolean }>;
    } = {}) {
      const { data: chat } = await app.json<Chat>("/api/chats", {
        method: "POST", body: JSON.stringify({ ...request, ...options }),
      }, 201);
      const path = `/api/chats/${chat.config.id}`;
      const prepared = await pollUntil(async (signal) => (await app.json<Chat>(path, { signal })).data,
        ({ state }) => Boolean(state.worktree?.worktreePath) || state.status === "failed", {
          description: `repository group for ${chat.config.id}`, timeoutMs: LIFECYCLE_TIMEOUT_MS,
          formatLastObserved: ({ state }) => JSON.stringify({ status: state.status, error: state.error }),
        });
      const worktree = prepared.state.worktree?.worktreePath;
      const group = prepared.state.worktree?.group;
      if (!worktree || !group) throw new Error(prepared.state.error?.message ?? "Missing repository group");
      return { id: chat.config.id, path, group, worktree };
    }
    async function deleteChat(id: string) {
      await app.json(`/api/chats/${id}`, { method: "DELETE" });
      await app.json(`/api/trash/${id}`, { method: "DELETE" });
    }

    const hook = join(second, ".git", "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const failed = (await app.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify(request),
    }, 201)).data;
    const failure = await pollUntil(async (signal) => (await app.json<Chat>(`/api/chats/${failed.config.id}`, { signal })).data,
      (entry) => entry.state.status === "failed", {
        description: "failed group preparation to finish", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: JSON.stringify,
      });
    expect(failure.state.error?.message).toContain("second");
    expect(failure.state.worktree?.worktreePath).toBeUndefined();
    for (const repo of [first, second]) expect(await git(repo, "worktree", "list")).not.toContain(failed.config.id);
    await deleteChat(failed.config.id);
    await unlink(hook);

    const updatedMain = await commitTip(join(app.runDirectory, "source-first"), "remote-update");
    const { id, path, worktree, group } = await createGroup();
    expect(group.repositories.map(({ baseRef }) => baseRef)).toEqual(["refs/remotes/origin/main", "refs/heads/feature"]);
    expect(await git(first, "rev-parse", "HEAD")).toBe(updatedMain);
    expect(await git(first, "branch", "--show-current")).toBe("main");
    expect(await readFile(join(first, "remote-update"), "utf8")).toBe("remote-update");
    expect(await readFile(join(worktree, "first", "remote-update"), "utf8")).toBe("remote-update");
    expect(await readFile(join(worktree, "second", "readme"), "utf8")).toBe("feature");
    for (const repo of ["first", "second"]) {
      expect(await git(join(worktree, repo), "branch", "--show-current")).toBe(group.branch);
    }
    expect(await readFile(join(worktree, ".settings"), "utf8")).toBe("workspace copy");
    expect((await stat(join(worktree, ".settings"))).mode & 0o777).toBe(0o600);
    await writeFile(join(worktree, ".settings"), "chat copy");
    await writeFile(join(worktree, "second", "readme"), "changed");
    expect(await readFile(join(root, ".settings"), "utf8")).toBe("workspace copy");
    expect(await git(second, "branch", "--show-current")).toBe("trunk");
    const changes = (await app.json<Array<{ path: string }>>(`${path}/diff?repository=second`)).data;
    expect(changes.map(({ path }) => path)).toEqual(["readme"]);
    expect((await app.json(`${path}/diff?repository=first`)).data).toEqual([]);
    await app.json(`${path}/diff`, {}, 409);
    const third = await addRepository("third", "main");
    expect((await readRepositories()).map(({ name }) => name)).toEqual(["first", "second", "third"]);
    expect((await app.json<Chat>(path)).data.state.worktree?.group?.repositories).toHaveLength(2);
    const shared = (await app.json<Chat>(`${path}/new-here`, { method: "POST" }, 201)).data;
    expect(shared.state.worktree?.worktreePath).toBe(worktree);
    await app.json(`/api/workspaces/${workspace.id}`, { method: "DELETE" }, 409);
    await app.json(path, { method: "DELETE" });
    await app.json(`/api/trash/${id}`, { method: "DELETE" }, 409);
    await deleteChat(shared.config.id);
    expect(await readFile(join(worktree, ".settings"), "utf8")).toBe("chat copy");
    await app.json(`/api/trash/${id}/restore`, { method: "POST" });
    expect(await readFile(join(worktree, ".settings"), "utf8")).toBe("chat copy");
    await deleteChat(id);
    expect(await Bun.file(join(worktree, ".settings")).exists()).toBe(false);
    for (const repo of [first, second]) expect(await git(repo, "worktree", "list")).not.toContain(worktree);

    const code = `export default async function run(ctx) {
      const read = await ctx.workspace.exec("cat", [".settings", "second/readme"]);
      if (read.exitCode !== 0 || !read.stdout.includes("workspace copysecond")) throw new Error("Missing isolated files");
      const branch = await ctx.workspace.exec("git", ["-C", "second", "branch", "--show-current"]);
      if (branch.exitCode !== 0 || !branch.stdout.startsWith("chat-")) throw new Error("Missing worktree branch");
    }`;
    const automationRequest = { ...request, repositoryBases: localTrunk, code };
    const testResult = (await app.json<{ status: string; error?: string }>("/api/automations/code/test", {
      method: "POST", body: JSON.stringify(automationRequest),
    })).data;
    expect(testResult.status, testResult.error).toBe("completed");
    const automation = (await app.json<{ config: { id: string; repositoryBases: { identity: string }[] } }>("/api/automations", {
      method: "POST",
      body: JSON.stringify({
        ...automationRequest, name: "Read a group", prompt: "Read the worktree group", enabled: false,
        schedule: { startAtLocal: "2025-01-01T00:00", timezone: "UTC", interval: { value: 1, unit: "days" } },
      }),
    }, 201)).data;
    expect(automation.config.repositoryBases[0]?.identity).toBeTruthy();
    const run = (await app.json<{ id: string }>(`/api/automations/${automation.config.id}/run`, { method: "POST" }, 202)).data;
    const runPath = `/api/automation-runs/${run.id}`;
    const finished = await pollUntil(async (signal) => (await app.json<{ status: string }>(runPath, { signal })).data,
      (entry) => ["completed", "failed", "skipped"].includes(entry.status), {
        description: "automation run to complete", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: JSON.stringify,
      });
    expect(finished.status, JSON.stringify(finished)).toBe("completed");
    await app.json(`/api/automations/${automation.config.id}`, { method: "DELETE" });

    await writeFile(join(first, "readme"), "dirty source edit");
    const dirtyRemoteTip = await commitTip(join(app.runDirectory, "source-first"), "remote-while-dirty");
    await git(second, "switch", "feature");
    const inactiveRemoteTip = await commitTip(join(app.runDirectory, "source-second"), "remote-while-inactive");
    await git(third, "switch", "-c", "original-active");
    const thirdCheckout = join(app.runDirectory, "third-other-worktree");
    await git(third, "worktree", "add", thirdCheckout, "main");
    const occupiedTip = await git(thirdCheckout, "rev-parse", "HEAD");
    const thirdSource = join(app.runDirectory, "source-third");
    const occupiedRemoteTip = await commitTip(thirdSource, "remote-while-occupied");

    const synced = await createGroup({ repositoryBases: localTrunk });
    const bases = synced.group.repositories;
    expect(await git(first, "rev-parse", "HEAD")).toBe(updatedMain);
    expect(await readFile(join(first, "readme"), "utf8")).toBe("dirty source edit");
    expect(bases[0]).toMatchObject({ name: "first", baseCommit: dirtyRemoteTip });
    expect(bases[0]?.baseSyncWarning).toBeTruthy();
    expect(await git(second, "rev-parse", "trunk")).toBe(inactiveRemoteTip);
    expect(await git(second, "branch", "--show-current")).toBe("feature");
    expect(await Bun.file(join(second, "remote-while-inactive")).exists()).toBe(false);
    expect(bases[1]).toMatchObject({ name: "second", baseCommit: inactiveRemoteTip });
    expect(bases[1]?.baseSyncWarning).toBeUndefined();
    expect(await git(thirdCheckout, "rev-parse", "HEAD")).toBe(occupiedTip);
    expect(bases[2]).toMatchObject({ name: "third", baseCommit: occupiedRemoteTip });
    expect(bases[2]?.baseSyncWarning).toBeTruthy();
    await deleteChat(synced.id);

    await git(first, "restore", "readme");
    const divergentTip = await commitTip(first, "local-only");
    await app.json("/api/preferences/quick-chat", {
      method: "PUT", body: JSON.stringify({ workspaceId: workspace.id, useWorktree: true, model: request.model }),
    });
    await commitFile(join(app.runDirectory, "source-second"), "after-last-fetch");
    const quick = await createGroup({ quick: true, repositoryBases: localTrunk });
    expect(await git(second, "rev-parse", "trunk")).toBe(inactiveRemoteTip);
    expect(quick.group.repositories[1]?.baseCommit).toBe(inactiveRemoteTip);
    expect(quick.group.repositories.every(({ baseSyncWarning }) => baseSyncWarning === undefined)).toBe(true);
    await deleteChat(quick.id);

    await git(thirdSource, "branch", "remote-direct");
    await git(third, "branch", "mismatched-local");
    await git(thirdSource, "branch", "mismatched-local");
    await git(third, "fetch", "origin");
    await app.json("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        ...request,
        repositoryBases: [{ repository: "third", ref: "refs/remotes/origin/mismatched-local", useSelectedBranch: true }],
      }),
    }, 409);

    const direct = await createGroup({
      repositoryBases: [
        { repository: "second", ref: "refs/heads/feature", useSelectedBranch: true },
        { repository: "third", ref: "refs/remotes/origin/remote-direct", useSelectedBranch: true },
      ],
    });
    expect(await git(first, "rev-parse", "HEAD")).toBe(divergentTip);
    expect(direct.group.repositories[0]?.baseCommit).toBe(dirtyRemoteTip);
    expect(direct.group.repositories[0]?.baseSyncWarning).toBeTruthy();
    expect(direct.group.repositories.map(({ name, branch }) => ({ name, branch }))).toEqual([
      { name: "first", branch: undefined },
      { name: "second", branch: "feature" },
      { name: "third", branch: "remote-direct" },
    ]);
    expect(await git(join(direct.worktree, "first"), "branch", "--show-current")).toBe(direct.group.branch);
    expect(await git(join(direct.worktree, "second"), "branch", "--show-current")).toBe("feature");
    expect(await git(join(direct.worktree, "third"), "branch", "--show-current")).toBe("remote-direct");
    expect(await git(third, "for-each-ref", "--format=%(upstream)", "refs/heads/remote-direct")).toBe("refs/remotes/origin/remote-direct");
    const directCommit = await commitTip(join(direct.worktree, "second"), "direct-commit");
    expect(await git(second, "rev-parse", "refs/heads/feature")).toBe(directCommit);
    const directDiff = (await app.json<Array<{ path: string }>>(`${direct.path}/diff?repository=second`)).data;
    expect(directDiff.map(({ path }) => path)).toEqual(["direct-commit"]);
    await deleteChat(direct.id);
    expect(await git(second, "rev-parse", "refs/heads/feature")).toBe(directCommit);
    expect(await git(third, "rev-parse", "--verify", "refs/heads/remote-direct")).toBeTruthy();

    await app.json(`/api/workspaces/${workspace.id}`, { method: "DELETE" });
    expect(await git(second, "branch", "--show-current")).toBe("feature");
  } catch (error) {
    console.error(await app.diagnostics());
    throw error;
  } finally {
    await app.cleanup();
  }
}, 120_000);
