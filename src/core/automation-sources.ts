import { getChatWorkspaceId, type Chat } from "@/shared/chat";
import type { AutomationSource } from "@/shared/automation-workflow";
import { executionHostBindingsEqual } from "@/shared/execution-host";
import type { FileSystemTreeEntry } from "@/shared/file-system";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { getChatExecutionHostBinding } from "./chat-history-export-service";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { executionPathsEqual, joinExecutionPath } from "./execution-path";
import { GitService } from "./git";
import {
  fetchDefaultRevision,
  gitSourceRoot,
  listRevisionTree,
  readBranchSourceRevision,
  readRevisionFiles,
} from "./git/git-source";
import { ManagedPathService } from "./managed-path-service";
import { withReadOnlyWorkspaceCommandExecutor } from "./readonly-command-executor";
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
  mode?: "list" | "verify";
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
const managedPaths = new ManagedPathService();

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
  const packages = new Map<string, Map<string, { file: boolean; id: string }>>();
  for (const entry of entries) {
    if (entry.path === root && !entry.directory) throw unavailable(`${root} is not a directory.`);
    if (!entry.path.startsWith(`${root}/`)) continue;
    const [folder, ...parts] = entry.path.slice(root.length + 1).split("/");
    if (!folder || ignored.has(folder) || parts.some((part) => ignored.has(part))) continue;
    const path = parts.join("/");
    if (!sourceFile.test(path) || (entry.directory && path !== manifest)) continue;
    const files = packages.get(folder) ?? new Map<string, { file: boolean; id: string }>();
    files.set(path, { file: entry.file, id: entry.id });
    packages.set(folder, files);
  }
  const activePackages = [...packages].filter(([, files]) => files.has(manifest));
  if (activePackages.length === 0) return [];
  const blobIds: string[] = [];
  for (const [, files] of activePackages) {
    for (const entry of files.values()) {
      if (entry.file) blobIds.push(entry.id);
    }
  }
  const blobs = await readRevisionFiles(executor, directory, blobIds);
  return activePackages.map(([folder, files]) => {
    const result: Package = { folder, files: {} };
    for (const path of [...files.keys()].sort()) {
      const entry = files.get(path)!;
      const text = entry.file ? blobs.get(entry.id) : undefined;
      if (text === undefined) result.issue ??= `Could not read ${path} as a regular UTF-8 file.`;
      else result.files[path] = text;
    }
    return result;
  });
}

async function streamUtf8File(executor: CommandExecutor, path: string, relativePath: string): Promise<string> {
  const stream = await executor.streamFile(path);
  if (!stream) throw unavailable(`${relativePath} is missing.`);
  const bytes = await new Response(stream).arrayBuffer();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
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
          return await streamUtf8File(executor, joinExecutionPath(directory, folder, path), path);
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

async function scanFolderFromTree(
  executor: CommandExecutor,
  base: string,
  treeEntries: readonly FileSystemTreeEntry[],
): Promise<Package[]> {
  const symlinkFolders: Package[] = [];
  const packages = new Map<string, Files>();

  for (const entry of treeEntries) {
    const segments = entry.path.split("/").filter(Boolean);
    const folder = segments[0];
    if (!folder || ignored.has(folder)) continue;
    if (segments.length === 1) {
      if (entry.kind !== "directory") continue;
      if (entry.isSymbolicLink) {
        symlinkFolders.push({ folder, files: {}, issue: "Expected a regular automation folder." });
      } else if (!packages.has(folder)) {
        packages.set(folder, new Map());
      }
      continue;
    }
    const parts = segments.slice(1);
    if (parts.some((part) => ignored.has(part))) continue;
    const relPath = parts.join("/");
    if (
      relPath.startsWith(`${manifest}/`)
      || !sourceFile.test(relPath)
      || (entry.kind === "directory" && !entry.isSymbolicLink && relPath !== manifest)
    ) {
      continue;
    }
    const files = packages.get(folder) ?? new Map<string, () => Promise<string>>();
    files.set(relPath, async () => {
      if (entry.kind !== "file" || entry.isSymbolicLink) throw unavailable(`${relPath} is not a regular file.`);
      return await streamUtf8File(executor, joinExecutionPath(base, folder, relPath), relPath);
    });
    packages.set(folder, files);
  }

  const loaded = await Promise.all(
    [...packages]
      .filter(([, files]) => files.has(manifest))
      .map(([folder, files]) => readPackage(folder, files)),
  );
  return [...symlinkFolders, ...loaded];
}

async function scanFolder(
  executor: CommandExecutor,
  directory: string,
  mode: "list" | "verify",
): Promise<Package[]> {
  const metadata = (path: string) => executor.getFileMetadata(path, { includeContentHash: false });
  const clankyPath = joinExecutionPath(directory, ".clanky");
  const base = joinExecutionPath(directory, root);
  const [dirInfo, clankyInfo, rootInfo, walked] = await Promise.all([
    metadata(directory),
    metadata(clankyPath),
    metadata(base),
    mode === "list" && executor.walkDirectoryTree
      ? executor.walkDirectoryTree(base, {
          includeHidden: true,
          deferredDirectoryNames: [...ignored],
        }).then(
          (entries) => (entries ? { ok: true as const, entries } : { ok: false as const }),
          () => ({ ok: false as const }),
        )
      : Promise.resolve({ ok: false as const }),
  ]);
  if (dirInfo?.kind !== "directory") throw unavailable("The source directory is unavailable.");
  if (!clankyInfo) return [];
  if (clankyInfo.kind !== "directory" || clankyInfo.isSymbolicLink) throw unavailable(".clanky is not a regular directory.");
  if (!rootInfo) return [];
  if (rootInfo.kind !== "directory" || rootInfo.isSymbolicLink) throw unavailable(`${root} is not a regular directory.`);
  if (walked.ok) {
    return await scanFolderFromTree(executor, base, walked.entries);
  }
  const entries = await executor.listDirectoryEntries(base, { includeHidden: true });
  const packages = await Promise.all(entries.filter((entry) => entry.kind === "directory" && !ignored.has(entry.name))
    .map((entry) => entry.isSymbolicLink
      ? { folder: entry.name, files: {}, issue: "Expected a regular automation folder." }
      : readFolderPackage(executor, base, entry.name)));
  return packages.filter((pkg): pkg is Package => pkg !== null);
}

async function readStableFolder(executor: CommandExecutor, directory: string) {
  const before = new Map((await scanFolder(executor, directory, "verify")).map((pkg) => [pkg.folder, pkg]));
  const packages = await scanFolder(executor, directory, "verify");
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

function openRemoteExecutor(workspace: Workspace, directory: string) {
  return executionHostService.getCommandExecutor(workspace.executionHostBinding, {
    directory,
    operationId: `automation-source:${workspace.id}:${crypto.randomUUID()}`,
    localUserId: requireExecutionOwnerUserId(),
    sshKeyTarget: { kind: "workspace", id: workspace.id },
    provider: workspace.serverSettings.agent.provider,
  });
}

async function chatDirectory(
  executor: CommandExecutor,
  chat: Chat,
  repository: string,
  mode: "list" | "verify",
) {
  const worktree = chat.state.worktree;
  const group = worktree?.group;
  const session = chat.state.session?.binding?.directory;
  if (group) {
    const repo = group.repositories.find((entry) => entry.name === repository);
    if (!repo) throw unavailable("The chat repository group changed.");
    if (mode === "list") {
      if (!worktree.worktreePath) throw unavailable("The chat worktree is not ready.");
      const canonical = managedPaths.assertCanonicalManagedWorktreePath(
        group.sourceDirectory,
        group.ownerChatId,
        worktree.worktreePath,
      );
      if (session && !executionPathsEqual(session, canonical)) {
        throw unavailable("The chat repository group changed.");
      }
      return joinExecutionPath(canonical, repo.name);
    }
    const canonical = await requireRepositoryGroupDirectory(executor, group, worktree.worktreePath);
    if (session && !executionPathsEqual(session, canonical)) {
      throw unavailable("The chat repository group changed.");
    }
    return await requireGroupRepository(executor, group, repo);
  }
  if (!chat.config.useWorktree) return session ?? worktree?.worktreePath ?? chat.config.directory;
  if (!worktree?.worktreePath) throw unavailable("The chat worktree is not ready.");
  const git = GitService.withExecutor(executor);
  const path = await git.assertCanonicalManagedWorktreePath(chat.config.directory, chat.config.id, worktree.worktreePath);
  if (session && !executionPathsEqual(session, path)) {
    throw unavailable("The chat worktree is no longer available.");
  }
  if (mode === "list") {
    return path;
  }
  if (!await git.worktreeExists(chat.config.directory, path)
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
  const mode = options?.mode ?? "verify";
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
    const runWithExecutor = async (executor: CommandExecutor) => {
      if (chat) source.directory = await chatDirectory(executor, chat, repository, mode);
      if (source.kind === "branch" && branch) {
        const revision = await readBranchSourceRevision(executor, directory, branch);
        source.directory = revision.directory;
        source.ref = revision.ref;
        source.commit = revision.commit;
        source.packages = await readGitPackages(executor, source.directory, revision.commit);
      } else if (source.kind === "git") {
        source.directory = await gitSourceRoot(executor, directory);
        const revision = await fetchDefaultRevision(executor, source.directory, localBase);
        source.ref = revision.ref;
        source.commit = revision.commit;
        if (!selected && options?.isUnchangedGitSource?.({
          repository,
          directory: source.directory,
          ref: revision.ref,
          commit: revision.commit,
        })) {
          source.unchanged = true;
        } else if (!selected) {
          source.packages = await readGitPackages(executor, source.directory, revision.commit);
        }
      } else {
        source.packages = mode === "list"
          ? await scanFolder(executor, source.directory, "list")
          : await readStableFolder(executor, source.directory);
      }
    };
    const usesRemoteFetch = source.kind === "git";
    // A local executor queues commands. Give each remote-fetching repository its own
    // executor so an unreachable remote cannot block a sibling's fetch or catalog update.
    try {
      if (usesRemoteFetch) {
        const ownedExecutor = await openRemoteExecutor(workspace, directory);
        try {
          await runWithExecutor(ownedExecutor);
        } finally {
          closeCommandExecutor(ownedExecutor);
        }
      } else {
        await withReadOnlyWorkspaceCommandExecutor(workspace, workspace.directory, runWithExecutor);
      }
    } catch (error) {
      source.issue = isDomainError(error) ? error.message : "Could not read the automation source on its execution host.";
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
  if (selected) {
    const listing = await withReadOnlyWorkspaceCommandExecutor(
      workspace,
      workspace.directory,
      (executor) => discoverRepositorySources(executor, workspace.directory),
    );
    const repo = listing.repositories.find(item => item.name === selected.repository);
    if (!repo) throw unavailable("The selected repository is unavailable.");
    const siblings = new Map<string, Promise<AutomationSourceListing | undefined>>();
    return onSource({
      ...await observe(repo.name, repo.directory),
      dependency: async (name) => {
        if (!siblings.has(name)) {
          siblings.set(name, (async () => {
            const item = listing.repositories.find((entry) => entry.name === name);
            if (!item) return undefined;
            const local = workspace.repositoryBases?.find((base) => base.repository === name && base.identity === item.identity);
            return await observe(name, item.directory, local?.ref);
          })());
        }
        return await siblings.get(name);
      },
    });
  }
  const executor = await openRemoteExecutor(workspace, workspace.directory);
  const listing = await discoverRepositorySources(executor, workspace.directory).finally(() => closeCommandExecutor(executor));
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
