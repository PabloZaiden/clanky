/**
 * Multi-turn forked Side chat lifecycle orchestration.
 *
 * Side chats natively fork from a parent chat's active harness session, share the
 * parent's working directory/worktree and normal permissions (never read-only and
 * never creating a second worktree), support single-level nesting only, and can
 * be deleted individually or cascaded when the parent is marked done or trashed.
 */

import type { Chat, ModelConfig, QueuedChatMessage, SideChatAttentionItem } from "@/shared";
import {
  createInitialChatState,
  getCurrentChatDirectory,
  isChatBusyStatus,
  isExecutionHostChat,
} from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
import { retainAcceptedSubmissionIds } from "@/shared/harness-control";
import type { MessageAttachment } from "@/shared/message-attachments";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  captureWorkspaceExecutionContext,
  requireExecutionOwnerUser,
  runWithExecutionOwner,
  runWithWorkspaceExecutionContext,
  type WorkspaceExecutionContext,
} from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { loadChatAgentBundle } from "../persistence/chat-agent-bundles";
import { listAncestorChatIds, listAttentionSideChats, listSideChatsByParent } from "../persistence/chats";
import { withTimeout } from "../utils/async-operation";
import type { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { attachmentUploadService } from "./attachment-upload-service";
import {
  type ChatConversationPort,
  type ChatInteractionPort,
  type ChatLifecyclePort,
  type ChatSessionPort,
  type ChatStatePort,
} from "./chat-service-contracts";

const log = createLogger("core:chat-side-chat");
const SIDE_CHAT_BOOTSTRAP_CANCEL_TIMEOUT_MS = 5_000;

export interface CreateSideChatOptions {
  name?: string;
  model?: ModelConfig;
  message?: string;
  attachments?: MessageAttachment[];
  shareAttachmentsFromChatId?: string;
  clientId?: string;
  submissionId?: string;
}

interface ChatSideChatServiceDeps {
  state: ChatStatePort;
  session: ChatSessionPort;
  lifecycle: ChatLifecyclePort;
  interaction: ChatInteractionPort;
  conversation: ChatConversationPort;
  parentLifecycleOperations: KeyedOperationQueue;
}

interface PendingSideChatBootstrap {
  controller: AbortController;
  promise: Promise<void>;
}

function buildSideChatName(explicitName: string | undefined, message: string | undefined): string {
  const explicit = explicitName?.trim();
  if (explicit) return explicit.slice(0, 100);
  const cleaned = (message ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Side chat";
  if (cleaned.length <= 48) return cleaned;
  return `${cleaned.slice(0, 47).trimEnd()}…`;
}

export class ChatSideChatService {
  private shuttingDown = false;
  private readonly activeBootstraps = new Map<string, PendingSideChatBootstrap>();
  private readonly state: ChatStatePort;
  private readonly session: ChatSessionPort;
  private readonly lifecycle: ChatLifecyclePort;
  private readonly interaction: ChatInteractionPort;
  private readonly conversation: ChatConversationPort;
  private readonly parentLifecycleOperations: KeyedOperationQueue;

  constructor(deps: ChatSideChatServiceDeps) {
    this.state = deps.state;
    this.session = deps.session;
    this.lifecycle = deps.lifecycle;
    this.interaction = deps.interaction;
    this.conversation = deps.conversation;
    this.parentLifecycleOperations = deps.parentLifecycleOperations;
  }

  hasPendingBootstrap(sideChatId: string): boolean {
    return this.activeBootstraps.has(sideChatId);
  }

  async cancelBootstrap(sideChatId: string): Promise<void> {
    const active = this.activeBootstraps.get(sideChatId);
    if (!active) return;
    active.controller.abort();
    await withTimeout(
      active.promise,
      SIDE_CHAT_BOOTSTRAP_CANCEL_TIMEOUT_MS,
      "Side chat bootstrap cancellation timed out",
    ).catch((error) => {
      log.warn("Side chat bootstrap did not settle promptly after cancellation", {
        sideChatId,
        error: String(error),
      });
    });
  }

  beginShutdown(): void {
    this.shuttingDown = true;
    for (const active of this.activeBootstraps.values()) {
      active.controller.abort();
    }
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    if (this.activeBootstraps.size === 0) return;
    await withTimeout(
      Promise.allSettled([...this.activeBootstraps.values()].map((entry) => entry.promise)),
      SIDE_CHAT_BOOTSTRAP_CANCEL_TIMEOUT_MS,
      "Side chat bootstrap shutdown timed out",
    );
  }

  async listSideChats(parentChatId: string): Promise<Chat[]> {
    const parent = await this.state.getChatSummary(parentChatId);
    if (!parent) {
      throw new DomainError("chat_not_found", "Chat not found.");
    }
    const sideChats = await listSideChatsByParent(parentChatId);
    return sideChats.map((chat) => this.conversation.withLiveActivity(chat));
  }

  async listAttentionSideChats(): Promise<SideChatAttentionItem[]> {
    const items = await listAttentionSideChats();
    return items.map((item) => ({
      ...item,
      chat: this.conversation.withLiveActivity(item.chat),
    }));
  }

  async createSideChat(parentChatId: string, options: CreateSideChatOptions): Promise<Chat> {
    if (this.shuttingDown) {
      throw new DomainError("server_shutting_down", "Server is shutting down.");
    }
    const initialParent = await this.state.getChatSummary(parentChatId);
    if (!initialParent) {
      throw new DomainError("chat_not_found", "Chat not found.");
    }
    if (initialParent.config.scope === "side_chat") {
      throw new DomainError("side_chat_nesting_not_allowed", "Side chats cannot spawn nested Side chats.");
    }

    const ancestors = await listAncestorChatIds(parentChatId);
    const rootLockId = ancestors.at(-1) ?? parentChatId;

    const prepared = await this.parentLifecycleOperations.run(rootLockId, async () => {
      const parent = await this.state.getChatSummary(parentChatId);
      if (!parent) {
        throw new DomainError("chat_not_found", "Chat not found.");
      }
      if (parent.config.scope === "side_chat") {
        throw new DomainError("side_chat_nesting_not_allowed", "Side chats cannot spawn nested Side chats.");
      }
      if (options.submissionId) {
        const existing = (await listSideChatsByParent(parent.config.id)).find(
          (entry) => entry.state.harness?.acceptedSubmissionIds?.includes(options.submissionId!),
        );
        if (existing) {
          return {
            sideChat: existing,
            startBootstrap: () => {},
          };
        }
      }
      const sourceSessionId = parent.state.session?.id;
      if (!sourceSessionId) {
        throw new DomainError(
          "side_chat_parent_uninitialized",
          "Send a message in the parent chat before starting a Side chat.",
        );
      }

      const directory = isExecutionHostChat(parent)
        ? (parent.config.source?.kind === "execution_host" ? parent.config.source.directory : parent.config.directory)
        : (getCurrentChatDirectory(parent) ?? parent.config.directory);
      if (!directory) {
        throw new DomainError("chat_context_unavailable", "The parent chat's working directory is unavailable.");
      }

      const executionContext: WorkspaceExecutionContext | null = parent.config.workspaceId
        ? captureWorkspaceExecutionContext(parent.config.workspaceId)
        : null;
      const executionOwner = executionContext ? null : requireExecutionOwnerUser();

      const id = crypto.randomUUID();
      const now = createTimestamp();
      const model: ModelConfig = options.model ?? { ...parent.config.model };
      const name = buildSideChatName(options.name, options.message);
      const parentBundle = parent.config.agentProfile
        ? await loadChatAgentBundle(parent.config.id)
        : null;

      const sideChat: Chat = {
        config: {
          id,
          name,
          ...(parent.config.workspaceId ? { workspaceId: parent.config.workspaceId } : {}),
          ...(parent.config.source ? { source: parent.config.source } : {}),
          ...(parent.config.executionHostBinding ? { executionHostBinding: parent.config.executionHostBinding } : {}),
          scope: "side_chat",
          parentChatId: parent.config.id,
          ...(parent.config.agentProfile ? { agentProfile: parent.config.agentProfile } : {}),
          directory,
          model,
          useWorktree: false,
          autoApprovePermissions: parent.config.autoApprovePermissions,
          isPrivate: parent.config.isPrivate,
          createdAt: now,
          updatedAt: now,
          mode: "chat",
        },
        state: {
          ...createInitialChatState(id),
          status: "starting",
          startupStage: "creating_session",
          lastActivityAt: now,
          connectionStatus: isExecutionHostChat(parent) ? "disconnected" : undefined,
        },
      };

      await this.state.saveNewChat(sideChat, parentBundle ?? undefined);

      const trimmedMessage = options.message?.trim() ?? "";
      const hasInitialInput = trimmedMessage.length > 0 || (options.attachments?.length ?? 0) > 0;
      let persistedSideChat = sideChat;
      try {
        let claimedAttachments: MessageAttachment[] | undefined = options.attachments;
        if (options.attachments?.length) {
          if (options.shareAttachmentsFromChatId) {
            await attachmentUploadService.shareAttachments({
              fromOwnerKind: "chat",
              fromOwnerId: options.shareAttachmentsFromChatId,
              toOwnerKind: "chat",
              toOwnerId: id,
              attachments: options.attachments,
            });
          } else {
            const claimResult = await attachmentUploadService.claimMessageAttachmentsWithOutcome({
              scopeKind: "chat",
              scopeId: parentChatId,
              ownerKind: "chat",
              ownerId: id,
              attachments: options.attachments,
            });
            claimedAttachments = claimResult.attachments;
          }
        }

        if (hasInitialInput) {
          const initialQueuedMessage: QueuedChatMessage = {
            id: `chat-queued-${crypto.randomUUID()}`,
            content: trimmedMessage,
            attachments: claimedAttachments && claimedAttachments.length > 0 ? claimedAttachments : undefined,
            createdAt: now,
            clientId: options.clientId,
            ...(options.submissionId ? { submissionId: options.submissionId } : {}),
          };
          const acceptedSubmissionIds = options.submissionId
            ? retainAcceptedSubmissionIds(sideChat.state.harness?.acceptedSubmissionIds, [options.submissionId])
            : undefined;
          persistedSideChat = await this.state.updateState(sideChat, {
            ...sideChat.state,
            queuedMessages: [initialQueuedMessage],
            ...(acceptedSubmissionIds ? {
              harness: {
                ...sideChat.state.harness,
                acceptedSubmissionIds,
              },
            } : {}),
            lastActivityAt: now,
          });
        }
      } catch (error) {
        log.warn("Failed to persist initial request or attachments for Side chat; rolling back", {
          parentChatId,
          sideChatId: id,
          error: String(error),
        });
        try {
          await this.lifecycle.deleteChatWithParentLifecycleLockHeld(id, { emitDeleted: false });
        } catch (cleanupError) {
          log.warn("Failed to clean up rolled-back Side chat", {
            sideChatId: id,
            error: String(cleanupError),
          });
        }
        throw error;
      }

      const startBootstrap = this.registerBootstrap({
        parentChatId,
        sideChat: persistedSideChat,
        sourceSessionId,
        directory,
        executionContext,
        executionOwner,
      });

      this.state.emitChatCreated(persistedSideChat, now);
      return { sideChat: persistedSideChat, startBootstrap };
    });

    prepared.startBootstrap();
    return prepared.sideChat;
  }

  private registerBootstrap(input: {
    parentChatId: string;
    sideChat: Chat;
    sourceSessionId: string;
    directory: string;
    executionContext: WorkspaceExecutionContext | null;
    executionOwner: ReturnType<typeof requireExecutionOwnerUser> | null;
  }): () => void {
    const id = input.sideChat.config.id;
    const controller = new AbortController();
    let resolveRegistered!: () => void;
    const registered = new Promise<void>((resolve) => {
      resolveRegistered = resolve;
    });
    const runWithContext = <T>(fn: () => Promise<T>): Promise<T> => (
      input.executionContext
        ? runWithWorkspaceExecutionContext(input.executionContext, fn)
        : runWithExecutionOwner(input.executionOwner!, fn)
    );
    const bootstrapPromise = registered.then(() => runWithContext(() => this.bootstrapSideChatInBackground({
      parentChatId: input.parentChatId,
      sideChat: input.sideChat,
      sourceSessionId: input.sourceSessionId,
      directory: input.directory,
      signal: controller.signal,
    })));

    const entry: PendingSideChatBootstrap = {
      controller,
      promise: bootstrapPromise,
    };
    this.activeBootstraps.set(id, entry);
    void bootstrapPromise.finally(() => {
      if (this.activeBootstraps.get(id) === entry) {
        this.activeBootstraps.delete(id);
      }
    });
    return resolveRegistered;
  }

  async assertCanRetryBootstrap(sideChatId: string): Promise<void> {
    if (this.shuttingDown) {
      throw new DomainError("server_shutting_down", "Server is shutting down.");
    }
    const sideChat = await this.state.getChatSummary(sideChatId);
    if (!sideChat || sideChat.config.deletedAt || sideChat.config.scope !== "side_chat" || !sideChat.config.parentChatId) {
      throw new DomainError("chat_not_found", "Side chat not found.");
    }
    if (sideChat.state.session?.id) {
      return;
    }
    const parent = await this.state.getChatSummary(sideChat.config.parentChatId);
    if (!parent || parent.config.deletedAt) {
      throw new DomainError(
        "side_chat_session_unavailable",
        "The parent chat is no longer available to initialize this Side chat.",
      );
    }
    if (!parent.state.session?.id) {
      throw new DomainError(
        "side_chat_parent_uninitialized",
        "Send a message in the parent chat before starting a Side chat.",
      );
    }
  }

  async retrySideChatBootstrap(sideChatId: string, expectedParentChatId?: string): Promise<Chat> {
    if (this.shuttingDown) {
      throw new DomainError("server_shutting_down", "Server is shutting down.");
    }
    const initial = await this.state.getChat(sideChatId);
    if (
      !initial
      || initial.config.deletedAt
      || initial.config.scope !== "side_chat"
      || !initial.config.parentChatId
      || (expectedParentChatId && initial.config.parentChatId !== expectedParentChatId)
    ) {
      throw new DomainError("chat_not_found", "Side chat not found.");
    }

    if (initial.state.session?.id) {
      if (isChatBusyStatus(initial.state.status) || initial.state.status === "reconnecting") {
        return initial;
      }
      const ready = await this.state.mutateState(sideChatId, (current) => {
        if (isChatBusyStatus(current.state.status) || current.state.status === "reconnecting") {
          return undefined;
        }
        return {
          ...current.state,
          status: "idle",
          startupStage: undefined,
          error: undefined,
          interruptRequested: false,
          completedAt: undefined,
          lastActivityAt: createTimestamp(),
        };
      });
      this.state.emitChatUpdated(ready);
      if ((ready.state.queuedMessages?.length ?? 0) > 0) {
        this.interaction.scheduleQueuedMessageDrain(sideChatId);
      }
      return ready;
    }

    const parentChatId = initial.config.parentChatId;
    const ancestors = await listAncestorChatIds(parentChatId);
    const rootLockId = ancestors.at(-1) ?? parentChatId;

    const prepared = await this.parentLifecycleOperations.run(rootLockId, async () => {
      const currentSideChat = await this.state.getChat(sideChatId);
      if (!currentSideChat || currentSideChat.config.deletedAt || currentSideChat.config.scope !== "side_chat") {
        throw new DomainError("chat_not_found", "Side chat not found.");
      }
      if (currentSideChat.state.session?.id) {
        return { sideChat: currentSideChat, startBootstrap: null as (() => void) | null };
      }
      if (this.activeBootstraps.has(sideChatId) || currentSideChat.state.status === "starting") {
        return { sideChat: currentSideChat, startBootstrap: null as (() => void) | null };
      }

      const parent = await this.state.getChatSummary(parentChatId);
      if (!parent || parent.config.deletedAt) {
        throw new DomainError(
          "side_chat_session_unavailable",
          "The parent chat is no longer available to initialize this Side chat.",
        );
      }
      const sourceSessionId = parent.state.session?.id;
      if (!sourceSessionId) {
        throw new DomainError(
          "side_chat_parent_uninitialized",
          "Send a message in the parent chat before starting a Side chat.",
        );
      }

      const directory = isExecutionHostChat(currentSideChat)
        ? (currentSideChat.config.source?.kind === "execution_host"
            ? currentSideChat.config.source.directory
            : currentSideChat.config.directory)
        : (getCurrentChatDirectory(currentSideChat) ?? currentSideChat.config.directory);
      if (!directory) {
        throw new DomainError("chat_context_unavailable", "The Side chat's working directory is unavailable.");
      }

      const executionContext: WorkspaceExecutionContext | null = currentSideChat.config.workspaceId
        ? captureWorkspaceExecutionContext(currentSideChat.config.workspaceId)
        : null;
      const executionOwner = executionContext ? null : requireExecutionOwnerUser();

      const restarting = await this.state.mutateState(sideChatId, (current) => ({
        ...current.state,
        status: "starting",
        startupStage: "creating_session",
        error: undefined,
        interruptRequested: false,
        completedAt: undefined,
        lastActivityAt: createTimestamp(),
      }));
      const startBootstrap = this.registerBootstrap({
        parentChatId,
        sideChat: restarting,
        sourceSessionId,
        directory,
        executionContext,
        executionOwner,
      });
      this.state.emitChatUpdated(restarting);
      return { sideChat: restarting, startBootstrap };
    });

    prepared.startBootstrap?.();
    return prepared.sideChat;
  }

  private async isSideChatActive(sideChatId: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.shuttingDown) return false;
    const summary = await this.state.getChatSummary(sideChatId);
    return Boolean(summary && !summary.config.deletedAt);
  }

  private async bootstrapSideChatInBackground(input: {
    parentChatId: string;
    sideChat: Chat;
    sourceSessionId: string;
    directory: string;
    signal: AbortSignal;
  }): Promise<void> {
    const { sideChat, sourceSessionId, directory, signal } = input;
    const sideChatId = sideChat.config.id;
    try {
      if (!(await this.isSideChatActive(sideChatId, signal))) {
        return;
      }

      const backend = await this.session.ensureBackendConnected(
        sideChat,
        { signal },
        { chat: sideChat, directory },
      );
      if (!(await this.isSideChatActive(sideChatId, signal))) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }

      let forked = await this.session.forkSession(sideChat, sourceSessionId, backend, {
        directory,
        signal,
      });
      if (!(await this.isSideChatActive(sideChatId, signal))) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }

      let transitioned = false;
      forked = await this.state.mutateState(sideChatId, (current) => {
        if (current.state.status !== "starting") {
          return undefined;
        }
        transitioned = true;
        return {
          ...current.state,
          status: "idle",
          startupStage: undefined,
          lastActivityAt: createTimestamp(),
        };
      });
      if (!transitioned || signal.aborted || this.shuttingDown) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }
      this.state.emitChatUpdated(forked);

      if ((forked.state.queuedMessages?.length ?? 0) === 0) {
        return;
      }
      if (!(await this.isSideChatActive(sideChatId, signal))) {
        return;
      }

      await this.interaction.drainQueuedMessages(sideChatId);
    } catch (error) {
      if (signal.aborted || this.shuttingDown) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }
      const latest = await this.state.getChat(sideChatId);
      if (!latest || latest.config.deletedAt) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }

      const hasUnresolvedOrAdmittedTurn = Boolean(
        this.conversation.hasActiveStream(sideChatId)
        || (latest.state.harness?.inputs?.some((receipt) => receipt.admission.status !== "rejected") ?? false)
        || latest.state.harness?.deferredTurn !== undefined
        || (isChatBusyStatus(latest.state.status) && latest.state.status !== "starting")
        || latest.state.status === "reconnecting",
      );
      if (hasUnresolvedOrAdmittedTurn) {
        log.warn("Side chat background bootstrap ended after native admission; leaving Side chat active", {
          parentChatId: input.parentChatId,
          sideChatId,
          error: String(error),
        });
        return;
      }

      const errorMessage = error instanceof Error ? error.message : String(error);
      log.warn("Side chat background bootstrap failed", {
        parentChatId: input.parentChatId,
        sideChatId,
        error: errorMessage,
      });
      try {
        await this.state.markChatError(
          latest,
          errorMessage,
          isDomainError(error) ? error.code : undefined,
        );
      } catch (updateError) {
        log.warn("Failed to mark Side chat as failed after background bootstrap error", {
          sideChatId,
          error: String(updateError),
        });
      }
    }
  }

  async moveQueuedMessageToSideChat(
    parentChatId: string,
    queuedMessageId: string,
  ): Promise<{ parentChat: Chat; sideChat: Chat }> {
    const { parentChat, result } = await this.interaction.moveQueuedMessageToSideChat(
      parentChatId,
      queuedMessageId,
      (queuedMessage) => this.createSideChat(parentChatId, {
        message: queuedMessage.content,
        attachments: queuedMessage.attachments,
        shareAttachmentsFromChatId: parentChatId,
        clientId: queuedMessage.clientId,
        submissionId: queuedMessage.submissionId,
      }),
    );
    return { parentChat, sideChat: result };
  }

  async deleteSideChat(parentChatId: string, sideChatId: string): Promise<boolean> {
    const sideChat = await this.state.getChatSummary(sideChatId);
    if (!sideChat || sideChat.config.scope !== "side_chat" || sideChat.config.parentChatId !== parentChatId) {
      return false;
    }
    await this.cancelBootstrap(sideChatId);
    return await this.lifecycle.deleteChat(sideChatId);
  }
}
