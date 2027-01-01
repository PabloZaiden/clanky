import { createLogger } from "@pablozaiden/webapp/server";
import {
  getChatWorkspaceId,
  hasActiveChatBackgroundWork,
  isChatBusyStatus,
  isStandaloneChat,
  isWorkspaceChat,
  type Chat,
  type ChatPullRequest,
  type ChatRepositoryContext,
} from "@/shared/chat";
import { isPrivateMeshExecutionHostRef, serializeExecutionHostRef, type ExecutionHostBinding } from "@/shared/execution-host";
import type { Workspace } from "@/shared/workspace";
import { getCollaborationActor, getWorkspaceAccessAuthority, requireExecutionOwnerUserId, runWithExecutionOwner } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { normalizeGitHubRepositoryUrl } from "../lib/github-repository-url";
import { getAccountStore } from "../persistence/database";
import { toCurrentUser } from "../persistence/users";
import { chatPullRequestCache, type ChatPullRequestRead, type ChatPullRequestTarget } from "./chat-pull-request-cache";
import { extractGitHubRepositorySlug, githubReferenceResolver } from "./github-references";
import type {
  GitHubReferenceQueryItem,
  ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import {
  closeCommandExecutor,
  resolveCommandExecutorDirectory,
  type CommandExecutor,
} from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { getChatExecutionHostBinding } from "./chat-history-export-service";
import type { ChatStatePort } from "./chat-service-contracts";
import { executionPathsEqual } from "./execution-path";
import { GitService } from "./git";
import { getWorkingTreeDiff, getWorkingTreeFileDiff } from "./git/git-diff";
import { inspectGitWorkingTree } from "./git/git-repo-query";
import { ManagedPathService } from "./managed-path-service";
import { requireGroupRepository, requireRepositoryGroupDirectory } from "./repository-group-service";

async function selectRepository({ chat, executor, directory }: ChatDirectoryContext, repository?: string) {
  const group = chat.state.worktree?.group;
  if (!group && repository === undefined) return { directory };
  const record = group?.repositories.find((repo) => repo.name === repository);
  if (!group || !record) {
    throw new DomainError("repository_group_unavailable", "Choose a repository in this chat's worktree group.");
  }
  return { directory: await requireGroupRepository(executor, group, record), record };
}

interface ChatDirectoryContext {
  chat: Chat;
  binding: ExecutionHostBinding;
  executor: CommandExecutor;
  directory: string;
}

const log = createLogger("core:chat-directory");

function pullRequestBindingKey(binding: ExecutionHostBinding): string {
  return JSON.stringify([serializeExecutionHostRef(binding.host), binding.targetKey, binding.revision]);
}

async function lookupBranchPullRequest(executor: CommandExecutor, directory: string, branch: string): Promise<ChatPullRequest | null> {
  const read = async (state: "open" | "all"): Promise<unknown[]> => {
    const result = await executor.exec("gh", [
      "pr", "list", "--head", branch, "--state", state, "--limit", "1", "--json", "number,url,state",
    ], { cwd: directory, timeout: 5_000, logFailures: false });
    if (!result.success) throw new Error(`Pull request lookup exited with code ${result.exitCode}`);
    const entries: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(entries)) throw new Error("Invalid pull request response");
    return entries;
  };
  let entries = await read("open");
  if (entries.length === 0) entries = await read("all");
  if (entries.length === 0) return null;
  const entry = entries[0] as Record<string, unknown> | null;
  if (!entry || !Number.isSafeInteger(entry["number"]) || Number(entry["number"]) <= 0
    || typeof entry["url"] !== "string"
    || !["OPEN", "CLOSED", "MERGED"].includes(String(entry["state"]))) {
    throw new Error("Invalid pull request response");
  }
  const state = entry["state"] === "OPEN" ? "open" : entry["state"] === "CLOSED" ? "closed" : "merged";
  const url = new URL(entry["url"]);
  if (!["https:", "http:"].includes(url.protocol) || !url.pathname.endsWith(`/pull/${String(entry["number"])}`)) {
    throw new Error("Invalid pull request URL");
  }
  return { number: Number(entry["number"]), url: url.toString(), state };
}

async function pullRequestRepositoryInfo(
  executor: CommandExecutor,
  directory: string,
): Promise<{ key: string; githubSlug: string | null }> {
  // Only share across checkouts when GitHub CLI has one unambiguous remote.
  const remotes = await executor.execGit(directory, ["remote", "-v"], { scope: "repository", logFailures: false });
  if (remotes.success) {
    const fetches = new Set(remotes.stdout.split(/\r?\n/).flatMap((line) => {
      const match = /^\S+\s+(\S+) \(fetch\)$/.exec(line);
      return match?.[1] ? [match[1]] : [];
    }));
    if (fetches.size === 1) {
      const remoteUrl = [...fetches][0]!;
      const normalized = normalizeGitHubRepositoryUrl(remoteUrl);
      const githubSlug = extractGitHubRepositorySlug(remoteUrl);
      if (normalized && githubSlug) {
        return { key: normalized.toLowerCase(), githubSlug };
      }
    }
  }
  return { key: directory, githubSlug: null };
}

export class ChatDirectoryService {
  constructor(private readonly state: Pick<ChatStatePort, "getChatSummary" | "getWorkspace">) {}

  async getDiff(chatId: string, repository?: string) {
    return this.withDirectory(chatId, async (context) => {
      const { chat, executor } = context;
      const { directory, record } = await selectRepository(context, repository);
      if (record) {
        return getWorkingTreeDiff(executor, directory, record.baseRef, record.baseCommit);
      }
      if (!await this.isGitRepository(executor, directory)) {
        throw new DomainError("chat_git_unavailable", "This chat's directory is not a Git repository.");
      }
      const git = GitService.withExecutor(executor);
      const branch = await this.getBranch(executor, directory);
      const configuredBase = chat.state.worktree?.originalBranch ?? chat.config.baseBranch;
      const base = configuredBase && configuredBase !== branch
        ? configuredBase
        : await git.getDefaultBranch(directory);
      return await getWorkingTreeDiff(executor, directory, base);
    });
  }

  async getPlanningFile(chatId: string, file: "plan" | "status") {
    return this.withDirectory(chatId, async ({ executor, directory }) => {
      const paths = new ManagedPathService();
      const path = file === "plan"
        ? paths.getPlanFilePath(directory)
        : paths.getStatusFilePath(directory);
      const metadata = await executor.getFileMetadata(path, { includeContentHash: false });
      if (!metadata) return { exists: false, content: "" };
      if (metadata.kind !== "file") {
        throw new DomainError("chat_document_read_failed", `The ${file} document is not a file.`);
      }
      const content = await executor.readFile(path);
      if (content === null) {
        throw new DomainError("chat_document_read_failed", `The ${file} document could not be read.`);
      }
      return { exists: true, content };
    });
  }

  async resolveGitHubReferences(
    chatId: string,
    references: readonly GitHubReferenceQueryItem[],
    options?: { forceRefresh?: boolean },
  ): Promise<ResolveChatGitHubReferencesResponse> {
    return this.withDirectory(chatId, async ({ chat, binding, executor, directory }) => {
      const ownerId = requireExecutionOwnerUserId();
      const workspace = isWorkspaceChat(chat)
        ? await this.state.getWorkspace(getChatWorkspaceId(chat))
        : null;
      const chatBaseDirectory = chat.config.useWorktree
        ? chat.config.directory
        : (chat.state.session?.binding?.directory ?? chat.config.directory);
      const matchesWorkspaceDirectory = Boolean(
        workspace && executionPathsEqual(chatBaseDirectory, workspace.directory),
      );
      const disableDefaultRepository = Boolean(
        chat.state.worktree?.group
        || (workspace?.workspaceType === "multi-git" && matchesWorkspaceDirectory),
      );
      const persistedRepoUrl = workspace?.workspaceType === "git" && matchesWorkspaceDirectory
        ? workspace.repoUrl ?? null
        : null;
      return githubReferenceResolver.resolveBatch(
        {
          ownerId,
          hostKey: pullRequestBindingKey(binding),
          directory,
          executor,
          disableDefaultRepository,
          persistedRepoUrl,
          shareAcrossUserHosts: !getWorkspaceAccessAuthority(),
        },
        references,
        options,
      );
    });
  }

  async getFileDiff(chatId: string, base: string, path: string, repository?: string) {
    return this.withDirectory(chatId, async (context) => {
      const { directory, record } = await selectRepository(context, repository);
      if (record && base !== record.baseCommit) {
        throw new DomainError("repository_group_unavailable", "Use the comparison base for the selected repository.");
      }
      const file = await getWorkingTreeFileDiff(context.executor, directory, base, path);
      if (!file) {
        throw new DomainError("chat_diff_file_not_found", "The file is no longer in this change list.");
      }
      return file;
    });
  }

  async getRepositoryContext(chatId: string, repository?: string): Promise<ChatRepositoryContext> {
    return this.withDirectory(chatId, async (work) => {
      const { directory, record } = await selectRepository(work, repository);
      const ownerId = getCollaborationActor()?.kind === "user" && !getWorkspaceAccessAuthority()
        ? requireExecutionOwnerUserId() : undefined;
      const target = ownerId ? await this.pullRequestTarget(work.chat, ownerId, true) : null;
      const read = () => this.inspectRepository(work, directory, target?.ownerId, Number.POSITIVE_INFINITY);
      const observed = target ? await chatPullRequestCache.runOnHost(target.hostKey, read) : await read();
      const current = target && await this.state.getChatSummary(chatId);
      if (target && current && (await this.pullRequestTarget(current, target.ownerId, true))?.association === target.association) {
        chatPullRequestCache.remember(target, repository ?? null, observed);
      }
      const { context: result } = observed;
      if (!record || !result.isGitRepo) return result;
      return { ...result, hasChanges: await GitService.withExecutor(work.executor).hasUncommittedChanges(directory) };
    });
  }

  async withCachedPullRequests(
    chat: Chat,
    includePrivate: boolean,
    workspaces?: Map<string, Promise<Workspace | null>>,
  ): Promise<Chat> {
    const ownerId = requireExecutionOwnerUserId();
    if (!chatPullRequestCache.hasPullRequests(ownerId, chat.config.id)) return chat;
    const target = await this.pullRequestTarget(chat, ownerId, includePrivate, workspaces);
    const pullRequests = target ? chatPullRequestCache.get(target) : [];
    return pullRequests.length ? { ...chat, pullRequests } : chat;
  }

  async refreshPullRequests(
    chat: Chat,
    options: {
      immediate?: boolean;
      requestedAt?: number;
      ifUnresolvedSince?: number;
      signal?: AbortSignal;
      workspaces?: Map<string, Promise<Workspace | null>>;
    },
  ): Promise<boolean> {
    const ownerId = requireExecutionOwnerUserId();
    const { workspaces, ...cacheOptions } = options;
    let effectiveChat = chat;
    let target = await this.pullRequestTarget(effectiveChat, ownerId, true, workspaces);
    if (!target) return false;
    if (chatPullRequestCache.hasMismatchedAssociation(target)) {
      if (workspaces && isWorkspaceChat(effectiveChat)) workspaces.delete(getChatWorkspaceId(effectiveChat));
      const current = await this.state.getChatSummary(chat.config.id);
      if (!current) return false;
      if (workspaces && isWorkspaceChat(current)) workspaces.delete(getChatWorkspaceId(current));
      effectiveChat = current;
      target = await this.pullRequestTarget(effectiveChat, ownerId, true);
      if (!target) return false;
    }
    const active = isChatBusyStatus(effectiveChat.state.status) || hasActiveChatBackgroundWork(effectiveChat.state);
    await chatPullRequestCache.refresh(target, async (repository, freshAfter) => {
      const account = await getAccountStore().getUserById(target.ownerId);
      if (!account || account.disabledAt) return null;
      return runWithExecutionOwner(toCurrentUser(account), async () => {
        const isCurrent = async () => {
          const current = await this.state.getChatSummary(target.chatId);
          return current && (await this.pullRequestTarget(current, target.ownerId, true))?.association === target.association;
        };
        if (!await isCurrent()) return null;
        const result = await this.withDirectory(target.chatId, async (work) => {
          const { directory } = await selectRepository(work, repository ?? undefined);
          return this.inspectRepository(work, directory, target.ownerId, freshAfter);
        });
        const currentAccount = await getAccountStore().getUserById(target.ownerId);
        return currentAccount && !currentAccount.disabledAt && await isCurrent() ? result : null;
      });
    }, { ...cacheOptions, active });
    return true;
  }

  private getWorkspaceCached(
    workspaceId: string,
    workspaces?: Map<string, Promise<Workspace | null>>,
  ): Promise<Workspace | null> {
    if (!workspaces) return this.state.getWorkspace(workspaceId);
    let pending = workspaces.get(workspaceId);
    if (!pending) {
      pending = this.state.getWorkspace(workspaceId).catch((error) => {
        workspaces.delete(workspaceId);
        throw error;
      });
      workspaces.set(workspaceId, pending);
    }
    return pending;
  }

  private async pullRequestTarget(
    chat: Chat,
    ownerId: string,
    includePrivate: boolean,
    workspaces?: Map<string, Promise<Workspace | null>>,
  ): Promise<ChatPullRequestTarget | null> {
    if (!isStandaloneChat(chat) || (chat.config.useWorktree && !chat.state.worktree?.worktreePath)) return null;
    const workspace = isWorkspaceChat(chat)
      ? await this.getWorkspaceCached(getChatWorkspaceId(chat), workspaces)
      : null;
    if (isWorkspaceChat(chat) && !workspace) return null;
    const worktree = chat.state.worktree;
    const group = worktree?.group;
    const binding = await getChatExecutionHostBinding({ getWorkspace: async () => workspace }, chat);
    const privateTarget = chat.config.isPrivate === true || workspace?.isPrivate === true
      || (!workspace && isPrivateMeshExecutionHostRef(binding.host));
    if (!includePrivate && privateTarget) return null;
    try {
      await executionHostService.validateBinding(binding, ownerId);
    } catch (error) {
      if (isDomainError(error) && (error.code === "execution_host_unavailable" || error.code === "execution_host_binding_stale")) return null;
      throw error;
    }
    return {
      ownerId,
      chatId: chat.config.id,
      hostKey: binding.host.nodeId,
      association: JSON.stringify([
        pullRequestBindingKey(binding), privateTarget, workspace?.id, chat.config.directory, chat.config.useWorktree,
        chat.state.session?.binding?.directory ?? worktree?.worktreePath ?? chat.config.directory,
        worktree?.worktreePath, worktree?.workingBranch, group,
      ]),
      repositories: group ? group.repositories.map(({ name }) => name) : [null],
    };
  }

  private async inspectRepository(
    { chat, binding, executor }: ChatDirectoryContext,
    directory: string,
    ownerId: string | undefined,
    freshAfter: number,
  ): Promise<ChatPullRequestRead> {
    if (!await this.isGitRepository(executor, directory)) {
      return { context: { isGitRepo: false, branch: null, pullRequest: null, pullRequestLookup: "none" } };
    }
    let branch = await this.getBranch(executor, directory);
    const unavailable = (message: string): ChatPullRequestRead => ({
      context: { isGitRepo: true, branch, pullRequest: null, pullRequestLookup: "unavailable", message },
    });
    if (!branch) return unavailable("Pull request lookup is unavailable for a detached HEAD.");
    try {
      const repoInfo = await pullRequestRepositoryInfo(executor, directory);
      const executionOwnerId = ownerId ?? requireExecutionOwnerUserId();
      const hostKey = pullRequestBindingKey(binding);
      const shareAcrossUserHosts = !getWorkspaceAccessAuthority();
      for (let attempt = 0; attempt < 2; attempt++) {
        const head: string = branch;
        const read = () => (repoInfo.githubSlug
          ? githubReferenceResolver.resolveBranchPullRequest(
            {
              ownerId: executionOwnerId,
              hostKey,
              directory,
              executor,
              shareAcrossUserHosts,
            },
            repoInfo.githubSlug,
            head,
            { forceRefresh: !Number.isFinite(freshAfter) },
          )
          : lookupBranchPullRequest(executor, directory, head));
        const probeKey = ownerId ? JSON.stringify([ownerId, hostKey, repoInfo.key, head]) : undefined;
        const probe = probeKey
          ? await chatPullRequestCache.probe(probeKey, freshAfter, read)
          : { pullRequest: await read(), version: undefined };
        if (!ownerId || (branch = await this.getBranch(executor, directory)) === head) {
          return {
            context: { isGitRepo: true, branch: head, pullRequest: probe.pullRequest, pullRequestLookup: probe.pullRequest ? "found" : "none" },
            probeKey,
            probeVersion: probe.version,
          };
        }
        if (!branch) return unavailable("Pull request lookup is unavailable for a detached HEAD.");
      }
      return unavailable("The branch changed while checking for a pull request.");
    } catch (error) {
      log.warn("Existing pull request lookup failed", {
        chatId: chat.config.id,
        errorType: error instanceof Error ? error.name : "unknown",
      });
      try {
        if (ownerId) branch = await this.getBranch(executor, directory);
      } catch (branchError) {
        log.warn("Could not verify the branch after a pull request lookup failure", {
          chatId: chat.config.id, errorType: branchError instanceof Error ? branchError.name : "unknown",
        });
      }
      return unavailable("Existing pull requests could not be checked on the execution host.");
    }
  }

  async preparePlanningKickoff(chatId: string): Promise<void> {
    await this.withDirectory(chatId, async ({ executor, directory }) => {
      try {
        const available = await executor.execGit(directory, ["version"], {
          scope: "repository", logFailures: false,
        });
        if (!available.success) return;
      } catch (error) {
        if (isDomainError(error) && error.code === "execution_host_capability_unavailable"
          && error.details["capability"] === "git") return;
        throw error;
      }
      if (await this.isGitRepository(executor, directory)) {
        await GitService.withExecutor(executor).ensureWorktreeExcluded(directory);
      }
    });
  }

  private async isGitRepository(executor: CommandExecutor, directory: string): Promise<boolean> {
    try {
      return await inspectGitWorkingTree(executor, directory);
    } catch (error) {
      throw new DomainError("chat_repository_read_failed", "Git repository information could not be read.", { cause: error });
    }
  }

  private async getBranch(executor: CommandExecutor, directory: string): Promise<string | null> {
    const result = await executor.execGit(directory, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      scope: "repository", logFailures: false,
    });
    if (result.success && result.stdout.trim()) return result.stdout.trim();
    if (result.exitCode === 1) return null;
    throw new DomainError("chat_repository_read_failed", "The current Git branch could not be read.");
  }

  private async withDirectory<T>(
    chatId: string,
    read: (context: ChatDirectoryContext) => Promise<T>,
  ): Promise<T> {
    const chat = await this.state.getChatSummary(chatId);
    if (!chat) throw new DomainError("chat_not_found", "Chat not found.");
    const binding = await getChatExecutionHostBinding(this.state, chat);
    const executor = await executionHostService.getCommandExecutor(binding, {
      directory: chat.config.directory,
      operationId: `chat-directory:${chatId}`,
      localUserId: requireExecutionOwnerUserId(),
    });
    try {
      let directory = chat.state.session?.binding?.directory
        ?? chat.state.worktree?.worktreePath
        ?? chat.config.directory;
      const group = chat.state.worktree?.group;
      if (group) {
        const canonical = await requireRepositoryGroupDirectory(executor, group, chat.state.worktree?.worktreePath);
        if (!executionPathsEqual(directory, canonical)) {
          throw new DomainError("chat_directory_unavailable", "The chat's execution directory no longer matches its repository group.");
        }
        directory = canonical;
      } else if (chat.config.useWorktree) {
        const worktreePath = chat.state.worktree?.worktreePath;
        if (!worktreePath) {
          throw new DomainError("chat_directory_unavailable", "The chat worktree has not been prepared.");
        }
        const canonical = await GitService.withExecutor(executor).assertCanonicalManagedWorktreePath(
          chat.config.directory, chat.config.id, worktreePath,
        );
        if (!executionPathsEqual(directory, canonical)) {
          throw new DomainError("chat_directory_unavailable", "The chat's execution directory no longer matches its worktree.");
        }
        directory = canonical;
      }
      directory = await resolveCommandExecutorDirectory(executor, directory);
      if (!await executor.directoryExists(directory)) {
        throw new DomainError("chat_directory_unavailable", "The chat's execution directory is unavailable.");
      }
      return await read({ chat, binding, executor, directory });
    } finally {
      closeCommandExecutor(executor);
    }
  }
}
