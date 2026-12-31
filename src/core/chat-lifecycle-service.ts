/**
 * Chat creation, configuration, and deletion workflows.
 */

import type { Chat, ChatConfig } from "@/shared";
import {
  DEFAULT_CHAT_CONFIG,
  createInitialChatState,
  ChatBusyError,
  ChatNotMarkableError,
  getCurrentChatDirectory,
  isChatBusyStatus,
  isStandaloneChat,
  isSubagentChat,
  getChatWorkspaceId,
  isWorkspaceChat,
  hasRemoteChatContinuity,
  resolveChatAdapter,
} from "@/shared/chat";
import { createAgentSettings, hasWorkspaceAdapter } from "@/shared/settings";
import { createTimestamp } from "@/shared/events";
import { createLogger } from "@pablozaiden/webapp/server";
import { logHarnessFailure } from "../backends/harness-diagnostics";
import { buildGeneratedChatName, generatedChatNamePrefixes } from "./chat-name";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { managedCredentialService } from "./managed-credential-service";
import { createChatLatencyTimer } from "./chat-latency-instrumentation";
import {
  assertGitBackedWorkspace,
  assertWorktreesAllowed,
  isGitBackedWorkspace,
} from "./workspace-capabilities";
import type {
  ChatConfigUpdates,
  ChatConversationPort,
  ChatLifecyclePort,
  ChatSessionPort,
  ChatStatePort,
  ChatWorktreePort,
  CreateAutomationRunChatOptions,
  CreateChatOptions,
  CreateExecutionHostChatOptions,
} from "./chat-service-contracts";
import { requireExecutionOwnerUser } from "../context/user-context";
import { executionHostService } from "./execution-host-service";
import { closeCommandExecutor } from "./command-executor";
import { planRepositoryGroup } from "./repository-group-service";
import {
  EXECUTION_HOST_CAPABILITY_VERSIONS,
  executionHostBindingsEqual,
  getAgentExecutionHostCapability,
} from "@/shared/execution-host";
import { DomainError } from "../domain/domain-error";
import { deleteTrashedChat, hasRepositoryGroupDependents } from "../persistence/chats/trash";
import { hasActiveChatAutomation } from "../persistence/automations";
import { isPersistenceError } from "../persistence/errors";
import { listAllChatsByWorkspace, listAncestorChatIds, listDescendantChats } from "../persistence/chats";
import type { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import type { ChatHistoryExportService } from "./chat-history-export-service";
import { conversationAttachmentService } from "./conversation-attachment-service";
import { resourcePrivacyEventEmitter } from "./event-emitter";
import { preferencesManager } from "./preferences-manager";
import {
  assertBundleInstructionsWithinLimit,
  resolveChatAgentProfile,
  type ResolvedChatAgentProfile,
} from "./agent-profile-loader";
import type { ModelConfig } from "@/shared/model";

const log = createLogger("chat-lifecycle-service");

export interface ChatLifecycleServiceDependencies {
  state: ChatStatePort;
  worktree: ChatWorktreePort;
  session: ChatSessionPort;
  conversation: ChatConversationPort;
  historyExport: Pick<ChatHistoryExportService, "cleanup">;
  repositoryGroupOperations: KeyedOperationQueue;
  parentLifecycleOperations: KeyedOperationQueue;
  cancelSideChatBootstrap?: (chatId: string) => Promise<void>;
}

function createChatState(id: string, options: CreateChatOptions | CreateExecutionHostChatOptions): Chat["state"] {
  const state = createInitialChatState(id);
  if (options.initialStatus !== undefined) state.status = options.initialStatus;
  if (options.initialStartupStage !== undefined) state.startupStage = options.initialStartupStage;
  if (options.initialMessages !== undefined) state.messages = options.initialMessages;
  if (options.initialToolCalls !== undefined) state.toolCalls = options.initialToolCalls;
  return state;
}

function resolveChatModelConfig(
  options: CreateChatOptions | CreateExecutionHostChatOptions,
  defaultModel?: ModelConfig,
): ModelConfig {
  if (options.modelProviderID && options.modelID) {
    return {
      providerID: options.modelProviderID,
      modelID: options.modelID,
      variant: options.modelVariant ?? "",
    };
  }
  if (defaultModel) {
    return {
      providerID: defaultModel.providerID,
      modelID: defaultModel.modelID,
      variant: defaultModel.variant ?? "",
    };
  }
  throw new DomainError(
    "invalid_agent_config",
    "A model must be provided because the selected agent configuration does not define a default model.",
  );
}

function sharedChatConfig(
  options: CreateChatOptions | CreateExecutionHostChatOptions,
  parentChat: Chat | undefined,
  now: string,
  model: ModelConfig,
  autoContinueOnProviderLimit = false,
) {
  return {
    ...(parentChat ? { parentChatId: parentChat.config.id } : {}),
    model,
    startWithPlan: options.startWithPlan === true,
    autoApprovePermissions: true,
    autoContinueOnProviderLimit,
    ...(options.isPrivate === true || (options.isPrivate === undefined && parentChat?.config.isPrivate === true)
      ? { isPrivate: true }
      : {}),
    createdAt: now,
    updatedAt: now,
    mode: DEFAULT_CHAT_CONFIG.mode,
  } satisfies Partial<ChatConfig>;
}

export class ChatLifecycleService implements ChatLifecyclePort {
  private readonly repositoryGroupOperations: KeyedOperationQueue;
  private readonly parentLifecycleOperations: KeyedOperationQueue;
  private readonly state: ChatStatePort;
  private readonly worktree: ChatWorktreePort;
  private readonly session: ChatSessionPort;
  private readonly conversation: ChatConversationPort;
  private readonly historyExport: Pick<ChatHistoryExportService, "cleanup">;
  private readonly cancelSideChatBootstrap: (chatId: string) => Promise<void>;

  constructor(dependencies: ChatLifecycleServiceDependencies) {
    this.state = dependencies.state;
    this.worktree = dependencies.worktree;
    this.session = dependencies.session;
    this.conversation = dependencies.conversation;
    this.historyExport = dependencies.historyExport;
    this.repositoryGroupOperations = dependencies.repositoryGroupOperations;
    this.parentLifecycleOperations = dependencies.parentLifecycleOperations;
    this.cancelSideChatBootstrap = dependencies.cancelSideChatBootstrap ?? (async () => {});
  }

  private async runWithParentLifecycleLock<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const ancestors = await listAncestorChatIds(chatId);
    const rootId = ancestors.at(-1) ?? chatId;
    return await this.parentLifecycleOperations.run(rootId, operation);
  }

  private async resolveParentChat(
    parentChatId: string | undefined,
    childChatId: string,
    requestedScope?: ChatConfig["scope"],
  ): Promise<Chat | undefined> {
    if (parentChatId === undefined) {
      return undefined;
    }
    const normalized = parentChatId.trim();
    if (!normalized) {
      throw new DomainError("parent_chat_invalid", "parentChatId must be a non-empty chat ID.");
    }
    if (normalized === childChatId) {
      throw new DomainError("parent_chat_invalid", "A chat cannot be its own parent.");
    }
    if (requestedScope === "automation" || requestedScope === "home_dispatch" || requestedScope === "live_voice") {
      throw new DomainError("parent_chat_invalid", "Automation and ephemeral chats cannot be linked to a parent chat.");
    }
    const parent = await this.state.getChatSummary(normalized);
    if (!parent) {
      throw new DomainError("parent_chat_not_found", "Parent chat not found.");
    }
    if (parent.config.scope === "home_dispatch" || parent.config.scope === "live_voice") {
      throw new DomainError(
        "parent_chat_invalid",
        "Ephemeral chats cannot own subagent chats. Create a standalone chat instead (parentChat: null).",
      );
    }
    return parent;
  }

  async createChat(options: CreateChatOptions): Promise<Chat> {
    const timer = createChatLatencyTimer();
    const workspace = await timer.measure("workspace_lookup", () => this.state.getWorkspace(options.workspaceId));
    if (!workspace) {
      throw new Error(`Workspace not found: ${options.workspaceId}`);
    }
    const id = options.chatId ?? crypto.randomUUID();
    const parentChat = await this.resolveParentChat(options.parentChatId, id, options.scope);
    if (
      options.expectedExecutionHostBinding
      && !executionHostBindingsEqual(
        options.expectedExecutionHostBinding,
        workspace.executionHostBinding,
      )
    ) {
      throw new DomainError(
        "execution_host_binding_stale",
        "The workspace execution host changed while creating the chat.",
      );
    }
    const chatAdapter = options.adapter ?? workspace.serverSettings.agent.adapter;
    if (!hasWorkspaceAdapter(workspace.serverSettings, chatAdapter)) {
      throw new DomainError(
        "workspace_provider_not_enabled",
        `The selected provider (${chatAdapter}) is not enabled for this workspace.`,
        { details: { workspaceId: workspace.id, adapter: chatAdapter } },
      );
    }
    const chatAgent = createAgentSettings(chatAdapter);
    await executionHostService.requireBindingCapability(
      workspace.executionHostBinding,
      getAgentExecutionHostCapability(chatAgent.adapter),
      undefined,
      1,
    );
    const scope: ChatConfig["scope"] = parentChat ? "subagent" : (options.scope ?? DEFAULT_CHAT_CONFIG.scope);
    const multiGit = workspace.workspaceType === "multi-git";
    const groupExecution = multiGit && !options.sharedGroup
      && !((scope === "automation" || scope === "home_dispatch" || scope === "live_voice") && options.useWorktree === false && options.prepareWorktreeOnCreate === false);
    if (multiGit && (options.baseBranch !== undefined || options.useSelectedBranchForWorktree || options.useChatNameAsBranch)) {
      throw new DomainError("repository_group_unavailable", "Choose a base per repository. Top-level branch options apply only to single-repository workspaces.");
    }
    if (groupExecution && ((options.directory !== undefined && options.directory !== workspace.directory) || options.useWorktree === false)) {
      throw new DomainError("repository_group_unavailable", "Multirepository chats use an isolated group at the workspace directory.");
    }
    if (!multiGit && options.repositoryBases !== undefined) {
      throw new DomainError("repository_group_unavailable", "Per-repository bases require a multirepository workspace.");
    }
    const usesDirectRepositoryBranch = multiGit
      && Boolean(options.repositoryBases?.some((base) => base.useSelectedBranch === true));
    if (usesDirectRepositoryBranch && (scope !== "workspace" || !groupExecution)) {
      throw new DomainError("repository_group_unavailable", "Using a selected repository branch directly requires a workspace chat with a managed worktree group.");
    }
    if (options.directory !== undefined) {
      await executionHostService.assertDirectoryExists(
        workspace.executionHostBinding,
        options.directory,
      );
    }

    if (
      !multiGit && !isGitBackedWorkspace(workspace)
      && (
        options.useWorktree === true
        || options.useSelectedBranchForWorktree === true
        || options.baseBranch !== undefined
      )
    ) {
      assertGitBackedWorkspace(
        workspace,
        "Directory workspaces do not support branches or worktrees.",
      );
    }
    const useWorktree = groupExecution || (isGitBackedWorkspace(workspace)
      ? (options.useWorktree ?? DEFAULT_CHAT_CONFIG.useWorktree)
      : false);
    if (useWorktree) {
      assertWorktreesAllowed(workspace);
    }
    if (
      options.useSelectedBranchForWorktree === true
      && (
        scope !== "workspace"
        || !useWorktree
        || !options.baseBranch?.trim()
        || options.useChatNameAsBranch
      )
    ) {
      throw new Error(
        "Using the selected branch in a worktree requires a workspace chat, an enabled worktree, a selected branch, and no chat-name branch.",
      );
    }
    if (options.useSelectedBranchForWorktree === true || usesDirectRepositoryBranch) {
      await executionHostService.requireBindingCapability(
        workspace.executionHostBinding,
        "managedWorktrees",
        undefined,
        EXECUTION_HOST_CAPABILITY_VERSIONS.managedWorktrees,
      );
    }

    const state = createChatState(id, options);
    if (options.sharedGroup) {
      state.worktree = options.sharedGroup;
    } else if (groupExecution) {
      const executor = await executionHostService.getCommandExecutor(workspace.executionHostBinding, {
        directory: workspace.directory,
        operationId: `chat-group:${id}`,
        sshKeyTarget: { kind: "workspace", id: workspace.id },
        provider: chatAgent.provider,
        localUserId: requireExecutionOwnerUser().id,
      });
      try {
        state.worktree = {
          group: await timer.measure("worktree_preparation", () => planRepositoryGroup(
            executor, workspace.directory, id, {
              bases: options.repositoryBases,
              pinnedCommits: scope === "automation" ? options.pinnedRepositoryCommits : undefined,
              defaults: workspace.repositoryBases,
              refresh: options.syncBaseBranch !== false,
            },
          )),
        };
      } finally {
        closeCommandExecutor(executor);
      }
    }
    const now = createTimestamp();
    const explicitName = options.name?.trim() ?? "";
    const chatNameStats = explicitName
      ? null
      : await timer.measure("name_stats", () =>
          this.state.getWorkspaceChatNameStats(options.workspaceId, generatedChatNamePrefixes(workspace.name))
        );
    const nextGeneratedSuffix = chatNameStats
      ? Math.max(chatNameStats.standaloneChatCount + 1, chatNameStats.maxGeneratedSuffix + 1)
      : 1;
    const provisionalModel: ModelConfig = (options.modelProviderID && options.modelID)
      ? { providerID: options.modelProviderID, modelID: options.modelID, variant: options.modelVariant ?? "" }
      : { providerID: "", modelID: "", variant: "" };
    const provisionalName = explicitName || buildGeneratedChatName(workspace.name, nextGeneratedSuffix);
    const baseChat: Chat = {
      config: {
        id,
        name: provisionalName,
        workspaceId: options.workspaceId,
        source: {
          kind: "workspace",
          workspaceId: options.workspaceId,
          adapter: chatAdapter,
        },
        executionHostBinding: workspace.executionHostBinding,
        scope,
        ...sharedChatConfig(
          options,
          parentChat,
          now,
          provisionalModel,
          scope === "workspace"
            ? (options.autoContinueOnProviderLimit ?? workspace.autoContinueOnProviderLimit === true)
            : false,
        ),
        automationContext: options.automationContext,
        ...(options.agentProfile ? { agentProfile: options.agentProfile } : {}),
        directory: options.directory ?? workspace.directory,
        useWorktree,
        useSelectedBranchForWorktree:
          useWorktree && options.useSelectedBranchForWorktree === true,
        ...(useWorktree && options.useChatNameAsBranch ? { useChatNameAsBranch: true } : {}),
        skipBaseBranchSync: options.syncBaseBranch === false,
        baseBranch: isGitBackedWorkspace(workspace) ? options.baseBranch : undefined,
      },
      state,
    };

    // When agentConfig is supplied with useWorktree, prepare the worktree first so
    // manifest loading, contextFiles, skills, and contextModule run against the target branch checkout.
    const shouldPrepareWorktreeOnCreate =
      baseChat.config.useWorktree && (Boolean(options.agentConfig) || (options.prepareWorktreeOnCreate ?? false));
    const prepareBeforeSave = shouldPrepareWorktreeOnCreate && (!groupExecution || Boolean(options.agentConfig));
    const initialChat = prepareBeforeSave || !baseChat.config.useWorktree
      ? baseChat
      : {
          ...baseChat,
          state: {
            ...baseChat.state,
            startupStage: "preparing_workspace" as const,
          },
        };
    await this.worktree.assertWorktreeBranchAvailable(initialChat);
    let preparedChat = prepareBeforeSave
      ? {
          ...initialChat,
          state: {
            ...initialChat.state,
            worktree: await timer.measure("worktree_preparation", () => this.worktree.prepareWorktreeState(initialChat, {
              syncBaseBranch: options.syncBaseBranch ?? true,
            })),
            startupStage: options.initialStartupStage,
            lastActivityAt: initialChat.state.lastActivityAt ?? createTimestamp(),
          },
        }
      : initialChat;

    const cleanupPreparedWorktree = async () => {
      if (prepareBeforeSave && preparedChat.state.worktree) {
        try {
          await this.worktree.cleanupWorktree(preparedChat);
        } catch (cleanupError) {
          log.warn("Failed to clean up worktree after aborted chat creation", {
            chatId: id,
            error: String(cleanupError),
          });
        }
      }
    };

    let resolvedAgent: ResolvedChatAgentProfile | undefined;
    let agentBundleToPersist = options.agentBundle;
    try {
      if (options.agentConfig) {
        const agentBaseDirectory = preparedChat.state.worktree?.worktreePath
          ?? options.directory
          ?? workspace.directory;
        const executor = await executionHostService.getCommandExecutor(workspace.executionHostBinding, {
          directory: agentBaseDirectory,
          operationId: `chat-agent-init:${id}`,
          sshKeyTarget: { kind: "workspace", id: workspace.id },
          provider: chatAgent.provider,
          localUserId: requireExecutionOwnerUser().id,
        });
        try {
          resolvedAgent = await timer.measure("agent_profile_resolution", () =>
            resolveChatAgentProfile({
              executor,
              baseDirectory: agentBaseDirectory,
              input: options.agentConfig!,
              chatId: id,
              workspaceId: workspace.id,
            }),
          );
        } finally {
          closeCommandExecutor(executor);
        }
        agentBundleToPersist = resolvedAgent.bundle;
      }

      const finalModel = resolveChatModelConfig(options, resolvedAgent?.defaultModel);
      const finalProfile = resolvedAgent?.profile ?? options.agentProfile;
      const finalName = explicitName || (finalProfile?.name
        ? `${finalProfile.name} (${nextGeneratedSuffix})`
        : buildGeneratedChatName(workspace.name, nextGeneratedSuffix));

      if (agentBundleToPersist) {
        const userInstructions = workspace.includeUserInstructions
          ? await preferencesManager.getAgentInstructions(requireExecutionOwnerUser().id)
          : undefined;
        assertBundleInstructionsWithinLimit(agentBundleToPersist, {
          userInstructions,
          workspaceInstructions: workspace.agentInstructions,
          automationContext: options.automationContext,
          agentProfile: finalProfile,
        });
      }

      preparedChat = {
        ...preparedChat,
        config: {
          ...preparedChat.config,
          name: finalName,
          model: finalModel,
          ...(finalProfile ? { agentProfile: finalProfile } : {}),
        },
      };
    } catch (error) {
      await cleanupPreparedWorktree();
      throw error;
    }

    const persistAndEmit = async () => {
      try {
        await timer.measure("chat_persistence", async () => {
          await this.state.saveNewChat(preparedChat, agentBundleToPersist);
        });
      } catch (error) {
        await cleanupPreparedWorktree();
        throw error;
      }
      this.state.emitChatCreated(preparedChat, now);
    };
    if (parentChat) {
      await this.runWithParentLifecycleLock(parentChat.config.id, persistAndEmit);
    } else {
      await persistAndEmit();
    }
    if (groupExecution && shouldPrepareWorktreeOnCreate && !prepareBeforeSave) {
      try {
        preparedChat = await this.worktree.ensureWorktree(preparedChat);
      } catch (error) {
        try {
          await this.deleteChat(id);
        } catch (cleanupError) {
          options.onRetainedGroup?.(preparedChat);
          const message = `${String(error)} Cleanup remains pending: ${String(cleanupError)}`;
          await this.state.markChatError(preparedChat, message);
          throw new DomainError("repository_group_unavailable", message, { cause: error });
        }
        throw error;
      }
    }
    if (!shouldPrepareWorktreeOnCreate && preparedChat.config.useWorktree) {
      this.worktree.prepareWorktreeInBackground(preparedChat);
    } else if (preparedChat.state.status === "idle") {
      const prewarmDir = preparedChat.config.useWorktree
        ? preparedChat.state.worktree?.worktreePath
        : preparedChat.config.directory;
      if (prewarmDir) {
        this.session.prewarmChatBackend(preparedChat, { chat: preparedChat, directory: prewarmDir });
      }
    }
    const timing = timer.complete();
    log.info("Chat creation timing", {
      chatId: id,
      totalMs: timing.totalMs,
      stages: timing.stages,
      deferredWorktree: !shouldPrepareWorktreeOnCreate && preparedChat.config.useWorktree,
    });
    return preparedChat;
  }

  async createChatHere(sourceChatId: string): Promise<Chat> {
    const sourceChat = await this.state.getChatSummary(sourceChatId);
    if (!sourceChat) {
      throw new DomainError("chat_not_found", "Chat not found.");
    }
    const group = sourceChat.state.worktree?.group;
    if (!group) return await this.createChatFromSource(sourceChat);
    return await this.repositoryGroupOperations.run(group.ownerChatId, async () => {
      const current = await this.state.getChatSummary(sourceChatId);
      if (!current) throw new DomainError("chat_not_found", "Chat not found.");
      if (current.state.worktree?.group?.ownerChatId !== group.ownerChatId) {
        throw new DomainError("repository_group_unavailable", "The source chat no longer uses this repository group.");
      }
      await this.worktree.resolveWorkingDirectory(current, { prepareWorkspace: false });
      return await this.createChatFromSource(current);
    });
  }

  private async createChatFromSource(sourceChat: Chat): Promise<Chat> {
    if (!isWorkspaceChat(sourceChat)) {
      throw new DomainError(
        "chat_context_unavailable",
        "The source chat does not have a workspace directory.",
      );
    }

    const workspaceId = sourceChat.config.source?.kind === "workspace"
      ? sourceChat.config.source.workspaceId
      : sourceChat.config.workspaceId;
    const sourceBinding = sourceChat.config.executionHostBinding;
    const directory = getCurrentChatDirectory(sourceChat);
    if (!workspaceId || !sourceBinding || !directory) {
      throw new DomainError(
        "chat_context_unavailable",
        "The source chat's workspace directory or execution target is unavailable.",
      );
    }

    const workspace = await this.state.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DomainError(
        "chat_context_unavailable",
        "The source chat's workspace is unavailable.",
      );
    }
    if (!executionHostBindingsEqual(sourceBinding, workspace.executionHostBinding)) {
      throw new DomainError(
        "execution_host_binding_stale",
        "The workspace execution host changed after the source chat was created.",
      );
    }

    const sourceAdapter = resolveChatAdapter(sourceChat, workspace) ?? workspace.serverSettings.agent.adapter;
    return await this.createChat({
      workspaceId,
      adapter: sourceAdapter,
      expectedExecutionHostBinding: sourceBinding,
      directory,
      sharedGroup: sourceChat.state.worktree?.group ? sourceChat.state.worktree : undefined,
      modelProviderID: sourceChat.config.model.providerID,
      modelID: sourceChat.config.model.modelID,
      modelVariant: sourceChat.config.model.variant,
      autoContinueOnProviderLimit: sourceChat.config.autoContinueOnProviderLimit,
      useWorktree: false,
      syncBaseBranch: true,
    });
  }

  async createAutomationRunChat(options: CreateAutomationRunChatOptions): Promise<Chat> {
    return this.createChat({
      ...options,
      scope: "automation",
      prepareWorktreeOnCreate: options.prepareWorktreeOnCreate ?? true,
    });
  }

  async createExecutionHostChat(options: CreateExecutionHostChatOptions): Promise<Chat> {
    await executionHostService.requireBindingCapability(
      options.executionHost,
      "commandExecution",
      undefined,
      1,
    );
    const id = options.chatId ?? crypto.randomUUID();
    const parentChat = await this.resolveParentChat(options.parentChatId, id);
    let resolvedAgent: ResolvedChatAgentProfile | undefined;
    if (options.agentConfig) {
      const executor = await executionHostService.getCommandExecutor(options.executionHost, {
        directory: options.directory,
        operationId: `chat-agent-init:${id}`,
        sshKeyTarget: { kind: "host", host: options.executionHost.host },
        localUserId: requireExecutionOwnerUser().id,
      });
      try {
        resolvedAgent = await resolveChatAgentProfile({
          executor,
          baseDirectory: options.directory,
          input: options.agentConfig,
          chatId: id,
        });
      } finally {
        closeCommandExecutor(executor);
      }
    }
    const finalModel = resolveChatModelConfig(options, resolvedAgent?.defaultModel);
    if (resolvedAgent) {
      assertBundleInstructionsWithinLimit(resolvedAgent.bundle, {
        agentProfile: resolvedAgent.profile,
      });
    }
    const state = {
      ...createChatState(id, options),
      connectionStatus: "disconnected" as const,
    };
    const now = createTimestamp();
    const chat: Chat = {
      config: {
        id,
        name: options.name?.trim() || resolvedAgent?.profile.name || `${options.executionHost.targetKey} chat`,
        source: {
          kind: "execution_host",
          adapter: options.adapter,
          executionHost: options.executionHost,
          directory: options.directory,
        },
        executionHostBinding: options.executionHost,
        scope: parentChat ? "subagent" : "workspace",
        ...sharedChatConfig(
          options,
          parentChat,
          now,
          finalModel,
          !parentChat && options.autoContinueOnProviderLimit === true,
        ),
        ...(resolvedAgent ? { agentProfile: resolvedAgent.profile } : {}),
        directory: options.directory,
        useWorktree: false,
      },
      state,
    };
    const persistAndEmit = async () => {
      await this.state.saveNewChat(chat, resolvedAgent?.bundle);
      this.state.emitChatCreated(chat, now);
    };
    if (parentChat) {
      await this.runWithParentLifecycleLock(parentChat.config.id, persistAndEmit);
    } else {
      await persistAndEmit();
    }
    if (chat.state.status === "idle") {
      this.session.prewarmChatBackend(chat, { chat, directory: options.directory });
    }
    return chat;
  }

  async markChatDone(chatId: string): Promise<Chat | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }
    if (!isStandaloneChat(chat)) {
      throw new ChatNotMarkableError();
    }
    if (
      this.conversation.hasActiveStream(chatId)
      || isChatBusyStatus(chat.state.status)
      || chat.state.status === "reconnecting"
      || chat.state.harness?.providerLimit?.continuation?.status === "attempting"
    ) {
      throw new ChatBusyError();
    }
    await this.session.cancelPrewarm(chatId, { disconnectIfUnused: true });
    if (chat.state.status === "done") {
      await this.releaseDoneChatHarness(chatId);
      return await this.state.getChat(chatId) ?? chat;
    }

    const now = createTimestamp();
    const updated = await this.state.updateState(
      chat,
      {
        ...chat.state,
        status: "done",
        completedAt: chat.state.completedAt ?? now,
        activeMessageId: undefined,
        interruptRequested: false,
        harness: {
          ...chat.state.harness,
          activeTurnAttachmentBytes: 0,
          ...(chat.state.harness?.providerLimit
            ? { providerLimit: { ...chat.state.harness.providerLimit, restoreStatus: "done" as const } }
            : {}),
        },
        lastActivityAt: now,
      },
      { expectedStatus: chat.state.status, statusChangedAt: null },
    );

    const descendants = await listDescendantChats(chatId);
    for (const descendant of descendants) {
      if (
        this.conversation.hasActiveStream(descendant.config.id)
        || isChatBusyStatus(descendant.state.status)
        || descendant.state.status === "reconnecting"
      ) {
        try {
          await this.conversation.interruptChat(descendant.config.id, "Parent chat marked done");
        } catch (error) {
          log.warn("Failed to interrupt subagent child chat when parent marked done", {
            parentChatId: chatId,
            childChatId: descendant.config.id,
            error: String(error),
          });
        }
      }
      await this.releaseDoneChatHarness(descendant.config.id);
    }

    await this.releaseDoneChatHarness(chatId);
    return await this.state.getChat(chatId) ?? updated;
  }

  private async releaseDoneChatHarness(chatId: string): Promise<void> {
    try {
      await this.session.releaseIdleChat(chatId);
    } catch (error) {
      log.warn("Failed to release harness after marking chat done", {
        chatId,
        error: String(error),
      });
    }
  }

  async updateChat(chatId: string, updates: ChatConfigUpdates): Promise<Chat | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }
    if (isWorkspaceChat(chat)) {
      const workspace = await this.state.getWorkspace(getChatWorkspaceId(chat));
      if (!workspace) {
        throw new Error(`Workspace not found: ${getChatWorkspaceId(chat)}`);
      }
      if (workspace.workspaceType === "multi-git" && (
        updates.baseBranch !== undefined || (updates.useWorktree !== undefined && updates.useWorktree !== chat.config.useWorktree)
      )) {
        throw new DomainError("repository_group_unavailable", "A chat's repository group cannot be changed after creation.");
      }
      if (
        !isGitBackedWorkspace(workspace)
        && workspace.workspaceType !== "multi-git"
        && (updates.useWorktree === true || updates.baseBranch !== undefined)
      ) {
        assertGitBackedWorkspace(
          workspace,
          "Directory workspaces do not support branches or worktrees.",
        );
      }
      if (
        updates.useWorktree === true
        && chat.config.useWorktree !== true
      ) {
        assertWorktreesAllowed(workspace);
      }
    } else if (updates.useWorktree === true || updates.baseBranch !== undefined) {
      throw new Error("Direct execution-host chats do not support branches or worktrees");
    }

    const config: ChatConfig = {
      ...chat.config,
      ...updates,
      ...(updates.autoContinueOnProviderLimit !== undefined
        ? { autoContinueOnProviderLimit: isStandaloneChat(chat) ? updates.autoContinueOnProviderLimit : false }
        : {}),
      model: updates.model ? { ...chat.config.model, ...updates.model } : chat.config.model,
      updatedAt: createTimestamp(),
    };

    let updatedChat = await this.state.updateConfig(chatId, config);
    if (!updatedChat) {
      return null;
    }
    if ((updatedChat.config.isPrivate === true) !== (chat.config.isPrivate === true) || updates.source !== undefined) {
      resourcePrivacyEventEmitter.emit({ type: "resource.privacy_changed" });
    }
    if (updates.isPrivate !== undefined || updates.name !== undefined) {
      this.state.emit({ type: "chat.stats.changed", chatId, timestamp: config.updatedAt });
    }

    if (updates.model && updatedChat.state.session?.id) {
      try {
        const backend = await this.session.ensureBackendConnected(updatedChat);
        await this.session.configureSessionModel(
          backend,
          updatedChat.state.session.id,
          updatedChat.config.model.modelID,
          updatedChat.config.model.variant,
        );
        updatedChat = await this.state.getChat(chatId) ?? updatedChat;
      } catch (error) {
        const diagnostic = logHarnessFailure(error, {
          adapter: updatedChat.state.session?.binding?.adapter, operation: "configure", chatId,
        }, "warn");
        updatedChat = await this.state.mutateState(chatId, (current) => ({
          ...current.state, harness: { ...current.state.harness, lastFailure: diagnostic },
        }));
      }
    }

    this.state.emitChatUpdated(updatedChat, updatedChat.config.updatedAt);
    return updatedChat;
  }

  async deleteChat(chatId: string): Promise<boolean> {
    const snapshot = await this.state.getChatSummary(chatId);
    if (!snapshot) return false;
    return await this.runWithParentLifecycleLock(
      chatId,
      () => this.deleteChatWithParentLifecycleLockHeld(chatId),
    );
  }

  async purgeHomeDispatchChat(chatId: string): Promise<{ deleted: boolean; runtimeCleaned: boolean }> {
    const snapshot = await this.state.getChatSummary(chatId);
    if (!snapshot) return { deleted: false, runtimeCleaned: true };
    let runtimeCleaned = true;
    const deleted = await this.runWithParentLifecycleLock(
      chatId,
      () => this.deleteChatWithParentLifecycleLockHeld(chatId, {
        onRuntimeCleanupResult: (complete) => {
          if (!complete) runtimeCleaned = false;
        },
      }),
    );
    return { deleted, runtimeCleaned };
  }

  async deleteChatWithParentLifecycleLockHeld(
    chatId: string,
    options: { emitDeleted?: boolean; onRuntimeCleanupResult?: (complete: boolean) => void } = {},
  ): Promise<boolean> {
    const current = await this.state.getChatSummary(chatId);
    if (!current) return false;
    const descendants = await listDescendantChats(chatId, { includeTrashed: true });
    return await this.withPermanentChatRemoval([...descendants, current], async () => {
      for (const descendant of descendants) {
        await this.deleteSingleChat(descendant, {
          groupLockAlreadyHeld: true,
          emitDeleted: options.emitDeleted,
          onRuntimeCleanupResult: options.onRuntimeCleanupResult,
        });
      }
      return await this.deleteSingleChat(current, {
        groupLockAlreadyHeld: true,
        emitDeleted: options.emitDeleted,
        onRuntimeCleanupResult: options.onRuntimeCleanupResult,
      });
    });
  }

  async deleteWorkspaceSubagentChats(workspaceId: string): Promise<void> {
    const workspaceChats = await listAllChatsByWorkspace(workspaceId, { includeTrashed: true });
    const toDelete: Chat[] = [];
    const seen = new Set<string>();
    const append = (chat: Chat) => {
      if (seen.has(chat.config.id)) return;
      seen.add(chat.config.id);
      toDelete.push(chat);
    };
    for (const chat of workspaceChats) {
      const descendants = await listDescendantChats(chat.config.id, { includeTrashed: true });
      for (const descendant of descendants) {
        append(descendant);
      }
      if (isSubagentChat(chat)) {
        append(chat);
      }
    }
    for (const chat of toDelete) {
      try {
        await this.runWithParentLifecycleLock(chat.config.id, () => this.deleteSingleChat(chat));
      } catch (error) {
        if (chat.config.deletedAt && isPersistenceError(error)) throw error;
        log.warn("Failed to clean up subagent chat during workspace deletion", {
          workspaceId,
          chatId: chat.config.id,
          error: String(error),
        });
      }
    }
  }

  private async deleteSingleChat(
    snapshot: Chat,
    internalOptions: {
      groupLockAlreadyHeld?: boolean;
      emitDeleted?: boolean;
      onRuntimeCleanupResult?: (complete: boolean) => void;
    } = {},
  ): Promise<boolean> {
    const chatId = snapshot.config.id;
    const group = snapshot.state.worktree?.group;
    const execute = async (): Promise<boolean> => {
      const chat = group ? (await this.state.getChatSummary(chatId) ?? snapshot) : snapshot;

      if (hasRemoteChatContinuity(chat) || isChatBusyStatus(chat.state.status) || this.conversation.hasActiveStream(chatId)) {
        try {
          await this.conversation.interruptChat(chatId);
        } catch (error) {
          log.warn("Failed to interrupt chat before deletion", { chatId, error: String(error) });
        }
      }
      await this.cancelSideChatBootstrap(chatId);
      if (group) await this.worktree.waitForPreparation(chatId);

      const complete = await this.cleanupChatRuntime(chat, {
        continueOnError: chat.config.scope === "home_dispatch",
        closeStream: () => this.conversation.closeActiveStream(chatId),
      });
      internalOptions.onRuntimeCleanupResult?.(complete);
      if (!complete && group) {
        throw new DomainError("repository_group_unavailable", "The chat was kept because its repository group could not be safely cleaned up.");
      }
      // The parent may still be in Trash in another workspace.
      const deleted = chat.config.deletedAt
        ? await deleteTrashedChat(chatId, chat.config.deletedAt, { allowSubagent: true })
        : await this.state.deletePersistedChat(chatId);
      if (deleted && internalOptions.emitDeleted !== false) {
        this.state.emitChatDeleted(chat, createTimestamp());
      }
      return deleted;
    };
    return internalOptions.groupLockAlreadyHeld
      ? await execute()
      : await this.withPermanentChatRemoval(snapshot, execute);
  }

  async withPermanentChatRemoval<T>(
    chatOrChats: Chat | readonly Chat[],
    remove: () => Promise<T>,
  ): Promise<T> {
    const chats = Array.isArray(chatOrChats) ? chatOrChats : [chatOrChats];
    const ownerIds = [...new Set(
      chats
        .map((chat) => chat.state.worktree?.group?.ownerChatId)
        .filter((ownerId): ownerId is string => Boolean(ownerId)),
    )].sort();
    const runWithLocks = async (index: number): Promise<T> => {
      if (index >= ownerIds.length) {
        const removingIds = new Set(chats.map((chat) => chat.config.id));
        for (const chat of chats) {
          const group = chat.state.worktree?.group;
          const { id, workspaceId } = chat.config;
          if (workspaceId && chat.state.worktree && await hasActiveChatAutomation(workspaceId, id)) {
            throw new DomainError("automation_source_in_use", "Stop the automation using this chat's worktree before deleting it.");
          }
          if (!group) continue;
          if (
            id === group.ownerChatId
            && workspaceId
            && await hasRepositoryGroupDependents(id, workspaceId, removingIds)
          ) {
            throw new DomainError("repository_group_in_use", "Other chats share this directory. Permanently delete them before deleting this chat.");
          }
        }
        return await remove();
      }
      return await this.repositoryGroupOperations.run(ownerIds[index]!, () => runWithLocks(index + 1));
    };
    return await runWithLocks(0);
  }

  private buildArtifactCleanupSteps(
    chat: Chat,
  ): Array<{ label: string; run: () => Promise<void | boolean>; requiresRuntimeCleanup?: boolean }> {
    const historyRecovery = chat.state.harness?.historyRecovery;
    const historyExports = new Map(
      (chat.state.harness?.historyRecoveryCleanup ?? []).map((recovery) => [recovery.id, recovery]),
    );
    if (historyRecovery && historyRecovery.status !== "complete") {
      historyExports.set(historyRecovery.id, historyRecovery);
    }
    return [
      ...Array.from(historyExports.values(), (recovery) => ({
        label: "chat history export",
        requiresRuntimeCleanup: true,
        run: () => this.historyExport.cleanup(chat, recovery, { markComplete: false }),
      })),
      {
        label: "chat attachments",
        requiresRuntimeCleanup: true,
        run: () => conversationAttachmentService.cleanup({ kind: "chat", id: chat.config.id }),
      },
      {
        label: "chat worktree",
        requiresRuntimeCleanup: true,
        run: () => this.worktree.cleanupWorktree(chat),
      },
    ];
  }

  private async runCleanupSteps(
    chatId: string,
    cleanupSteps: ReadonlyArray<{ label: string; run: () => Promise<void | boolean>; requiresRuntimeCleanup?: boolean }>,
    continueOnError: boolean,
  ): Promise<boolean> {
    let succeeded = true;
    for (const step of cleanupSteps) {
      if (step.requiresRuntimeCleanup && !succeeded) continue;
      if (!continueOnError) {
        if (await step.run() === false) return false;
        continue;
      }

      try {
        const stepSucceeded = await step.run();
        if (stepSucceeded === false) {
          succeeded = false;
        }
      } catch (error) {
        succeeded = false;
        log.error("Deferred chat cleanup step failed", {
          chatId,
          step: step.label,
          error: String(error),
        });
      }
    }
    return succeeded;
  }

  private async cleanupChatRuntime(
    chat: Chat,
    options: {
      continueOnError?: boolean;
      closeStream?: () => void;
      preserveWorktree?: boolean;
    } = {},
  ): Promise<boolean> {
    const cleanupSteps: Array<{ label: string; run: () => Promise<void | boolean>; requiresRuntimeCleanup?: boolean }> = [];
    if (isWorkspaceChat(chat)) {
      cleanupSteps.push({
        label: "managed credentials",
        run: async () => {
          const identity = await managedContextIdentityResolver.forChatCleanup(chat);
          await managedCredentialService.revokeContextIfConfigured(identity);
        },
      });
    }
    if (options.closeStream) {
      cleanupSteps.push({
        label: "active chat stream",
        run: async () => {
          options.closeStream?.();
        },
      });
    }
    cleanupSteps.push(
      {
        label: "chat session",
        run: () => this.session.disconnectChat(chat.config.id),
      },
      ...(!options.preserveWorktree ? this.buildArtifactCleanupSteps(chat) : []),
    );

    return await this.runCleanupSteps(chat.config.id, cleanupSteps, options.continueOnError === true);
  }

  async cleanupTrashResources(
    chat: Chat,
    options: { preserveWorktree?: boolean } = {},
  ): Promise<boolean> {
    await this.cancelSideChatBootstrap(chat.config.id);
    // A failed cancellation must not release the Trash lock while disconnect is still running.
    const [runtime, stop] = await Promise.allSettled([
      this.cleanupChatRuntime(chat, { ...options, continueOnError: true }),
      this.conversation.stopForDeletion(chat.config.id),
    ]);
    await this.worktree.waitForPreparation(chat.config.id);
    if (runtime.status === "rejected") throw runtime.reason;
    if (stop.status === "rejected") throw stop.reason;
    return runtime.value;
  }

  async cleanupTrashArtifacts(chat: Chat): Promise<boolean> {
    return await this.runCleanupSteps(chat.config.id, this.buildArtifactCleanupSteps(chat), true);
  }
}
