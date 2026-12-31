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
  isExecutionHostChat,
} from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
import type { MessageAttachment } from "@/shared/message-attachments";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import { loadChatAgentBundle } from "../persistence/chat-agent-bundles";
import { listAttentionSideChats, listSideChatsByParent } from "../persistence/chats";
import type { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import type {
  ChatConversationPort,
  ChatInteractionPort,
  ChatLifecyclePort,
  ChatSessionPort,
  ChatStatePort,
} from "./chat-service-contracts";

const log = createLogger("core:chat-side-chat");

export interface CreateSideChatOptions {
  name?: string;
  model?: ModelConfig;
  message?: string;
  attachments?: MessageAttachment[];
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

function buildSideChatName(explicitName: string | undefined, message: string | undefined): string {
  const explicit = explicitName?.trim();
  if (explicit) return explicit.slice(0, 100);
  const cleaned = (message ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Side chat";
  if (cleaned.length <= 48) return cleaned;
  return `${cleaned.slice(0, 47).trimEnd()}…`;
}

export class ChatSideChatService {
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
        lastActivityAt: now,
        connectionStatus: isExecutionHostChat(parent) ? "disconnected" : undefined,
      },
    };

    await this.parentLifecycleOperations.run(parent.config.id, async () => {
      const latestParent = await this.state.getChatSummary(parent.config.id);
      if (!latestParent) {
        throw new DomainError("chat_not_found", "Chat not found.");
      }
      await this.state.saveNewChat(sideChat, parentBundle ?? undefined);
      this.state.emitChatCreated(sideChat, now);
    });

    let forkedChat: Chat;
    try {
      const backend = await this.session.ensureBackendConnected(sideChat, {}, { chat: sideChat, directory });
      forkedChat = await this.session.forkSession(sideChat, sourceSessionId, backend, { directory });
    } catch (error) {
      log.warn("Failed to fork native session for Side chat; rolling back", {
        parentChatId,
        sideChatId: id,
        error: String(error),
      });
      try {
        await this.lifecycle.deleteChat(id);
      } catch (cleanupError) {
        log.warn("Failed to clean up rolled-back Side chat", {
          sideChatId: id,
          error: String(cleanupError),
        });
      }
      throw error;
    }

    const hasMessage = typeof options.message === "string" && options.message.trim().length > 0;
    const hasAttachments = (options.attachments?.length ?? 0) > 0;
    if (hasMessage || hasAttachments) {
      return await this.interaction.sendMessage(forkedChat.config.id, {
        message: options.message,
        attachments: options.attachments,
        attachmentScopeId: parent.config.id,
        clientId: options.clientId,
        submissionId: options.submissionId,
      });
    }

    return forkedChat;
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
    return await this.lifecycle.deleteChat(sideChatId);
  }
}
