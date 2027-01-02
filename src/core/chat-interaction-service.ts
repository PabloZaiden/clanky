/**
 * Queued-message and permission-request workflows for chats.
 */

import type { Backend } from "../backends/types";
import type {
  Chat,
  ChatPermissionDecision,
  ChatPermissionRequest,
  QueuedChatMessage,
} from "@/shared";
import {
  ChatBusyError,
  ChatPermissionReplyError,
  ChatPermissionRequestNotFoundError,
  hasAcceptedChatSubmission,
  isChatBusyStatus,
  isDraftQueuedMessage,
  isStandaloneChat,
} from "@/shared/chat";
import { isBlobMessageAttachment, type BlobMessageAttachment } from "@/shared/message-attachments";
import { createTimestamp } from "@/shared/events";
import { createLogger } from "@pablozaiden/webapp/server";
import { HarnessError } from "../backends/harness-errors";
import { retainAcceptedSubmissionIds, type HarnessInputAdmission } from "@/shared/harness-control";
import { isHarnessInputValidationError, retainHarnessInputReceipt } from "./harness-input-ledger";
import { DomainError, isDomainError } from "../domain/domain-error";
import type { ChatQuestionService } from "./chat-question-service";
import { buildPromptParts } from "../backends/prompt-parts";
import type { ChatAttachmentService } from "./chat-attachment-service";
import {
  attachmentUploadService,
  STAGED_ATTACHMENT_BLOB_TTL_MS,
} from "./attachment-upload-service";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { withTimeout } from "../utils/async-operation";
import { requireMatchingHarnessBinding } from "../backends/harness-binding";
import { updateQuestionAnswerStatus } from "@/shared/harness-questions";
import { isChatProviderLimitBlocked, readProviderLimit } from "@/shared/provider-limit";
import {
  SideChatUncertainAdmissionError,
  type ChatConversationPort,
  type ChatInteractionPort,
  type ChatMessageOptions,
  type ChatSessionPort,
  type ChatStatePort,
  type ChatWorktreePort,
  type NormalizedChatMessageInput,
} from "./chat-service-contracts";
import type { ReplyToChatQuestionRequest } from "@/contracts/api";
import { ChatProviderLimitService } from "./chat-provider-limit-service";
import { selectQueuedMessageBatch } from "./chat-queued-messages";

const log = createLogger("chat-interaction-service");

export class ChatInteractionService implements ChatInteractionPort {
  private shuttingDown = false;

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    await withTimeout(Promise.all([
      this.inputOperations.drain(),
      this.startupOperations.drain(),
      Promise.allSettled([...this.pendingReplies]),
    ]), 5_000, "Chat input shutdown timed out");
  }
  private readonly queuedMessageDrains = new Set<string>();
  private readonly inputOperations = new KeyedOperationQueue();
  private readonly startupOperations = new KeyedOperationQueue();
  private readonly inFlightQueuedMessageIds = new Map<string, Set<string>>();
  private readonly pendingReplies = new Set<Promise<unknown>>();
  private readonly state: ChatStatePort;
  private readonly conversation: ChatConversationPort;
  private readonly session: ChatSessionPort;
  private readonly worktree: ChatWorktreePort;
  private readonly questions: Pick<ChatQuestionService, "reply" | "replySecret">;
  private readonly attachments: ChatAttachmentService;
  private readonly providerLimits: ChatProviderLimitService;
  private readonly assertSideChatRetryable?: (sideChatId: string) => Promise<void>;
  private readonly retrySideChatBootstrap?: (sideChatId: string) => Promise<Chat>;

  constructor(dependencies: {
    state: ChatStatePort;
    conversation: ChatConversationPort;
    session: ChatSessionPort;
    worktree: ChatWorktreePort;
    questions: Pick<ChatQuestionService, "reply" | "replySecret">;
    attachments: ChatAttachmentService;
    assertSideChatRetryable?: (sideChatId: string) => Promise<void>;
    retrySideChatBootstrap?: (sideChatId: string) => Promise<Chat>;
  }) {
    this.state = dependencies.state;
    this.conversation = dependencies.conversation;
    this.session = dependencies.session;
    this.worktree = dependencies.worktree;
    this.questions = dependencies.questions;
    this.attachments = dependencies.attachments;
    this.providerLimits = new ChatProviderLimitService({
      state: dependencies.state,
      session: dependencies.session,
      conversation: {
        dispatchMessage: (chat, input, options) =>
          this.serializeStartup(chat.config.id, () => dependencies.conversation.dispatchMessage(chat, input, options)),
      },
    });
    this.assertSideChatRetryable = dependencies.assertSideChatRetryable;
    this.retrySideChatBootstrap = dependencies.retrySideChatBootstrap;
  }

  replyToSecret(chatId: string, requestId: string, value: string | null): Promise<Chat> {
    return this.trackReply(() => this.questions.replySecret(chatId, requestId, value));
  }

  replyToQuestion(chatId: string, requestId: string, reply: ReplyToChatQuestionRequest): Promise<Chat> {
    return this.trackReply(() => this.questions.reply(chatId, requestId, reply));
  }

  async sendMessage(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    const admitted = await this.admitMessage(chatId, options);
    return admitted.startup ? await admitted.startup : admitted.chat;
  }

  async startMessage(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    const admitted = await this.admitMessage(chatId, options);
    if (admitted.startup) {
      void admitted.startup.catch((error) => {
        log.warn("Background chat message startup failed", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return admitted.chat;
  }

  recoverProviderLimit(chatId: string, action: "continue" | "schedule" | "cancel"): Promise<Chat> {
    return this.serializeInput(chatId, () => this.providerLimits.recover(chatId, action));
  }

  attemptProviderContinuation(chatId: string, interruptionId: string, recovering = false): Promise<Chat | null> {
    return this.serializeInput(chatId, () => this.providerLimits.attempt(chatId, interruptionId, recovering));
  }

  updateAutoContinuePreference(
    chatId: string,
    persistConfig: () => Promise<Chat | null>,
  ): Promise<Chat | null> {
    return this.serializeInput(chatId, async () => {
      const updated = await persistConfig();
      if (!updated || !isStandaloneChat(updated)) return updated;
      return (await this.providerLimits.syncForPreference(
        chatId,
        updated.config.autoContinueOnProviderLimit === true,
      )) ?? updated;
    });
  }

  private collectRetainedChatBlobIds(chat: Chat): Set<string> {
    const retained = new Set<string>();
    const collect = (attachments?: readonly NormalizedChatMessageInput["attachments"][number][]) => {
      if (!attachments) return;
      for (const attachment of attachments) {
        if (isBlobMessageAttachment(attachment)) {
          retained.add(attachment.blobId);
        }
      }
    };
    for (const message of chat.state.messages) {
      collect(message.attachments);
    }
    for (const queued of chat.state.queuedMessages ?? []) {
      collect(queued.attachments);
      collect(queued.transcriptMessage?.attachments);
    }
    return retained;
  }

  private async revertUnretainedNewlyClaimedBlobs(
    chatId: string,
    newlyClaimedBlobIds: readonly string[],
  ): Promise<void> {
    if (newlyClaimedBlobIds.length === 0) return;
    try {
      const latest = await this.state.getChat(chatId);
      const retained = latest ? this.collectRetainedChatBlobIds(latest) : new Set<string>();
      const unretained = newlyClaimedBlobIds.filter((blobId) => !retained.has(blobId));
      if (unretained.length > 0) {
        await attachmentUploadService.revertClaimedAttachments("chat", chatId, unretained);
      }
    } catch (revertError) {
      log.warn("Failed to revert unretained attachment claims after send failure", {
        chatId,
        error: String(revertError),
      });
    }
  }

  private assertSideChatSessionReady(chat: Chat): void {
    if (chat.config.scope === "side_chat" && !chat.state.session?.id) {
      const initializing = chat.state.status === "starting";
      throw new DomainError(
        initializing ? "side_chat_initializing" : "side_chat_session_unavailable",
        initializing
          ? "This Side chat is still initializing its forked session."
          : "This Side chat does not have a forked session. Delete it and start a new Side chat.",
      );
    }
  }

  enqueueMessageOnly(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    return this.serializeInput(chatId, () => this.enqueueMessageOnlyUnlocked(chatId, options));
  }

  private async enqueueMessageOnlyUnlocked(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      throw new DomainError("chat_not_found", `Chat not found: ${chatId}`);
    }
    if (chat.state.harness?.integrity === "invalid") {
      throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    }
    this.assertSideChatSessionReady(chat);

    const rawInput = this.normalizeMessageInput(options);
    if (rawInput.submissionId && hasAcceptedChatSubmission(chat, rawInput.submissionId)) {
      return chat;
    }
    const claimResult = rawInput.attachments.length > 0
      ? await attachmentUploadService.claimMessageAttachmentsWithOutcome({
          scopeKind: "chat",
          scopeId: options.attachmentScopeId ?? chatId,
          ownerKind: "chat",
          ownerId: chatId,
          attachments: rawInput.attachments,
        })
      : { attachments: [], newlyClaimedBlobIds: [] };
    const input: NormalizedChatMessageInput = {
      ...rawInput,
      attachments: claimResult.attachments,
    };
    try {
      const updated = await this.enqueueMessage(chat, input, { draft: options.draft });
      if (options.draft && input.message) {
        this.conversation.scheduleAutogeneratedChatNameForDraft(updated, input.message);
      }
      return updated;
    } catch (error) {
      await this.revertUnretainedNewlyClaimedBlobs(chatId, claimResult.newlyClaimedBlobIds);
      throw error;
    }
  }

  private admitMessage(
    chatId: string,
    options: ChatMessageOptions,
  ): Promise<{ chat: Chat; startup?: Promise<Chat> }> {
    return this.serializeInput(chatId, () => this.admitMessageUnlocked(chatId, options));
  }

  private async admitMessageUnlocked(
    chatId: string,
    options: ChatMessageOptions,
  ): Promise<{ chat: Chat; startup?: Promise<Chat> }> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      throw new Error(`Chat not found: ${chatId}`);
    }
    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    const isDraft = options.draft === true;
    const needsSideChatBootstrap = !isDraft && chat.config.scope === "side_chat" && !chat.state.session?.id;
    const shouldRetrySideChatBootstrap = needsSideChatBootstrap && chat.state.status !== "starting";
    if (shouldRetrySideChatBootstrap) {
      if (!this.assertSideChatRetryable || !this.retrySideChatBootstrap) {
        this.assertSideChatSessionReady(chat);
      } else {
        await this.assertSideChatRetryable(chatId);
      }
    }

    const rawInput = this.normalizeMessageInput(options);
    if (rawInput.submissionId && hasAcceptedChatSubmission(chat, rawInput.submissionId)) {
      return { chat };
    }
    const claimResult = rawInput.attachments.length > 0
      ? await attachmentUploadService.claimMessageAttachmentsWithOutcome({
          scopeKind: "chat",
          scopeId: options.attachmentScopeId ?? chatId,
          ownerKind: "chat",
          ownerId: chatId,
          attachments: rawInput.attachments,
        })
      : { attachments: [], newlyClaimedBlobIds: [] };
    const input: NormalizedChatMessageInput = {
      ...rawInput,
      attachments: claimResult.attachments,
    };
    let startupDelegated = false;
    try {
      if (isDraft) {
        const queued = await this.enqueueMessage(chat, input, { draft: true });
        if (input.message) {
          this.conversation.scheduleAutogeneratedChatNameForDraft(queued, input.message);
        }
        return { chat: queued };
      }
      if (needsSideChatBootstrap) {
        const queued = await this.enqueueMessage(chat, input);
        if (shouldRetrySideChatBootstrap && this.retrySideChatBootstrap) {
          return { chat: await this.retrySideChatBootstrap(chatId) };
        }
        return { chat: queued };
      }
      const previousLimit = chat.state.harness?.providerLimit;
      if (isChatProviderLimitBlocked(chat.state)) {
        return { chat: await this.enqueueMessage(chat, input) };
      }
      const cancelled = previousLimit
        ? await this.state.mutateState(chatId, (current) => ({
            ...current.state, harness: { ...current.state.harness, providerLimit: undefined },
          }))
        : chat;
      const activeChat = await this.reactivateDoneChat(cancelled);
      if (this.shouldQueueMessage(activeChat)) {
        return { chat: await this.enqueueMessage(activeChat, input) };
      }

      startupDelegated = true;
      const { persisted, completion } = this.startSerializedStartup(chatId, async (onStartupPersisted) => {
        try {
          try {
            return await this.conversation.dispatchMessage(activeChat, input, { onStartupPersisted });
          } catch (error) {
            if (isDomainError(error) && readProviderLimit(error.code, error.details)) {
              const latest = await this.state.getChat(chatId);
              if (latest && isChatProviderLimitBlocked(latest.state)) {
                return latest;
              }
              throw error;
            }
            if (!(error instanceof ChatBusyError)) {
              throw error;
            }

            const latest = await this.state.getChat(chatId);
            if (latest && this.shouldQueueMessage(latest)) {
              return await this.enqueueMessage(latest, input);
            }
            throw error;
          }
        } catch (error) {
          await this.revertUnretainedNewlyClaimedBlobs(chatId, claimResult.newlyClaimedBlobIds);
          throw error;
        }
      });

      const persistedChat = await persisted;
      return { chat: persistedChat, startup: completion };
    } catch (error) {
      if (!startupDelegated) {
        await this.revertUnretainedNewlyClaimedBlobs(chatId, claimResult.newlyClaimedBlobIds);
      }
      throw error;
    }
  }

  editQueuedMessage(
    chatId: string,
    queuedMessageId: string,
  ): Promise<{ chat: Chat; queuedMessage: QueuedChatMessage } | null> {
    return this.serializeInput(chatId, () => this.editQueuedMessageUnlocked(chatId, queuedMessageId));
  }

  private async editQueuedMessageUnlocked(
    chatId: string,
    queuedMessageId: string,
  ): Promise<{ chat: Chat; queuedMessage: QueuedChatMessage } | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }

    let removedMessage: QueuedChatMessage | null = null;
    const updated = await this.state.mutateState(chatId, (current) => {
      const queuedMessages = current.state.queuedMessages ?? [];
      if (current.state.harness?.integrity === "invalid") {
        throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
      }
      if (this.isQueuedMessageInFlight(chatId, queuedMessageId)) {
        throw new HarnessError("harness_input_unresolved", "This input is currently being sent and cannot be edited as an unsent message.");
      }
      if (current.state.harness?.inputs?.some((receipt) => receipt.admission.inputId === queuedMessageId && receipt.admission.status !== "rejected")) {
        throw new HarnessError("harness_input_unresolved", "This input has unknown native admission and cannot be edited as an unsent message.");
      }
      const target = queuedMessages.find((queuedMessage) => queuedMessage.id === queuedMessageId);
      if (!target) {
        return undefined;
      }
      if (target.transcriptMessage?.question) {
        throw new HarnessError("harness_question_invalid", "Queued question answers must be removed rather than edited in the composer.");
      }
      if (
        target.transcriptMessage
        && current.state.messages.some((message) => message.id === target.transcriptMessage!.id)
      ) {
        throw new HarnessError(
          "harness_request_failed",
          "Queued messages already written to the transcript cannot be edited in the composer.",
        );
      }
      if (
        current.config.planningKickoffMessageId
        && (
          current.config.planningKickoffMessageId === target.id
          || current.config.planningKickoffMessageId === target.transcriptMessage?.id
        )
      ) {
        throw new HarnessError(
          "harness_request_failed",
          "Queued planning kickoff messages cannot be edited in the composer.",
        );
      }
      removedMessage = target;
      return {
        ...current.state,
        queuedMessages: queuedMessages.filter((queuedMessage) => queuedMessage.id !== queuedMessageId),
        lastActivityAt: createTimestamp(),
      };
    }, {
      revertAttachmentBlobs: (nextState, current) => {
        if (!removedMessage) {
          return undefined;
        }
        const candidateAttachments = [
          ...(removedMessage.attachments ?? []),
          ...(removedMessage.transcriptMessage?.attachments ?? []),
        ];
        if (candidateAttachments.length === 0) {
          return undefined;
        }
        const retainedBlobIds = this.collectRetainedChatBlobIds({ ...current, state: nextState });
        const revertibleBlobIds = [
          ...new Set(
            candidateAttachments
              .filter((attachment): attachment is BlobMessageAttachment => (
                isBlobMessageAttachment(attachment) && !retainedBlobIds.has(attachment.blobId)
              ))
              .map((attachment) => attachment.blobId),
          ),
        ];
        if (revertibleBlobIds.length === 0) {
          return undefined;
        }
        return {
          blobIds: revertibleBlobIds,
          expiresAt: new Date(Date.now() + STAGED_ATTACHMENT_BLOB_TTL_MS).toISOString(),
        };
      },
    });
    if (!removedMessage) {
      return null;
    }
    const target: QueuedChatMessage = removedMessage;
    this.state.emitChatUpdated(updated);
    return { chat: updated, queuedMessage: target };
  }

  removeQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat | null> {
    return this.serializeInput(chatId, () => this.removeQueuedMessageUnlocked(chatId, queuedMessageId));
  }

  private async removeQueuedMessageUnlocked(chatId: string, queuedMessageId: string): Promise<Chat | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }

    const removal: {
      removed: boolean;
      attachments?: NormalizedChatMessageInput["attachments"];
      hasTranscriptMessage: boolean;
    } = {
      removed: false,
      hasTranscriptMessage: false,
    };
    const updated = await this.state.mutateState(chatId, (current) => {
      const queuedMessages = current.state.queuedMessages ?? [];
      if (current.state.harness?.integrity === "invalid") {
        throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
      }
      if (this.isQueuedMessageInFlight(chatId, queuedMessageId)) {
        throw new HarnessError("harness_input_unresolved", "This input is currently being sent and cannot be removed as an unsent message.");
      }
      if (current.state.harness?.inputs?.some((receipt) => receipt.admission.inputId === queuedMessageId && receipt.admission.status !== "rejected")) {
        throw new HarnessError("harness_input_unresolved", "This input has unknown native admission and cannot be removed as an unsent message.");
      }
      const target = queuedMessages.find((queuedMessage) => queuedMessage.id === queuedMessageId);
      const nextQueuedMessages = queuedMessages.filter((queuedMessage) => queuedMessage.id !== queuedMessageId);
      if (!target || nextQueuedMessages.length === queuedMessages.length) {
        return undefined;
      }
      removal.removed = true;
      removal.attachments = target.attachments;
      removal.hasTranscriptMessage = Boolean(target.transcriptMessage);
      return {
        ...current.state,
        queuedMessages: nextQueuedMessages,
        harness: updateQuestionAnswerStatus(current.state.harness, queuedMessageId, "pending"),
        lastActivityAt: createTimestamp(),
      };
    });
    if (removal.removed) {
      if (!removal.hasTranscriptMessage && removal.attachments?.length) {
        const retainedBlobIds = this.collectRetainedChatBlobIds(updated);
        const releasable = removal.attachments.filter(
          (attachment) => isBlobMessageAttachment(attachment) && !retainedBlobIds.has(attachment.blobId),
        );
        if (releasable.length > 0) {
          await attachmentUploadService.releaseOwnerAttachments("chat", chatId, releasable);
        }
      }
      this.state.emitChatUpdated(updated);
    }
    return updated;
  }

  moveQueuedMessageToSideChat<T>(
    chatId: string,
    queuedMessageId: string,
    createSideChat: (queuedMessage: QueuedChatMessage) => Promise<T>,
  ): Promise<{ parentChat: Chat; result: T }> {
    return this.serializeInput(chatId, async () => {
      const chat = await this.state.getChat(chatId);
      if (!chat) {
        throw new DomainError("chat_not_found", "Chat not found.");
      }
      if (chat.config.scope === "side_chat") {
        throw new DomainError("side_chat_nesting_not_allowed", "Side chats cannot spawn nested Side chats.");
      }
      if (!chat.state.session?.id) {
        throw new DomainError(
          "side_chat_parent_uninitialized",
          "Send a message in the parent chat before starting a Side chat.",
        );
      }

      let extracted: QueuedChatMessage | null = null;
      let originalIndex = -1;
      const updated = await this.state.mutateState(chatId, (current) => {
        const queuedMessages = current.state.queuedMessages ?? [];
        if (current.state.harness?.integrity === "invalid") {
          throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
        }
        if (this.isQueuedMessageInFlight(chatId, queuedMessageId)) {
          throw new DomainError("queued_message_already_claimed", "This queued message has already been claimed by the parent chat.");
        }
        if (current.state.harness?.inputs?.some((receipt) => receipt.admission.inputId === queuedMessageId && receipt.admission.status !== "rejected")) {
          throw new DomainError("queued_message_already_claimed", "This queued message has already been claimed by the parent chat.");
        }
        const index = queuedMessages.findIndex((queuedMessage) => queuedMessage.id === queuedMessageId);
        if (index === -1) {
          throw new DomainError("queued_message_already_claimed", "This queued message is no longer queued.");
        }
        const target = queuedMessages[index]!;
        if (target.transcriptMessage?.question) {
          throw new HarnessError("harness_question_invalid", "Queued question answers cannot be moved to a Side chat.");
        }
        if (
          target.transcriptMessage
          && current.state.messages.some((message) => message.id === target.transcriptMessage!.id)
        ) {
          throw new DomainError("queued_message_already_claimed", "This queued message was already sent to the parent chat.");
        }
        if (
          current.config.planningKickoffMessageId
          && (
            current.config.planningKickoffMessageId === target.id
            || current.config.planningKickoffMessageId === target.transcriptMessage?.id
          )
        ) {
          throw new HarnessError("harness_request_failed", "Queued planning kickoff messages cannot be moved to a Side chat.");
        }
        extracted = target;
        originalIndex = index;
        return {
          ...current.state,
          queuedMessages: queuedMessages.filter((queuedMessage) => queuedMessage.id !== queuedMessageId),
          lastActivityAt: createTimestamp(),
        };
      });
      if (!extracted) {
        throw new DomainError("queued_message_already_claimed", "This queued message is no longer queued.");
      }
      const target: QueuedChatMessage = extracted;
      this.state.emitChatUpdated(updated);
      const releaseUnretainedParentAttachments = async (): Promise<void> => {
        const candidateAttachments = [
          ...(target.attachments ?? []),
          ...(target.transcriptMessage?.attachments ?? []),
        ];
        if (candidateAttachments.length === 0) return;
        const latestParent = await this.state.getChat(chatId);
        const retainedBlobIds = latestParent ? this.collectRetainedChatBlobIds(latestParent) : new Set<string>();
        const unretained = candidateAttachments.filter(
          (attachment) => isBlobMessageAttachment(attachment) && !retainedBlobIds.has(attachment.blobId),
        );
        if (unretained.length > 0) {
          await attachmentUploadService.releaseOwnerAttachments("chat", chatId, unretained);
        }
      };
      try {
        const result = await createSideChat(target);
        try {
          await releaseUnretainedParentAttachments();
        } catch (releaseError) {
          log.warn("Failed to release moved queued message attachments from parent", {
            chatId,
            queuedMessageId,
            error: String(releaseError),
          });
        }
        const latestParent = await this.state.getChat(chatId) ?? updated;
        return { parentChat: latestParent, result };
      } catch (error) {
        if (error instanceof SideChatUncertainAdmissionError) {
          // The Side chat may already have dispatched this input; do not replay it to the parent.
          try {
            await releaseUnretainedParentAttachments();
          } catch (releaseError) {
            log.warn("Failed to release attachments after uncertain Side chat admission", {
              chatId,
              queuedMessageId,
              error: String(releaseError),
            });
          }
          throw error;
        }
        try {
          const restored = await this.state.mutateState(chatId, (current) => {
            const currentQueue = current.state.queuedMessages ?? [];
            if (currentQueue.some((entry) => entry.id === target.id)) return undefined;
            const insertAt = Math.min(Math.max(originalIndex, 0), currentQueue.length);
            const nextQueue = [...currentQueue];
            nextQueue.splice(insertAt, 0, target);
            return {
              ...current.state,
              queuedMessages: nextQueue,
              lastActivityAt: createTimestamp(),
            };
          });
          this.state.emitChatUpdated(restored);
        } catch (restoreError) {
          log.warn("Failed to restore queued message after Side chat move failure", {
            chatId,
            queuedMessageId,
            error: String(restoreError),
          });
        }
        throw error;
      }
    });
  }

  replyToPermission(
    chatId: string,
    requestId: string,
    decision: ChatPermissionDecision,
  ): Promise<Chat | null> {
    return this.trackReply(() => this.replyToPermissionUnlocked(chatId, requestId, decision));
  }

  private async replyToPermissionUnlocked(
    chatId: string,
    requestId: string,
    decision: ChatPermissionDecision,
  ): Promise<Chat | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }

    const request = (chat.state.pendingPermissionRequests ?? []).find(
      (permissionRequest) => permissionRequest.requestId === requestId && permissionRequest.status === "pending",
    );
    if (!request) {
      throw new ChatPermissionRequestNotFoundError(requestId);
    }

    const backend = this.session.getChatBackend(chat.config.id, chat.config.workspaceId);
    if (!backend.isConnected()) {
      throw new ChatPermissionReplyError(`Cannot reply to permission request ${requestId}: chat backend is not connected`);
    }

    const reply = decision === "allow" ? "once" : "deny";
    try {
      await backend.replyToPermission(requestId, reply);
    } catch (error) {
      const failed = await this.updatePermissionRequest(chat, requestId, {
        status: "pending",
        error: String(error),
      });
      this.state.emitChatUpdated(failed);
      throw new ChatPermissionReplyError(`Failed to reply to permission request ${requestId}: ${String(error)}`, {
        cause: error instanceof Error ? error : undefined,
      });
    }

    const updated = await this.updatePermissionRequest(chat, requestId, {
      status: decision === "allow" ? "approved" : "denied",
      decision,
      resolvedAt: createTimestamp(),
      error: undefined,
    });
    this.state.emitChatUpdated(updated);
    return await this.state.getChat(chatId) ?? updated;
  }

  async handlePermissionAsked(
    chat: Chat,
    backend: Backend,
    request: ChatPermissionRequest,
  ): Promise<Chat> {
    if (chat.config.autoApprovePermissions !== false) {
      log.debug("Auto-approving permission request", {
        chatId: chat.config.id,
        requestId: request.requestId,
        permission: request.permission,
        patterns: request.patterns,
      });
      try {
        await backend.replyToPermission(request.requestId, "always");
      } catch (error) {
        const message = `Failed to approve permission request ${request.permission}: ${String(error)}`;
        log.error(message, { chatId: chat.config.id, requestId: request.requestId });
        return this.state.markChatError(chat, message);
      }
      return chat;
    }

    const updated = await this.upsertPermissionRequest(chat, request);
    this.state.emitChatUpdated(updated);
    return updated;
  }

  scheduleQueuedMessageDrain(chatId: string): void {
    if (this.shuttingDown) return;
    if (this.queuedMessageDrains.has(chatId)) {
      return;
    }

    this.queuedMessageDrains.add(chatId);
    void (async () => {
      try {
        await this.drainQueuedMessages(chatId);
      } catch (error) {
        log.error("Failed to drain queued chat messages", { chatId, error: String(error) });
      } finally {
        this.queuedMessageDrains.delete(chatId);
      }
    })();
  }

  async drainQueuedMessages(chatId: string): Promise<void> {
    if (this.shuttingDown) return;
    const startup = await this.serializeInput(chatId, () => this.admitQueuedMessageDrainUnlocked(chatId));
    if (startup) {
      await startup;
    }
  }

  steerQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }> {
    return this.serializeInput(chatId, () => this.steerQueuedMessageUnlocked(chatId, queuedMessageId));
  }

  async sendQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat> {
    const admitted = await this.serializeInput(chatId, () => this.sendQueuedMessageUnlocked(chatId, queuedMessageId));
    return admitted.startup ? await admitted.startup : admitted.chat;
  }

  private async promoteDraftToQueue(chatId: string, queuedMessageId: string): Promise<Chat> {
    const updated = await this.state.mutateState(chatId, (current) => {
      const queuedMessages = current.state.queuedMessages ?? [];
      const index = queuedMessages.findIndex((entry) => entry.id === queuedMessageId);
      if (index === -1) {
        return undefined;
      }
      const target = queuedMessages[index]!;
      if (!isDraftQueuedMessage(target)) {
        return undefined;
      }
      const nextQueue = [...queuedMessages];
      const { draft: _removed, ...promoted } = target;
      nextQueue[index] = promoted;
      return {
        ...current.state,
        queuedMessages: nextQueue,
        lastActivityAt: createTimestamp(),
      };
    });
    this.state.emitChatUpdated(updated);
    return updated;
  }

  private async sendQueuedMessageUnlocked(
    chatId: string,
    queuedMessageId: string,
  ): Promise<{ chat: Chat; startup?: Promise<Chat> }> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      throw new DomainError("chat_not_found", `Chat not found: ${chatId}`);
    }
    if (chat.state.harness?.integrity === "invalid") {
      throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    }
    if (this.isQueuedMessageInFlight(chatId, queuedMessageId)) {
      throw new DomainError("queued_message_already_claimed", "This message is already being sent.");
    }
    if (chat.state.harness?.inputs?.some(
      (receipt) => receipt.admission.inputId === queuedMessageId && receipt.admission.status !== "rejected",
    )) {
      throw new DomainError("queued_message_already_claimed", "This message has already been admitted.");
    }
    const target = chat.state.queuedMessages?.find((entry) => entry.id === queuedMessageId);
    if (!target) {
      throw new HarnessError("harness_input_not_found", "The draft or queued message is no longer available.");
    }

    const needsSideChatBootstrap = chat.config.scope === "side_chat" && !chat.state.session?.id;
    const shouldRetrySideChatBootstrap = needsSideChatBootstrap && chat.state.status !== "starting";
    if (shouldRetrySideChatBootstrap) {
      if (!this.assertSideChatRetryable || !this.retrySideChatBootstrap) {
        this.assertSideChatSessionReady(chat);
      } else {
        await this.assertSideChatRetryable(chatId);
      }
    }
    if (needsSideChatBootstrap) {
      const promoted = await this.promoteDraftToQueue(chatId, queuedMessageId);
      if (shouldRetrySideChatBootstrap && this.retrySideChatBootstrap) {
        return { chat: await this.retrySideChatBootstrap(chatId) };
      }
      return { chat: promoted };
    }

    if (isChatProviderLimitBlocked(chat.state) || this.shouldQueueMessage(chat)) {
      return { chat: await this.promoteDraftToQueue(chatId, queuedMessageId) };
    }

    const previousLimit = chat.state.harness?.providerLimit;
    const clearedLimit = previousLimit
      ? await this.state.mutateState(chatId, (current) => ({
          ...current.state,
          harness: { ...current.state.harness, providerLimit: undefined },
        }))
      : chat;
    const activeChat = await this.reactivateDoneChat(clearedLimit);
    if (this.shouldQueueMessage(activeChat)) {
      return { chat: await this.promoteDraftToQueue(chatId, queuedMessageId) };
    }

    const isFirstDraftMessage = isDraftQueuedMessage(target)
      && !activeChat.state.session?.id
      && !activeChat.state.startedAt
      && activeChat.state.messages.length === 0;
    const { draft: _removed, ...promotedForRequeue } = target;
    const input: NormalizedChatMessageInput = {
      message: target.content.trim(),
      attachments: target.attachments ?? [],
      transcriptMessage: target.transcriptMessage,
      clientId: target.clientId,
      ...(target.submissionId ? { submissionIds: [target.submissionId] } : {}),
    };

    this.markQueuedMessagesInFlight(chatId, [target.id]);
    const { persisted, completion } = this.startSerializedStartup(chatId, async (onStartupPersisted) => {
      let dispatchTarget = activeChat;
      let setPreparingStage = false;
      try {
        if (isFirstDraftMessage) {
          if (dispatchTarget.state.status === "idle") {
            dispatchTarget = await this.state.updateStartupStage(
              dispatchTarget,
              "preparing_workspace",
              { expectedStatus: "idle" },
            );
            setPreparingStage = true;
          }
          dispatchTarget = await this.worktree.syncBaseBranchBeforeFirstDraftMessage(dispatchTarget);
        }
        try {
          return await this.conversation.dispatchMessage(
            dispatchTarget,
            input,
            {
              clearQueuedMessageIds: [target.id],
              requeueOnLimit: [promotedForRequeue],
              onStartupPersisted,
            },
          );
        } catch (error) {
          if (isDomainError(error) && readProviderLimit(error.code, error.details)) {
            const latest = await this.state.getChat(chatId);
            if (latest && isChatProviderLimitBlocked(latest.state)) {
              return latest;
            }
            throw error;
          }
          if (error instanceof ChatBusyError) {
            return await this.promoteDraftToQueue(chatId, queuedMessageId);
          }
          throw error;
        }
      } catch (error) {
        if (setPreparingStage) {
          try {
            const latest = await this.state.getChat(chatId);
            if (latest && latest.state.status === "idle" && latest.state.startupStage === "preparing_workspace") {
              await this.state.updateStartupStage(latest, undefined, { expectedStatus: "idle" });
            }
          } catch {
            // Preserve the original send error.
          }
        }
        throw error;
      } finally {
        this.unmarkQueuedMessagesInFlight(chatId, [target.id]);
      }
    });

    const persistedChat = await persisted;
    return { chat: persistedChat, startup: completion };
  }

  private async steerQueuedMessageUnlocked(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }> {
    let chat = await this.state.getChat(chatId);
    if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    const existing = chat.state.harness?.inputs?.find((receipt) => receipt.admission.inputId === queuedMessageId);
    if (existing && existing.admission.status !== "rejected") return { chat, admission: existing.admission };
    const message = chat.state.queuedMessages?.find((entry) => entry.id === queuedMessageId);
    if (!message) throw new HarnessError("harness_input_not_found", "The queued input is unavailable.");
    const binding = chat.state.session?.binding;
    const backend = this.session.getChatBackend(chatId, chat.config.workspaceId);
    if (binding && (binding.adapter !== backend.harness.capabilities.adapter || binding.nativeId !== chat.state.session?.id)) {
      throw new HarnessError("harness_session_not_owned", "The input belongs to a different conversation.");
    }
    if (!binding || !backend.isConnected() || chat.state.status !== "streaming") {
      return { chat, admission: { status: "rejected", inputId: queuedMessageId, code: "not-running" } };
    }
    if (backend.harness.capabilities.steering === "unsupported") {
      return { chat, admission: { status: "rejected", inputId: queuedMessageId, code: "unsupported" } };
    }
    const attachmentFiles = await this.attachments.prepare(chat, message);
    const resolvedAttachments = await attachmentUploadService.resolveInlineImageAttachments(message.attachments ?? []);
    this.assertAcceptingInput();
    const unknown: HarnessInputAdmission = { status: "unknown", inputId: queuedMessageId };
    let reserved = false;
    chat = await this.state.mutateState(chatId, (current) => {
      if (current.state.harness?.integrity === "invalid") {
        throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
      }
      const currentMessage = current.state.queuedMessages?.find((entry) => entry.id === queuedMessageId);
      if (!currentMessage) {
        throw new HarnessError("harness_input_not_found", "The queued input is unavailable.");
      }
      const currentBinding = current.state.session?.binding;
      if (
        !currentBinding
        || currentBinding.adapter !== binding.adapter
        || currentBinding.nativeId !== binding.nativeId
        || currentBinding.ownerId !== binding.ownerId
        || currentBinding.contextId !== binding.contextId
      ) {
        throw new HarnessError("harness_session_not_owned", "The input belongs to a different conversation.");
      }
      if (current.state.status !== "streaming" || !backend.isConnected()) {
        return undefined;
      }
      reserved = true;
      return {
        ...current.state,
        harness: {
          ...current.state.harness,
          inputs: retainHarnessInputReceipt(current.state.harness?.inputs ?? [], {
            conversation: binding, admission: unknown, submittedAt: createTimestamp(),
          }),
        },
      };
    });
    if (!reserved) {
      return { chat, admission: { status: "rejected", inputId: queuedMessageId, code: "not-running" } };
    }
    this.state.emitChatUpdated(chat);
    // Durable unknown admission precedes the RPC, so interruption never causes blind resend.
    let admission: HarnessInputAdmission;
    let validationError: DomainError | undefined;
    try {
      this.assertAcceptingInput();
      admission = await backend.harness.steer(binding.nativeId, {
        inputId: queuedMessageId,
        clientId: message.clientId,
        prompt: { parts: buildPromptParts(message.content, resolvedAttachments, attachmentFiles) },
      });
    } catch (error) {
      if (!isHarnessInputValidationError(error)) throw error;
      admission = { status: "rejected", inputId: queuedMessageId, code: "unsupported" };
      validationError = error;
    }
    if (admission.inputId !== queuedMessageId) throw new HarnessError("harness_event_gap", "Native input correlation changed during admission.");
    const latest = await this.state.getChat(chatId);
    if (!latest) throw new HarnessError("harness_session_not_found", "The chat was removed during input admission.");
    if (admission.status === "accepted" || admission.status === "delivered") {
      chat = await this.conversation.recordSteeredMessage(latest, message, admission);
    } else {
      chat = await this.state.mutateState(chatId, (current) => ({
        ...current.state,
        harness: {
          ...current.state.harness,
          inputs: retainHarnessInputReceipt(current.state.harness?.inputs ?? [], {
            conversation: binding, admission, submittedAt: createTimestamp(),
          }),
        },
      }));
    }
    this.state.emitChatUpdated(chat);
    if (validationError) throw validationError;
    return { chat, admission };
  }

  reconcileQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }> {
    return this.serializeInput(chatId, async () => {
      let chat = await this.state.getChat(chatId);
      if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
      const receipt = chat.state.harness?.inputs?.find((entry) => entry.admission.inputId === queuedMessageId);
      if (!receipt) throw new HarnessError("harness_input_not_found", "Input admission is unavailable.");
      if (receipt.admission.status === "rejected" || receipt.admission.status === "delivered") return { chat, admission: receipt.admission };
      const binding = chat.state.session?.binding;
      const backend = this.session.getChatBackend(chatId, chat.config.workspaceId);
      if (!binding || binding.adapter !== backend.harness.capabilities.adapter) throw new HarnessError("harness_session_not_owned", "The input belongs to a replaced conversation.");
      requireMatchingHarnessBinding(JSON.stringify(receipt.conversation), binding);
      if (!backend.isConnected()) return { chat, admission: receipt.admission };
      const previous = receipt.admission;
      const admission = await backend.harness.reconcileInput(binding.nativeId, {
        inputId: queuedMessageId,
        nativeMessageId: previous.status === "accepted" ? previous.nativeMessageId : undefined,
        nativeClientInputId: previous.status === "accepted" ? previous.nativeClientInputId : undefined,
        nativeTurnId: previous.status === "accepted" ? previous.nativeTurnId : undefined,
      });
      if (admission.inputId !== queuedMessageId) throw new HarnessError("harness_event_gap", "Native input correlation changed during recovery.");
      if (admission.status === "unknown") return { chat, admission };
      const latest = await this.state.getChat(chatId);
      if (!latest) throw new HarnessError("harness_session_not_found", "The chat was removed during recovery.");
      const message = latest.state.queuedMessages?.find((entry) => entry.id === queuedMessageId);
      const updated = message && (admission.status === "accepted" || admission.status === "delivered")
        ? await this.conversation.recordSteeredMessage(latest, message, admission)
        : await this.state.mutateState(chatId, (current) => {
          const currentReceipt = current.state.harness?.inputs?.find(
            (entry) => entry.admission.inputId === queuedMessageId,
          );
          if (!currentReceipt) {
            throw new HarnessError("harness_input_not_found", "Input admission is unavailable.");
          }
          return {
            ...current.state,
            harness: {
              ...current.state.harness,
              inputs: retainHarnessInputReceipt(current.state.harness?.inputs ?? [], {
                ...currentReceipt,
                admission,
              }),
            },
          };
        });
      this.state.emitChatUpdated(updated);
      return { chat: updated, admission };
    });
  }

  private assertAcceptingInput(): void {
    if (this.shuttingDown) throw new HarnessError("harness_transport_closed", "Chat input is shutting down.");
  }

  private async trackReply<T>(reply: () => Promise<T>): Promise<T> {
    this.assertAcceptingInput();
    if (this.pendingReplies.size >= 1000) throw new HarnessError("harness_input_capacity", "Pending reply capacity reached.");
    // Question answers may re-enter sendMessage; track completion without its serial queue.
    const operation = reply();
    this.pendingReplies.add(operation);
    try {
      return await operation;
    } finally {
      this.pendingReplies.delete(operation);
    }
  }

  private async serializeInput<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    this.assertAcceptingInput();
    return this.inputOperations.run(chatId, async () => {
      this.assertAcceptingInput();
      return operation();
    });
  }

  private async serializeStartup<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    this.assertAcceptingInput();
    return this.startupOperations.run(chatId, async () => {
      this.assertAcceptingInput();
      return operation();
    });
  }

  private startSerializedStartup<T>(
    chatId: string,
    run: (onStartupPersisted: (chat: Chat) => void) => Promise<T>,
  ): { persisted: Promise<Chat | T>; completion: Promise<T> } {
    const persisted = Promise.withResolvers<Chat | T>();
    let settled = false;
    const resolvePersisted = (value: Chat | T) => {
      if (settled) return;
      settled = true;
      persisted.resolve(value);
    };
    const rejectPersisted = (error: unknown) => {
      if (settled) return;
      settled = true;
      persisted.reject(error);
    };

    const completion = this.serializeStartup(chatId, () => run(resolvePersisted));
    completion.then(resolvePersisted, rejectPersisted);
    completion.catch(() => {});

    return { persisted: persisted.promise, completion };
  }

  private markQueuedMessagesInFlight(chatId: string, ids: readonly string[]): void {
    let inFlight = this.inFlightQueuedMessageIds.get(chatId);
    if (!inFlight) {
      inFlight = new Set<string>();
      this.inFlightQueuedMessageIds.set(chatId, inFlight);
    }
    for (const id of ids) {
      inFlight.add(id);
    }
  }

  private unmarkQueuedMessagesInFlight(chatId: string, ids: readonly string[]): void {
    const inFlight = this.inFlightQueuedMessageIds.get(chatId);
    if (!inFlight) return;
    for (const id of ids) {
      inFlight.delete(id);
    }
    if (inFlight.size === 0) {
      this.inFlightQueuedMessageIds.delete(chatId);
    }
  }

  private isQueuedMessageInFlight(chatId: string, queuedMessageId: string): boolean {
    return this.inFlightQueuedMessageIds.get(chatId)?.has(queuedMessageId) === true;
  }

  private normalizeMessageInput(options: ChatMessageOptions): NormalizedChatMessageInput {
    const message = options.message?.trim() ?? "";
    const attachments = options.attachments ?? [];
    if (!message && attachments.length === 0) {
      throw new Error("Message or attachments are required");
    }
    return {
      message,
      attachments,
      transcriptMessage: options.transcriptMessage,
      clientId: options.clientId,
      submissionId: options.submissionId,
    };
  }

  private shouldQueueMessage(chat: Chat): boolean {
    return this.conversation.hasActiveStream(chat.config.id) || isChatBusyStatus(chat.state.status) || chat.state.status === "reconnecting";
  }

  private async reactivateDoneChat(chat: Chat): Promise<Chat> {
    if (chat.state.status !== "done") {
      return chat;
    }

    return this.state.updateState(chat, {
      ...chat.state,
      status: "idle",
      error: undefined,
      completedAt: undefined,
      activeMessageId: undefined,
      interruptRequested: false,
      lastActivityAt: createTimestamp(),
    });
  }

  private async enqueueMessage(
    chat: Chat,
    input: NormalizedChatMessageInput,
    options?: { draft?: boolean },
  ): Promise<Chat> {
    const now = createTimestamp();
    const isDraft = options?.draft === true;
    const queuedMessage: QueuedChatMessage = {
      id: input.transcriptMessage?.id ?? `chat-queued-${crypto.randomUUID()}`,
      content: input.message,
      attachments: input.attachments.length > 0 ? input.attachments : undefined,
      createdAt: now,
      transcriptMessage: input.transcriptMessage,
      clientId: input.clientId,
      ...(input.submissionId ? { submissionId: input.submissionId } : {}),
      ...(isDraft ? { draft: true } : {}),
    };
    const updated = await this.state.mutateState(chat.config.id, (current) => {
      if ((current.state.queuedMessages?.length ?? 0) >= 200) {
        throw new HarnessError("harness_input_capacity", "Queued input capacity reached.");
      }
      const nextHarness = updateQuestionAnswerStatus(current.state.harness, queuedMessage.id, "queued");
      const acceptedSubmissionIds = retainAcceptedSubmissionIds(
        nextHarness?.acceptedSubmissionIds,
        input.submissionId ? [input.submissionId] : undefined,
      );
      return {
        ...current.state,
        queuedMessages: [...(current.state.queuedMessages ?? []), queuedMessage],
        harness: acceptedSubmissionIds
          ? { ...nextHarness, acceptedSubmissionIds }
          : nextHarness,
        lastActivityAt: now,
      };
    });
    this.state.emitChatUpdated(updated);
    // Async answers must reach the active turn instead of waiting for it to finish.
    if (!isDraft && input.transcriptMessage?.question) {
      return (await this.steerQueuedMessageUnlocked(chat.config.id, queuedMessage.id)).chat;
    }
    return updated;
  }

  private async admitQueuedMessageDrainUnlocked(chatId: string): Promise<Promise<void> | undefined> {
    if (this.shuttingDown) return undefined;
    if (this.conversation.hasActiveStream(chatId)) {
      return undefined;
    }

    const chat = await this.state.getChat(chatId);
    if (!chat || isChatProviderLimitBlocked(chat.state) || this.shouldQueueMessage(chat)) {
      return undefined;
    }

    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    const batch = selectQueuedMessageBatch(chat);
    if (batch.emptyEntryIds.length > 0) {
      const emptyIds = new Set(batch.emptyEntryIds);
      const updated = await this.state.updateState(chat, {
        ...chat.state,
        queuedMessages: chat.state.queuedMessages?.filter((entry) => !emptyIds.has(entry.id)),
        lastActivityAt: createTimestamp(),
      });
      this.state.emitChatUpdated(updated);
      return undefined;
    }
    if (batch.entries.length === 0) {
      return undefined;
    }

    const submissionIds = batch.entries
      .map((entry) => entry.submissionId)
      .filter((id): id is string => Boolean(id));
    const queuedMessageIds = batch.entries.map((entry) => entry.id);
    this.markQueuedMessagesInFlight(chatId, queuedMessageIds);
    const { persisted, completion } = this.startSerializedStartup<void>(chatId, async (onStartupPersisted) => {
      try {
        await this.conversation.dispatchMessage(
          chat,
          {
            message: batch.message,
            attachments: batch.attachments,
            transcriptMessage: batch.entries[0]?.transcriptMessage,
            clientId: batch.entries[0]?.clientId,
            ...(submissionIds.length > 0 ? { submissionIds } : {}),
          },
          {
            clearQueuedMessageIds: queuedMessageIds,
            requeueOnLimit: batch.entries,
            onStartupPersisted,
          },
        );
      } catch (error) {
        if (error instanceof ChatBusyError) return;
        const latestChat = await this.state.getChat(chatId);
        if (latestChat) {
          const binding = latestChat.state.session?.binding;
          if (isDomainError(error) && error.code === "harness_transport_closed"
            && binding) {
            log.warn("Queued chat admission lost its native transport; preserving recovery state", { chatId });
            return;
          }
          if (isDomainError(error) && readProviderLimit(error.code, error.details)) {
            log.info("Queued chat dispatch blocked by provider limit; preserving pending input", { chatId, code: error.code });
            return;
          }
          const message = `Failed to send queued chat messages: ${String(error)}`;
          log.error(message, { chatId });
          await this.state.markChatError(latestChat, message, isDomainError(error) ? error.code : undefined);
        }
      } finally {
        this.unmarkQueuedMessagesInFlight(chatId, queuedMessageIds);
      }
    });

    await persisted;
    return completion;
  }

  private async upsertPermissionRequest(chat: Chat, request: ChatPermissionRequest): Promise<Chat> {
    const existingRequests = chat.state.pendingPermissionRequests ?? [];
    const existingIndex = existingRequests.findIndex(
      (permissionRequest) => permissionRequest.requestId === request.requestId,
    );
    const requests = existingIndex >= 0
      ? existingRequests.map((permissionRequest, index) =>
        index === existingIndex ? { ...permissionRequest, ...request } : permissionRequest
      )
      : [...existingRequests, request];

    return this.state.updateState(chat, {
      ...chat.state,
      pendingPermissionRequests: requests,
      lastActivityAt: request.createdAt,
    });
  }

  private async updatePermissionRequest(
    chat: Chat,
    requestId: string,
    updates: Partial<ChatPermissionRequest>,
  ): Promise<Chat> {
    const requests = (chat.state.pendingPermissionRequests ?? []).map((request) =>
      request.requestId === requestId ? { ...request, ...updates } : request
    );
    return this.state.updateState(chat, {
      ...chat.state,
      pendingPermissionRequests: requests,
      lastActivityAt: createTimestamp(),
    });
  }
}
