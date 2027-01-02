/**
 * Workspace-host directory, branch, and managed worktree lifecycle.
 */

import type { Chat, ChatMetadata, ChatWorktreeState } from "@/shared";
import { ChatBranchCheckoutError, getChatWorkspaceId, InvalidChatBaseBranchError, isWorkspaceChat } from "@/shared/chat";
import { backendManager } from "./backend";
import { raceWithAbort, throwIfAborted } from "./chat-startup-abort";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { getChatExecutionHostBinding } from "./chat-history-export-service";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { GitService, InvalidBranchNameError } from "./git";
import {
  pullStandaloneBranchSafely,
  refreshBaseBranchAndFastForwardWorktree,
  syncMainCheckoutBeforeWorktree,
} from "./git/worktree-sync";
import { assertWorktreesAllowed } from "./workspace-capabilities";
import { joinExecutionPath, normalizeExecutionPath } from "./execution-path";
import { sanitizeBranchName, trySanitizeBranchName } from "../utils";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { ChatWorktreeBranchConflictError } from "../domain/chat-worktree-errors";
import { DomainError } from "../domain/domain-error";
import { createLogger } from "@pablozaiden/webapp/server";
import { createTimestamp } from "@/shared/events";
import { hasRepositoryGroupDependents, saveTrashedChatWorktree } from "../persistence/chats/trash";
import {
  cleanRepositoryGroup,
  isBranchCandidateAvailableInRepo,
  prepareRepositoryGroup,
  renameRepositoryGroupBranch,
  requireGroupRepository,
  requireRepositoryGroupDirectory,
} from "./repository-group-service";
import type {
  ChatDirectoryResolution,
  ChatStatePort,
  ChatWorktreePort,
} from "./chat-service-contracts";

const log = createLogger("chat-worktree-service");

export interface ChatWorktreeServiceDependencies {
  state: ChatStatePort;
  executorProvider?: Pick<typeof backendManager, "getCommandExecutorAsync">;
  repositoryGroupOperations?: KeyedOperationQueue;
}

interface SelectedWorktreeBranch {
  branchName: string;
  remoteRef?: string;
}

interface CachedManagedWorktree {
  sourceDirectory: string;
  persistedPath: string;
  canonicalPath: string;
}

export class ChatWorktreeService implements ChatWorktreePort {
  private readonly pendingWorktreePreparations = new Map<string, Promise<Chat>>();
  private readonly validatedWorktrees = new Map<string, CachedManagedWorktree>();
  private readonly state: ChatStatePort;
  private readonly executorProvider: Pick<typeof backendManager, "getCommandExecutorAsync">;
  private readonly repositoryGroupOperations: KeyedOperationQueue;
  private readonly repositoryWorktreeOperations = new KeyedOperationQueue();
  private onWorktreeReady?: (chat: Chat, directory: string) => void;

  constructor(dependencies: ChatWorktreeServiceDependencies) {
    this.state = dependencies.state;
    this.executorProvider = dependencies.executorProvider ?? backendManager;
    this.repositoryGroupOperations = dependencies.repositoryGroupOperations ?? new KeyedOperationQueue();
  }

  setWorktreeReadyHandler(handler: (chat: Chat, directory: string) => void): void {
    this.onWorktreeReady = handler;
  }

  invalidateCachedWorktree(chatId: string): void {
    this.validatedWorktrees.delete(chatId);
  }

  private getCachedManagedWorktreePath(chat: Chat): string | undefined {
    const persistedPath = chat.state.worktree?.worktreePath;
    if (!persistedPath || chat.state.worktree?.group) {
      return undefined;
    }
    const cached = this.validatedWorktrees.get(chat.config.id);
    if (
      cached
      && cached.sourceDirectory === chat.config.directory
      && cached.persistedPath === persistedPath
    ) {
      return cached.canonicalPath;
    }
    return undefined;
  }

  private rememberValidatedWorktree(chat: Chat, persistedPath: string, canonicalPath: string): void {
    if (chat.state.worktree?.group) {
      return;
    }
    this.validatedWorktrees.set(chat.config.id, {
      sourceDirectory: chat.config.directory,
      persistedPath,
      canonicalPath,
    });
  }

  hasEstablishedWorkspaceContext(chat: Chat): boolean {
    return Boolean(chat.config.useWorktree && chat.state.worktree?.worktreePath)
      || Boolean(chat.state.session?.id || chat.state.startedAt);
  }

  async assertWorktreeBranchAvailable(chat: Chat): Promise<void> {
    if (!chat.config.useWorktree || !chat.config.useChatNameAsBranch) {
      return;
    }

    const workspaceId = getChatWorkspaceId(chat);
    const executor = await this.executorProvider.getCommandExecutorAsync(
      workspaceId,
      chat.config.directory,
    );
    const git = GitService.withExecutor(executor);
    const commonGitDirectory = await git.getCommonGitDirectory(chat.config.directory);
    const repositoryKey = normalizeExecutionPath(commonGitDirectory);
    const branchName = this.buildWorkingBranchName(chat);
    const [worktrees, chats] = await Promise.all([
      git.listWorktrees(chat.config.directory),
      this.state.getChatSummaries(),
    ]);
    if (worktrees.some((worktree) => worktree.branch === branchName)) {
      throw new ChatWorktreeBranchConflictError(branchName);
    }

    for (const existingChat of chats) {
      const existingBranch = existingChat.state.worktree?.workingBranch
        ?? this.buildWorkingBranchName(existingChat);
      if (
        !existingChat.config.useWorktree
        || existingBranch !== branchName
      ) {
        continue;
      }
      const existingWorkspaceId = getChatWorkspaceId(existingChat);
      const existingTargetKey = existingChat.config.executionHostBinding?.targetKey;
      if (
        existingTargetKey !== undefined
        && chat.config.executionHostBinding?.targetKey !== undefined
        && existingTargetKey !== chat.config.executionHostBinding.targetKey
      ) {
        continue;
      }
      if (
        (existingTargetKey === undefined || chat.config.executionHostBinding?.targetKey === undefined)
        && existingWorkspaceId !== workspaceId
      ) {
        continue;
      }

      let existingRepositoryKey: string;
      if (existingChat.config.directory === chat.config.directory) {
        existingRepositoryKey = repositoryKey;
      } else {
        const existingExecutor = await this.executorProvider.getCommandExecutorAsync(
          existingWorkspaceId,
          existingChat.config.directory,
        );
        const existingGit = GitService.withExecutor(existingExecutor);
        existingRepositoryKey = normalizeExecutionPath(
          await existingGit.getCommonGitDirectory(existingChat.config.directory),
        );
      }
      if (existingRepositoryKey === repositoryKey) {
        throw new ChatWorktreeBranchConflictError(branchName);
      }
    }
  }

  async resolveWorkingDirectory(
    chat: Chat,
    options: { prepareWorkspace: boolean; signal?: AbortSignal },
  ): Promise<ChatDirectoryResolution> {
    throwIfAborted(options.signal);
    const group = chat.state.worktree?.group;
    if (group && (!options.prepareWorkspace || !chat.config.useWorktree)) {
      return this.withGroupExecutor(chat, group.sourceDirectory, async (executor) => {
        const directory = await requireRepositoryGroupDirectory(executor, group, chat.state.worktree?.worktreePath);
        for (const repo of group.repositories) await requireGroupRepository(executor, group, repo);
        return { chat, directory };
      });
    }
    if (!chat.config.useWorktree) {
      if (options.prepareWorkspace) {
        await this.ensureStandaloneChatBranch(chat, options.signal);
      }
      throwIfAborted(options.signal);
      return {
        chat,
        directory: chat.config.directory,
      };
    }

    if (!options.prepareWorkspace) {
      const worktreePath = chat.state.worktree?.worktreePath;
      if (!worktreePath) {
        throw new DomainError("chat_directory_unavailable", "The chat worktree has not been prepared. Nothing was created.");
      }
      const cachedPath = this.getCachedManagedWorktreePath(chat);
      if (cachedPath) {
        return { chat, directory: cachedPath };
      }
      const executor = await this.executorProvider.getCommandExecutorAsync(getChatWorkspaceId(chat), chat.config.directory);
      throwIfAborted(options.signal);
      const git = GitService.withExecutor(executor);
      const canonicalPath = await git.assertCanonicalManagedWorktreePath(chat.config.directory, chat.config.id, worktreePath);
      this.rememberValidatedWorktree(chat, worktreePath, canonicalPath);
      return {
        chat,
        directory: canonicalPath,
      };
    }

    const cachedPath = this.getCachedManagedWorktreePath(chat);
    if (cachedPath && !this.pendingWorktreePreparations.has(chat.config.id)) {
      return { chat, directory: cachedPath };
    }

    const prepared = await this.ensureWorktree(chat, { signal: options.signal });
    throwIfAborted(options.signal);
    const worktreePath = prepared.state.worktree?.worktreePath;
    if (!worktreePath) {
      throw new Error(`Chat ${chat.config.id} is configured to use a worktree but no worktree path was recorded`);
    }

    return {
      chat: prepared,
      directory: worktreePath,
    };
  }

  async prepareWorktreeState(
    chat: Chat,
    options: { syncBaseBranch?: boolean; signal?: AbortSignal } = {},
  ): Promise<ChatWorktreeState> {
    throwIfAborted(options.signal);
    const group = chat.state.worktree?.group;
    if (group) {
      return this.withGroupExecutor(chat, group.sourceDirectory, async (executor) => {
        const recorded = chat.state.worktree?.worktreePath;
        const worktreePath = recorded
          ? await requireRepositoryGroupDirectory(executor, group, recorded)
          : await prepareRepositoryGroup(executor, group, options.signal);
        if (recorded) {
          for (const repo of group.repositories) await requireGroupRepository(executor, group, repo);
        }
        return { group, worktreePath };
      });
    }
    const executor = await this.executorProvider.getCommandExecutorAsync(getChatWorkspaceId(chat), chat.config.directory);
    throwIfAborted(options.signal);
    const git = GitService.withExecutor(executor);
    const selectedBranch = chat.config.useSelectedBranchForWorktree
      ? await this.resolveSelectedWorktreeBranch(chat, git)
      : undefined;
    const originalBranch = chat.state.worktree?.originalBranch
      ?? chat.config.baseBranch
      ?? await git.getCurrentBranch(chat.config.directory);
    throwIfAborted(options.signal);
    const workingBranch = chat.state.worktree?.workingBranch
      ?? selectedBranch?.branchName
      ?? this.buildWorkingBranchName(chat);
    const persistedWorktreePath = chat.state.worktree?.worktreePath;
    const worktreePath = persistedWorktreePath
      ? await git.assertCanonicalManagedWorktreePath(chat.config.directory, chat.config.id, persistedWorktreePath)
      : await git.getManagedWorktreePath(chat.config.directory, chat.config.id);

    const worktreeExists = await git.worktreeExists(chat.config.directory, worktreePath);
    throwIfAborted(options.signal);
    let workingBranchCreatedByClanky = worktreeExists
      ? chat.state.worktree?.workingBranchCreatedByClanky === true
      : false;
    if (!worktreeExists) {
      const workspace = await this.state.getWorkspace(getChatWorkspaceId(chat));
      if (!workspace) {
        throw new Error(`Workspace not found: ${getChatWorkspaceId(chat)}`);
      }
      assertWorktreesAllowed(workspace);
      if (!chat.config.useSelectedBranchForWorktree && (options.syncBaseBranch ?? true)) {
        await syncMainCheckoutBeforeWorktree({
          git,
          directory: chat.config.directory,
          baseBranch: originalBranch,
          onInfo: (message: string) => {
            log.info(message);
          },
          onDebug: (message: string) => {
            log.debug(message);
          },
        });
      }
      throwIfAborted(options.signal);

      if (chat.config.useSelectedBranchForWorktree) {
        await this.addSelectedBranchWorktree(
          git,
          chat,
          worktreePath,
          selectedBranch ?? { branchName: workingBranch },
        );
      } else {
        const branchExists = await git.branchExists(chat.config.directory, workingBranch);
        throwIfAborted(options.signal);
        if (branchExists) {
          await git.addWorktreeForExistingBranch(chat.config.directory, worktreePath, workingBranch);
        } else {
          await git.createWorktree(chat.config.directory, worktreePath, workingBranch, originalBranch);
          workingBranchCreatedByClanky = true;
        }
      }
    }

    this.rememberValidatedWorktree(chat, worktreePath, worktreePath);
    return {
      originalBranch,
      workingBranch,
      ...(workingBranchCreatedByClanky ? { workingBranchCreatedByClanky: true } : {}),
      worktreePath,
    };
  }

  async ensureWorktree(chat: Chat, options: { signal?: AbortSignal } = {}): Promise<Chat> {
    if (!chat.config.useWorktree) {
      return chat;
    }

    return await raceWithAbort(this.prepareAndPersistWorktree(chat, options.signal), options.signal);
  }

  async syncBaseBranchBeforeFirstDraftMessage(
    chat: Chat,
    options: { signal?: AbortSignal } = {},
  ): Promise<Chat> {
    throwIfAborted(options.signal);
    if (!isWorkspaceChat(chat) || chat.config.skipBaseBranchSync) {
      return chat;
    }

    const syncOperation = (async (): Promise<Chat> => {
      let current = chat;
      try {
        const binding = await getChatExecutionHostBinding(this.state, current);
        if (current.config.useWorktree) {
          if (!current.state.worktree?.worktreePath || this.pendingWorktreePreparations.has(current.config.id)) {
            current = await this.ensureWorktree(current, { signal: options.signal });
            throwIfAborted(options.signal);
          }

          const worktreePath = current.state.worktree?.worktreePath;
          if (!worktreePath) {
            return current;
          }

          const group = current.state.worktree?.group;
          if (group) {
            if (group.ownerChatId !== current.config.id) {
              return current;
            }
            const directories = [
              group.sourceDirectory,
              ...group.repositories.map((repo) => joinExecutionPath(group.sourceDirectory, repo.name)),
              ...group.repositories.map((repo) => joinExecutionPath(worktreePath, repo.name)),
            ];
            return await this.withRepositoryWorktreeLocks(binding.targetKey, directories, async () => {
              const updatedCommits = new Map<string, string>();
              await this.withGroupExecutor(current, group.sourceDirectory, async (executor) => {
                const git = GitService.withExecutor(executor);
                for (const repo of group.repositories) {
                  throwIfAborted(options.signal);
                  const repoSourceDir = joinExecutionPath(group.sourceDirectory, repo.name);
                  const repoWorktreeDir = joinExecutionPath(worktreePath, repo.name);
                  const isDirectBranch = Boolean(repo.branch && repo.branch !== group.branch);
                  const result = await refreshBaseBranchAndFastForwardWorktree({
                    executor,
                    git,
                    repoDirectory: repoSourceDir,
                    worktreeDirectory: repoWorktreeDir,
                    baseBranch: isDirectBranch ? repo.branch! : repo.baseRef,
                    directBranch: isDirectBranch,
                    onInfo: (message) => log.info(message, { chatId: current.config.id, repository: repo.name }),
                    onDebug: (message) => log.debug(message, { chatId: current.config.id, repository: repo.name }),
                  });
                  if (result.updated && result.targetCommit && result.targetCommit !== repo.baseCommit) {
                    updatedCommits.set(repo.name, result.targetCommit);
                  }
                }
              }, binding);

              throwIfAborted(options.signal);
              if (updatedCommits.size === 0) {
                return current;
              }
              const persisted = await this.state.mutateState(current.config.id, (latest) => {
                const latestGroup = latest.state.worktree?.group;
                if (!latestGroup || latestGroup.ownerChatId !== latest.config.id) {
                  return undefined;
                }
                return {
                  ...latest.state,
                  worktree: {
                    ...latest.state.worktree,
                    group: {
                      ...latestGroup,
                      repositories: latestGroup.repositories.map((repo) => {
                        const nextCommit = updatedCommits.get(repo.name);
                        return nextCommit ? { ...repo, baseCommit: nextCommit } : repo;
                      }),
                    },
                  },
                };
              });
              this.state.emitChatUpdated(persisted);
              return persisted;
            });
          }

          return await this.withRepositoryWorktreeLocks(
            binding.targetKey,
            [current.config.directory, worktreePath],
            async () => {
              const executor = await this.executorProvider.getCommandExecutorAsync(
                getChatWorkspaceId(current),
                current.config.directory,
              );
              throwIfAborted(options.signal);
              const git = GitService.withExecutor(executor);
              if (!(await git.worktreeExists(current.config.directory, worktreePath))) {
                return current;
              }
              const baseBranch = current.config.useSelectedBranchForWorktree
                ? (current.state.worktree?.workingBranch
                  ?? current.config.baseBranch
                  ?? await git.getCurrentBranch(worktreePath))
                : (current.state.worktree?.originalBranch
                  ?? current.config.baseBranch
                  ?? await git.getCurrentBranch(current.config.directory));
              throwIfAborted(options.signal);
              await refreshBaseBranchAndFastForwardWorktree({
                executor,
                git,
                repoDirectory: current.config.directory,
                worktreeDirectory: worktreePath,
                baseBranch,
                directBranch: current.config.useSelectedBranchForWorktree === true,
                onInfo: (message) => log.info(message, { chatId: current.config.id }),
                onDebug: (message) => log.debug(message, { chatId: current.config.id }),
              });
              throwIfAborted(options.signal);
              return current;
            },
          );
        }

        const executor = await this.executorProvider.getCommandExecutorAsync(
          getChatWorkspaceId(current),
          current.config.directory,
        );
        throwIfAborted(options.signal);
        const git = GitService.withExecutor(executor);
        if (!(await git.isGitRepo(current.config.directory))) {
          return current;
        }
        await this.ensureStandaloneChatBranch(current, options.signal);
        throwIfAborted(options.signal);
        await this.withRepositoryWorktreeLocks(binding.targetKey, [current.config.directory], async () => {
          throwIfAborted(options.signal);
          await pullStandaloneBranchSafely({
            executor,
            git,
            directory: current.config.directory,
            onInfo: (message) => log.info(message, { chatId: current.config.id }),
            onDebug: (message) => log.debug(message, { chatId: current.config.id }),
          });
          throwIfAborted(options.signal);
        });
        return current;
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        log.warn("Failed to pull base branch before sending first draft message", {
          chatId: current.config.id,
          error: String(error),
        });
        return current;
      }
    })();

    return await raceWithAbort(syncOperation, options.signal);
  }

  prepareWorktreeInBackground(chat: Chat): void {
    // Worktree preparation is intentionally detached from chat creation, but
    // owns its error state so a rejected promise cannot become silent.
    void this.prepareAndPersistWorktree(chat).then((prepared) => {
      const directory = prepared.state.worktree?.worktreePath;
      if (directory && prepared.state.status === "idle" && !prepared.state.session?.id) {
        this.onWorktreeReady?.(prepared, directory);
      }
    }).catch(async (error) => {
      try {
        await this.persistPreparationFailure(chat, error);
      } catch (failureError) {
        log.error("Failed to persist deferred chat worktree preparation failure", {
          chatId: chat.config.id,
          error: String(failureError),
        });
      }
    });
  }

  async cleanupWorktree(chat: Chat): Promise<void> {
    this.invalidateCachedWorktree(chat.config.id);
    const group = chat.state.worktree?.group;
    if (group && chat.config.useWorktree) {
      if (group.ownerChatId !== chat.config.id) throw new Error("Cannot remove a repository group owned by another chat.");
      const binding = await getChatExecutionHostBinding(this.state, chat);
      const directories = [
        group.sourceDirectory,
        ...group.repositories.map((repo) => joinExecutionPath(group.sourceDirectory, repo.name)),
      ];
      await this.withRepositoryWorktreeLocks(binding.targetKey, directories, async () => {
        await this.withGroupExecutor(chat, group.sourceDirectory, (executor) => cleanRepositoryGroup(executor, group), binding);
      });
      return;
    }
    const worktreePath = chat.state.worktree?.worktreePath;
    if (!chat.config.useWorktree || !worktreePath) {
      return;
    }

    const binding = await getChatExecutionHostBinding(this.state, chat);
    await this.withRepositoryWorktreeLocks(binding.targetKey, [chat.config.directory], async () => {
      const executor = await executionHostService.getCommandExecutor(binding, {
        directory: chat.config.directory,
        operationId: `chat-cleanup:${chat.config.id}`,
        localUserId: requireExecutionOwnerUserId(),
      });
      try {
        const git = GitService.withExecutor(executor);
        const managedWorktreePath = await git.assertCanonicalManagedWorktreePath(
          chat.config.directory, chat.config.id, worktreePath,
        );
        await git.ensureWorktreeRemoved(chat.config.directory, managedWorktreePath, { force: true });
      } finally {
        closeCommandExecutor(executor);
      }
    });
  }

  private async withRepositoryWorktreeLocks<T>(
    bindingTargetKey: string,
    directories: readonly string[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(
      directories.map((directory) => `${bindingTargetKey}\0${normalizeExecutionPath(directory)}`),
    )].sort();
    const run = async (index: number): Promise<T> => {
      if (index >= keys.length) return await operation();
      return await this.repositoryWorktreeOperations.run(keys[index]!, () => run(index + 1));
    };
    return await run(0);
  }

  private async withGroupExecutor<T>(
    chat: Chat,
    directory: string,
    action: (executor: CommandExecutor) => Promise<T>,
    resolvedBinding?: Awaited<ReturnType<typeof getChatExecutionHostBinding>>,
  ): Promise<T> {
    const binding = resolvedBinding ?? await getChatExecutionHostBinding(this.state, chat);
    const executor = await executionHostService.getCommandExecutor(binding, {
      directory,
      operationId: `chat-group:${chat.config.id}`,
      localUserId: requireExecutionOwnerUserId(),
    });
    try {
      return await action(executor);
    } finally {
      closeCommandExecutor(executor);
    }
  }

  async waitForPreparation(chatId: string): Promise<void> {
    const preparation = this.pendingWorktreePreparations.get(chatId);
    if (preparation) {
      try {
        await preparation;
      } catch (error) {
        log.warn("Chat worktree preparation ended during deletion", { chatId, error: String(error) });
      }
    }
  }

  async renameAutogeneratedWorktreeBranch(
    chat: Chat,
    previousGeneratedName: string,
  ): Promise<ChatMetadata | null> {
    const latest = await this.state.getChatSummary(chat.config.id);
    if (
      !latest
      || !latest.config.useWorktree
      || latest.config.useSelectedBranchForWorktree
      || latest.config.name !== chat.config.name
    ) {
      return null;
    }

    const baseSlug = trySanitizeBranchName(latest.config.name);
    if (!baseSlug) {
      return null;
    }

    const candidates = buildBranchRenameCandidates(baseSlug, latest.config.id);
    if (latest.state.worktree?.group) {
      return await this.renameAutogeneratedGroupBranch(latest, candidates);
    }
    return await this.renameAutogeneratedSingleRepoBranch(latest, previousGeneratedName, candidates);
  }

  private async renameAutogeneratedSingleRepoBranch(
    chat: Chat,
    previousGeneratedName: string,
    candidates: readonly string[],
  ): Promise<ChatMetadata | null> {
    const worktree = chat.state.worktree;
    const oldBranch = worktree?.workingBranch;
    const recordedWorktreePath = worktree?.worktreePath;
    if (!oldBranch || !recordedWorktreePath || worktree.workingBranchCreatedByClanky !== true) {
      return null;
    }

    const expectedInitialBranch = this.buildWorkingBranchName({
      ...chat,
      config: { ...chat.config, name: previousGeneratedName },
    });
    if (oldBranch !== expectedInitialBranch) {
      return null;
    }

    const workspaceId = getChatWorkspaceId(chat);
    const executor = await this.executorProvider.getCommandExecutorAsync(
      workspaceId,
      chat.config.directory,
    );
    const git = GitService.withExecutor(executor);
    const worktreePath = await git.assertCanonicalManagedWorktreePath(
      chat.config.directory,
      chat.config.id,
      recordedWorktreePath,
    );

    if (await git.getSymbolicBranch(worktreePath) !== oldBranch) {
      return null;
    }
    if (await git.getBranchUpstream(worktreePath, oldBranch) !== null) {
      return null;
    }
    if (await git.hasRemoteTrackingBranch(worktreePath, oldBranch)) {
      return null;
    }

    let renamedTo: string | null = null;
    for (const candidate of candidates) {
      if (candidate === oldBranch) {
        return null;
      }
      if (!await isBranchCandidateAvailableInRepo(git, worktreePath, candidate)) {
        continue;
      }
      if (await git.getSymbolicBranch(worktreePath) !== oldBranch) {
        return null;
      }
      try {
        await git.renameBranch(worktreePath, oldBranch, candidate);
        renamedTo = candidate;
        break;
      } catch (error) {
        log.warn("Failed to rename worktree branch candidate", {
          chatId: chat.config.id,
          oldBranch,
          candidate,
          error: String(error),
        });
        const currentHead = await git.getSymbolicBranch(worktreePath);
        if (currentHead === candidate) {
          renamedTo = candidate;
          break;
        }
        if (currentHead !== oldBranch) {
          await rollbackSingleRepoBranchRename(git, worktreePath, candidate, oldBranch);
          return null;
        }
      }
    }

    if (!renamedTo) {
      return null;
    }

    const nextBranch = renamedTo;
    if (await git.getSymbolicBranch(worktreePath) !== nextBranch) {
      await rollbackSingleRepoBranchRename(git, worktreePath, nextBranch, oldBranch);
      return null;
    }

    let persisted = false;
    let updated: ChatMetadata | null;
    try {
      updated = await this.state.mutateMetadata(chat.config.id, (current) => {
        if (
          !current.config.useWorktree
          || current.config.useSelectedBranchForWorktree
          || current.state.worktree?.workingBranchCreatedByClanky !== true
          || current.state.worktree?.workingBranch !== oldBranch
          || current.state.worktree?.worktreePath !== recordedWorktreePath
        ) {
          return undefined;
        }
        persisted = true;
        return {
          ...current.state,
          worktree: {
            ...current.state.worktree,
            workingBranch: nextBranch,
          },
        };
      });
    } catch (error) {
      await rollbackSingleRepoBranchRename(git, worktreePath, nextBranch, oldBranch);
      throw error;
    }

    if (!persisted || !updated) {
      await rollbackSingleRepoBranchRename(git, worktreePath, nextBranch, oldBranch);
      return null;
    }

    log.info("Renamed autogenerated chat worktree branch", {
      chatId: chat.config.id,
      oldBranch,
      newBranch: nextBranch,
    });
    this.state.emitChatUpdated(updated);
    return updated;
  }

  private async renameAutogeneratedGroupBranch(
    chat: Chat,
    candidates: readonly string[],
  ): Promise<ChatMetadata | null> {
    const initialGroup = chat.state.worktree?.group;
    if (!initialGroup || initialGroup.ownerChatId !== chat.config.id) {
      return null;
    }

    return await this.repositoryGroupOperations.run(initialGroup.ownerChatId, async () => {
      const latest = await this.state.getChatSummary(chat.config.id);
      const group = latest?.state.worktree?.group;
      if (
        !latest
        || !latest.config.useWorktree
        || latest.config.name !== chat.config.name
        || !group
        || group.ownerChatId !== latest.config.id
        || group.branch !== `chat-${group.ownerChatId}`
      ) {
        return null;
      }

      const workspaceId = getChatWorkspaceId(latest);
      if (await hasRepositoryGroupDependents(latest.config.id, workspaceId)) {
        return null;
      }

      const oldBranch = group.branch;
      let updated: ChatMetadata | null = null;
      const renamedTo = await this.withGroupExecutor(latest, group.sourceDirectory, (executor) =>
        renameRepositoryGroupBranch(
          executor,
          group,
          latest.state.worktree?.worktreePath,
          candidates,
          async (newBranch) => {
            let persisted = false;
            const saved = await this.state.mutateMetadata(latest.config.id, (current) => {
              const currentGroup = current.state.worktree?.group;
              if (
                !current.config.useWorktree
                || !currentGroup
                || currentGroup.ownerChatId !== latest.config.id
                || currentGroup.branch !== oldBranch
              ) {
                return undefined;
              }
              persisted = true;
              return {
                ...current.state,
                worktree: {
                  ...current.state.worktree,
                  group: {
                    ...currentGroup,
                    branch: newBranch,
                  },
                },
              };
            });
            if (persisted) {
              updated = saved;
            }
            return persisted;
          },
        ),
      );

      if (!renamedTo || !updated) {
        return null;
      }

      log.info("Renamed autogenerated repository group branch", {
        chatId: latest.config.id,
        oldBranch,
        newBranch: renamedTo,
      });
      this.state.emitChatUpdated(updated);
      return updated;
    });
  }

  private prepareAndPersistWorktree(chat: Chat, signal?: AbortSignal): Promise<Chat> {
    const existing = this.pendingWorktreePreparations.get(chat.config.id);
    if (existing) {
      return existing;
    }

    const preparation = this.doPrepareAndPersistWorktree(chat, signal).finally(() => {
      if (this.pendingWorktreePreparations.get(chat.config.id) === preparation) {
        this.pendingWorktreePreparations.delete(chat.config.id);
      }
    });
    this.pendingWorktreePreparations.set(chat.config.id, preparation);
    return preparation;
  }

  private async doPrepareAndPersistWorktree(chat: Chat, signal?: AbortSignal): Promise<Chat> {
    const nextWorktreeState = await this.prepareWorktreeState(chat, {
      syncBaseBranch: !chat.config.skipBaseBranchSync,
      signal,
    });
    // Record ownership even if startup was cancelled while Git was creating it.
    const latest = await this.state.getChat(chat.config.id);
    if (!latest) {
      if (!await saveTrashedChatWorktree(chat.config.id, nextWorktreeState, { allowSubagent: true })) {
        await this.cleanupWorktree({ ...chat, state: { ...chat.state, worktree: nextWorktreeState } });
      }
      return { ...chat, state: { ...chat.state, worktree: nextWorktreeState } };
    }
    const worktreeChanged =
      latest.state.worktree?.originalBranch !== nextWorktreeState.originalBranch
      || latest.state.worktree?.workingBranch !== nextWorktreeState.workingBranch
      || latest.state.worktree?.worktreePath !== nextWorktreeState.worktreePath;
    const shouldClearCreationStage =
      latest.state.status === "idle"
      && latest.state.messages.length === 0
      && latest.state.startupStage === "preparing_workspace";
    if (!worktreeChanged && !shouldClearCreationStage) {
      return latest;
    }

    let updated: Chat;
    try {
      updated = await this.state.updateState(latest, {
        ...latest.state,
        worktree: nextWorktreeState,
        ...(shouldClearCreationStage ? { startupStage: undefined } : {}),
        lastActivityAt: latest.state.lastActivityAt ?? createTimestamp(),
      }, {
        expectedStatus: latest.state.status,
      });
    } catch (error) {
      if (!await saveTrashedChatWorktree(chat.config.id, nextWorktreeState, { allowSubagent: true })) throw error;
      log.debug("Retained prepared worktree after concurrent chat deletion", { chatId: chat.config.id });
      return { ...chat, state: { ...chat.state, worktree: nextWorktreeState } };
    }
    this.state.emitChatUpdated(updated);
    return updated;
  }

  private async persistPreparationFailure(chat: Chat, error: unknown): Promise<void> {
    const latest = await this.state.getChat(chat.config.id);
    if (!latest) {
      log.warn("Deferred chat worktree preparation failed after chat deletion", {
        chatId: chat.config.id,
        error: String(error),
      });
      return;
    }

    log.error("Deferred chat worktree preparation failed", {
      chatId: chat.config.id,
      error: String(error),
    });
    await this.state.markChatError(latest, `Failed to prepare chat workspace: ${String(error)}`);
  }

  private async ensureStandaloneChatBranch(chat: Chat, signal?: AbortSignal): Promise<void> {
    const expectedBranch = chat.config.baseBranch?.trim();
    if (!expectedBranch) {
      return;
    }

    const executor = await this.executorProvider.getCommandExecutorAsync(getChatWorkspaceId(chat), chat.config.directory);
    throwIfAborted(signal);
    const git = GitService.withExecutor(executor);
    const isGitRepo = await git.isGitRepo(chat.config.directory);
    throwIfAborted(signal);
    if (!isGitRepo) {
      return;
    }

    try {
      await git.assertValidBranchName(chat.config.directory, expectedBranch);
      throwIfAborted(signal);
    } catch (error) {
      if (error instanceof InvalidBranchNameError) {
        throw new InvalidChatBaseBranchError(expectedBranch);
      }
      throw error;
    }

    let currentBranch: string;
    let selectedBranch: string;
    try {
      const remoteBase = await git.parseRemoteBranchReference(
        chat.config.directory,
        expectedBranch,
      );
      currentBranch = await git.getCurrentBranch(chat.config.directory);
      if (remoteBase) {
        selectedBranch = await git.checkoutRemoteBranch(
          chat.config.directory,
          remoteBase.branch,
          remoteBase.ref,
        );
      } else {
        const result = await git.ensureBranch(chat.config.directory, expectedBranch, {
          autoCheckout: true,
        });
        currentBranch = result.currentBranch;
        selectedBranch = result.expectedBranch;
        if (!result.checkedOut) {
          return;
        }
      }
      throwIfAborted(signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new ChatBranchCheckoutError(
        expectedBranch,
        `Unable to switch the standalone chat to branch '${expectedBranch}'. ${String(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }

    if (currentBranch !== selectedBranch) {
      log.info("Checked out selected branch for standalone chat", {
        chatId: chat.config.id,
        fromBranch: currentBranch,
        toBranch: selectedBranch,
      });
    }
  }

  private buildWorkingBranchName(chat: Chat): string {
    if (chat.config.useChatNameAsBranch) {
      return sanitizeBranchName(chat.config.name);
    }
    return `chat-${sanitizeBranchName(chat.config.name)}-${chat.config.id.slice(0, 8)}`;
  }

  private async resolveSelectedWorktreeBranch(
    chat: Chat,
    git: GitService,
  ): Promise<SelectedWorktreeBranch> {
    const persistedBranch = chat.state.worktree?.workingBranch;
    if (persistedBranch) {
      await git.assertValidBranchName(chat.config.directory, persistedBranch);
      const persistedBaseBranch = chat.config.baseBranch?.trim();
      if (persistedBaseBranch) {
        const remoteBranch = await git.parseRemoteBranchReference(
          chat.config.directory,
          persistedBaseBranch,
        );
        if (remoteBranch?.branch === persistedBranch) {
          return {
            branchName: persistedBranch,
            remoteRef: remoteBranch.ref,
          };
        }
      }
      return { branchName: persistedBranch };
    }

    const selectedBranch = chat.config.baseBranch?.trim();
    if (!selectedBranch) {
      throw new Error(
        `Chat ${chat.config.id} is configured to use the selected worktree branch but has no selected branch.`,
      );
    }

    const remoteBranch = await git.parseRemoteBranchReference(
      chat.config.directory,
      selectedBranch,
    );
    const branchName = remoteBranch?.branch ?? selectedBranch;
    await git.assertValidBranchName(chat.config.directory, branchName);
    return {
      branchName,
      ...(remoteBranch ? { remoteRef: remoteBranch.ref } : {}),
    };
  }

  private async addSelectedBranchWorktree(
    git: GitService,
    chat: Chat,
    worktreePath: string,
    selectedBranch: SelectedWorktreeBranch,
  ): Promise<void> {
    const localBranchExists = await git.branchExists(
      chat.config.directory,
      `refs/heads/${selectedBranch.branchName}`,
    );

    if (!selectedBranch.remoteRef) {
      if (!localBranchExists) {
        throw new Error(`Selected local branch "${selectedBranch.branchName}" does not exist.`);
      }
      await git.addWorktreeForExistingBranch(
        chat.config.directory,
        worktreePath,
        selectedBranch.branchName,
        { force: true },
      );
      return;
    }

    const remoteBranchExists = await git.branchExists(
      chat.config.directory,
      `refs/remotes/${selectedBranch.remoteRef}`,
    );
    if (!remoteBranchExists) {
      throw new Error(`Selected remote branch "${selectedBranch.remoteRef}" does not exist.`);
    }

    if (localBranchExists) {
      const upstream = await git.getBranchUpstream(
        chat.config.directory,
        selectedBranch.branchName,
      );
      if (upstream !== selectedBranch.remoteRef) {
        throw new Error(
          `Local branch "${selectedBranch.branchName}" does not track selected remote branch "${selectedBranch.remoteRef}".`,
        );
      }
      await git.addWorktreeForExistingBranch(
        chat.config.directory,
        worktreePath,
        selectedBranch.branchName,
        { force: true },
      );
      return;
    }

    await git.addWorktreeForRemoteBranch(
      chat.config.directory,
      worktreePath,
      selectedBranch.branchName,
      selectedBranch.remoteRef,
    );
  }
}

const MAX_BRANCH_RENAME_COLLISION_ATTEMPTS = 10;

function buildBranchRenameCandidates(baseSlug: string, chatId: string): string[] {
  const shortId = chatId.slice(0, 8);
  const candidates = [baseSlug, `${baseSlug}-${shortId}`];
  for (let suffix = 2; suffix <= MAX_BRANCH_RENAME_COLLISION_ATTEMPTS; suffix++) {
    candidates.push(`${baseSlug}-${shortId}-${suffix}`);
  }
  return candidates;
}

async function rollbackSingleRepoBranchRename(
  git: GitService,
  directory: string,
  fromBranch: string,
  toBranch: string,
): Promise<void> {
  try {
    const currentHead = await git.getSymbolicBranch(directory);
    if (currentHead === toBranch || await git.branchExists(directory, `refs/heads/${toBranch}`)) {
      return;
    }
    if (currentHead === fromBranch || await git.branchExists(directory, `refs/heads/${fromBranch}`)) {
      await git.renameBranch(directory, fromBranch, toBranch);
    }
  } catch (rollbackError) {
    log.warn("Failed to roll back worktree branch rename", {
      directory,
      fromBranch,
      toBranch,
      error: String(rollbackError),
    });
  }
}
