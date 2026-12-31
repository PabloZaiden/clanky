/**
 * Multi-turn forked Side chat lifecycle orchestration.
 *
 * Side chats natively fork from a parent chat's active harness session, share the
 * parent's working directory/worktree and normal permissions (never read-only and
 * never creating a second worktree), support single-level nesting only, and can
 * be deleted individually or cascaded when the parent is marked done or trashed.
 */

import type { Chat, ModelConfig, SideChatAttentionItem } from "@/shared";
import {
  createInitialChatState,
  getCurrentChatDirectory,
  isChatBusyStatus,
  isExecutionHostChat,
} from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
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

      let claimedAttachments: MessageAttachment[] | undefined = options.attachments;
      try {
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
      } catch (error) {
        log.warn("Failed to claim or share attachments for Side chat; rolling back", {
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

      const controller = new AbortController();
      let resolveRegistered!: () => void;
      const registered = new Promise<void>((resolve) => {
        resolveRegistered = resolve;
      });
      const runWithContext = <T>(fn: () => Promise<T>): Promise<T> => (
        executionContext
          ? runWithWorkspaceExecutionContext(executionContext, fn)
          : runWithExecutionOwner(executionOwner!, fn)
      );
      const bootstrapPromise = registered.then(() => runWithContext(() => this.bootstrapSideChatInBackground({
        parentChatId,
        sideChat,
        sourceSessionId,
        directory,
        message: options.message,
        attachments: claimedAttachments,
        clientId: options.clientId,
        submissionId: options.submissionId,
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

      this.state.emitChatCreated(sideChat, now);
      return { sideChat, startBootstrap: resolveRegistered };
    });

    prepared.startBootstrap();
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
    message?: string;
    attachments?: MessageAttachment[];
    clientId?: string;
    submissionId?: string;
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

      const hasMessage = typeof input.message === "string" && input.message.trim().length > 0;
      const hasAttachments = (input.attachments?.length ?? 0) > 0;
      forked = await this.state.updateState(forked, {
        ...forked.state,
        status: "idle",
        startupStage: undefined,
        lastActivityAt: createTimestamp(),
      }, { expectedStatus: "starting" });
      if (signal.aborted || this.shuttingDown) {
        await this.session.disconnectChat(sideChatId).catch(() => undefined);
        return;
      }
      this.state.emitChatUpdated(forked);

      if (!hasMessage && !hasAttachments) {
        return;
      }
      if (!(await this.isSideChatActive(sideChatId, signal))) {
        return;
      }

      await this.interaction.sendMessage(sideChatId, {
        message: input.message,
        attachments: input.attachments,
        attachmentScopeId: sideChatId,
        clientId: input.clientId,
        submissionId: input.submissionId,
      });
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
        || (latest.state.queuedMessages?.length ?? 0) > 0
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
