import { getChatWorkspaceId, type Chat } from "@/shared/chat";
import type { AutomationSource } from "@/shared/automation-workflow";
import { executionHostBindingsEqual } from "@/shared/execution-host";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { getChatExecutionHostBinding } from "./chat-history-export-service";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { executionPathsEqual, joinExecutionPath } from "./execution-path";
import { GitService } from "./git";
import { fetchDefaultRevision, gitSourceRoot, listRevisionTree, readBranchRevision, readRevisionFile } from "./git/git-source";
import { discoverRepositorySources, requireGroupRepository, requireRepositoryGroupDirectory } from "./repository-group-service";

export interface AutomationSourceListing {
  repository: string;
  kind: AutomationSource["kind"];
  directory: string;
  ref?: string;
  commit?: string;
  chatId?: string;
  chatName?: string;
  dependency?: (repository: string) => Promise<AutomationSourceListing | undefined>;
  packages: Array<{ folder: string; files: Record<string, string>; issue?: string }>;
  unchanged?: boolean;
  issue?: string;
}

export interface ReadAutomationSourcesOptions {
  isUnchangedGitSource?: (source: {
    repository: string;
    directory: string;
    ref: string;
    commit: string;
  }) => boolean;
}

type Package = AutomationSourceListing["packages"][number];
type Files = Map<string, () => Promise<string>>;
const root = ".clanky/automations";
const manifest = "automation.json";
const sourceFile = /\.(?:[mc]?ts|json|md|txt|prompt|schema)$/i;
const ignored = new Set([".git", "node_modules"]);

function unavailable(message: string) {
  return new DomainError("automation_source_unavailable", message);
}

async function readPackage(folder: string, files: Files): Promise<Package> {
  const records = await Promise.all([...files.keys()].sort().map(async (path) => {
    try {
      return { path, text: await files.get(path)!() };
    } catch {
      return { path, issue: `Could not read ${path} as a regular UTF-8 file.` };
    }
  }));
  const result: Package = { folder, files: {} };
  for (const record of records) {
    if (record.text === undefined) result.issue ??= record.issue;
    else result.files[record.path] = record.text;
  }
  return result;
}

async function readGitPackages(executor: CommandExecutor, directory: string, commit: string) {
  const entries = await listRevisionTree(executor, directory, commit, root);
  const packages = new Map<string, Files>();
  for (const entry of entries) {
    if (entry.path === root && !entry.directory) throw unavailable(`${root} is not a directory.`);
    if (!entry.path.startsWith(`${root}/`)) continue;
    const [folder, ...parts] = entry.path.slice(root.length + 1).split("/");
    if (!folder || ignored.has(folder) || parts.some((part) => ignored.has(part))) continue;
    const path = parts.join("/");
    if (!sourceFile.test(path) || (entry.directory && path !== manifest)) continue;
    const files: Files = packages.get(folder) ?? new Map();
    files.set(path, async () => {
      if (!entry.file) throw unavailable(`${path} is not a regular file.`);
      return await readRevisionFile(executor, directory, entry.id);
    });
    packages.set(folder, files);
  }
  return await Promise.all([...packages].filter(([, files]) => files.has(manifest))
    .map(([folder, files]) => readPackage(folder, files)));
}

async function readFolderPackage(executor: CommandExecutor, directory: string, folder: string): Promise<Package | null> {
  const files: Files = new Map();
  async function collect(prefix: string) {
    const entries = await executor.listDirectoryEntries(joinExecutionPath(directory, folder, prefix), { includeHidden: true });
    if (!prefix && !entries.some(({ name }) => name === manifest)) return;
    await Promise.all(entries.map(async entry => {
      if (ignored.has(entry.name)) return;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "directory" && !entry.isSymbolicLink && path !== manifest) {
        await collect(path);
      } else if (sourceFile.test(path)) {
        files.set(path, async () => {
          if (entry.kind !== "file" || entry.isSymbolicLink) throw unavailable(`${path} is not a regular file.`);
          const stream = await executor.streamFile(joinExecutionPath(directory, folder, path));
          if (!stream) throw unavailable(`${path} is missing.`);
          const bytes = await new Response(stream).arrayBuffer();
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        });
      }
    }));
  }
  try {
    await collect("");
    return files.has(manifest) ? await readPackage(folder, files) : null;
  } catch {
    return { folder, files: {}, issue: `Could not enumerate files in ${folder}.` };
  }
}

async function scanFolder(executor: CommandExecutor, directory: string): Promise<Package[]> {
  const metadata = (path: string) => executor.getFileMetadata(path, { includeContentHash: false });
  if ((await metadata(directory))?.kind !== "directory") throw unavailable("The source directory is unavailable.");
  for (const path of [".clanky", root]) {
    const info = await metadata(joinExecutionPath(directory, path));
    if (!info) return [];
    if (info.kind !== "directory" || info.isSymbolicLink) throw unavailable(`${path} is not a regular directory.`);
  }
  const base = joinExecutionPath(directory, root);
  const entries = await executor.listDirectoryEntries(base, { includeHidden: true });
  const packages = await Promise.all(entries.filter((entry) => entry.kind === "directory" && !ignored.has(entry.name))
    .map((entry) => entry.isSymbolicLink
      ? { folder: entry.name, files: {}, issue: "Expected a regular automation folder." }
      : readFolderPackage(executor, base, entry.name)));
  return packages.filter((pkg): pkg is Package => pkg !== null);
}

async function readStableFolder(executor: CommandExecutor, directory: string) {
  const before = new Map((await scanFolder(executor, directory)).map((pkg) => [pkg.folder, pkg]));
  const packages = await scanFolder(executor, directory);
  if (packages.length !== before.size || packages.some((pkg) => !before.has(pkg.folder))) {
    throw unavailable("The automation listing changed during capture.");
  }
  for (const pkg of packages) {
    if (JSON.stringify(pkg) !== JSON.stringify(before.get(pkg.folder))) {
      pkg.issue = "The automation files changed during capture.";
      pkg.files = {};
    }
  }
  return packages;
}

function openExecutor(workspace: Workspace, directory: string) {
  return executionHostService.getCommandExecutor(workspace.executionHostBinding, {
    directory,
    operationId: `automation-source:${workspace.id}:${crypto.randomUUID()}`,
    localUserId: requireExecutionOwnerUserId(),
    sshKeyTarget: { kind: "workspace", id: workspace.id },
    provider: workspace.serverSettings.agent.provider,
  });
}

async function chatDirectory(executor: CommandExecutor, chat: Chat, repository: string) {
  const worktree = chat.state.worktree;
  const group = worktree?.group;
  const session = chat.state.session?.binding?.directory;
  if (group) {
    const canonical = await requireRepositoryGroupDirectory(executor, group, worktree.worktreePath);
    const repo = group.repositories.find((repo) => repo.name === repository);
    if (!repo || (session && !executionPathsEqual(session, canonical))) {
      throw unavailable("The chat repository group changed.");
    }
    return await requireGroupRepository(executor, group, repo);
  }
  if (!chat.config.useWorktree) return session ?? worktree?.worktreePath ?? chat.config.directory;
  if (!worktree?.worktreePath) throw unavailable("The chat worktree is not ready.");
  const git = GitService.withExecutor(executor);
  const path = await git.assertCanonicalManagedWorktreePath(chat.config.directory, chat.config.id, worktree.worktreePath);
  if ((session && !executionPathsEqual(session, path)) || !await git.worktreeExists(chat.config.directory, path)
    || !executionPathsEqual(await gitSourceRoot(executor, path), path)) {
    throw unavailable("The chat worktree is no longer available.");
  }
  return path;
}

export async function readAutomationSources(
  workspace: Workspace,
  onSource: (source: AutomationSourceListing) => Promise<void>,
  context?: { chat: Chat } | { branch: string; repository?: string },
  options?: ReadAutomationSourcesOptions,
): Promise<void> {
  const chat = context && "chat" in context ? context.chat : undefined;
  const selected = context && "branch" in context ? context : undefined;
  if (selected && (workspace.workspaceType === "directory" ||
      Boolean(selected.repository) !== (workspace.workspaceType === "multi-git"))) {
    throw unavailable("Choose a branch in this workspace's Git repository.");
  }
  if (chat) {
    if (getChatWorkspaceId(chat) !== workspace.id || !executionHostBindingsEqual(workspace.executionHostBinding,
      await getChatExecutionHostBinding({ getWorkspace: async () => workspace }, chat))) {
      throw unavailable("The chat does not belong to this workspace and host.");
    }
  }

  async function observe(repository: string, directory: string, localBase?: string) {
    const branch = selected && (selected.repository ?? "") === repository ? selected.branch : undefined;
    const source: AutomationSourceListing = {
      repository, directory, packages: [],
      kind: chat ? "chat" : branch ? "branch" : workspace.workspaceType === "directory" ? "folder" : "git",
      ...(chat && { chatId: chat.config.id, chatName: chat.config.name }),
    };
    // A local executor queues commands. Give each repository its own queue so an
    // unreachable remote cannot block a sibling's fetch or its catalog update.
    let executor: CommandExecutor | undefined;
    try {
      executor = await openExecutor(workspace, directory);
      if (chat) source.directory = await chatDirectory(executor, chat, repository);
      if (source.kind === "git" || source.kind === "branch") {
        source.directory = await gitSourceRoot(executor, directory);
        const revision = branch
          ? await readBranchRevision(executor, source.directory, branch)
          : await fetchDefaultRevision(executor, source.directory, localBase);
        source.ref = revision.ref;
        source.commit = revision.commit;
        if (!selected && source.kind === "git" && options?.isUnchangedGitSource?.({
          repository,
          directory: source.directory,
          ref: revision.ref,
          commit: revision.commit,
        })) {
          source.unchanged = true;
        } else if (!selected || branch) {
          source.packages = await readGitPackages(executor, source.directory, revision.commit);
        }
      } else {
        source.packages = await readStableFolder(executor, source.directory);
      }
    } catch (error) {
      source.issue = isDomainError(error) ? error.message : "Could not read the automation source on its execution host.";
    } finally {
      if (executor) closeCommandExecutor(executor);
    }
    return source;
  }

  if (workspace.workspaceType !== "multi-git") return onSource(await observe("", chat?.config.directory ?? workspace.directory));
  if (chat) {
    const group = chat.state.worktree?.group;
    if (!group) throw unavailable("This chat has no repository group.");
    await Promise.all(group.repositories.map(async ({ name }) => onSource(await observe(name, group.sourceDirectory))));
    return;
  }
  const executor = await openExecutor(workspace, workspace.directory);
  const listing = await discoverRepositorySources(executor, workspace.directory).finally(() => closeCommandExecutor(executor));
  if (selected) {
    const repo = listing.repositories.find(item => item.name === selected.repository);
    if (!repo) throw unavailable("The selected repository is unavailable.");
    const siblings = new Map<string, Promise<AutomationSourceListing>>();
    return onSource({ ...await observe(repo.name, repo.directory), dependency: async name => {
      const item = listing.repositories.find(entry => entry.name === name);
      if (!item) return;
      const local = workspace.repositoryBases?.find(base => base.repository === name && base.identity === item.identity);
      if (!siblings.has(name)) siblings.set(name, observe(name, item.directory, local?.ref));
      return siblings.get(name);
    } });
  }
  // Resolve dependencies against this scan's observations, not another package's
  // activation. Repositories can reference each other without waiting in a cycle.
  const observations = new Map(listing.repositories.map(({ name, directory, identity }) => {
    const local = workspace.repositoryBases?.find((base) => base.repository === name && base.identity === identity);
    return [name, observe(name, directory, local?.ref)];
  }));
  await Promise.all([
    ...listing.failures.map(({ name, directory }) =>
      onSource({ repository: name, kind: "git", directory, packages: [], issue: "Could not verify a unique Git repository." })),
    ...[...observations.values()].map(async result => {
      await onSource({ ...await result, dependency: async name => observations.get(name) });
    }),
  ]);
}
