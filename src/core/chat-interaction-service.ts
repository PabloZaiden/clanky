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
  getMessageAttachmentByteLength,
  MESSAGE_ATTACHMENT_MAX_TURN_BYTES,
  MESSAGE_ATTACHMENT_MAX_TURN_MIB,
} from "@/shared";
import {
  ChatBusyError,
  ChatPermissionReplyError,
  ChatPermissionRequestNotFoundError,
  isChatBusyStatus,
} from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
import { createLogger } from "@pablozaiden/webapp/server";
import { HarnessError } from "../backends/harness-errors";
import type { HarnessInputAdmission } from "@/shared/harness-control";
import { isHarnessInputValidationError, retainHarnessInputReceipt } from "./harness-input-ledger";
import { DomainError, isDomainError } from "../domain/domain-error";
import type { ChatQuestionService } from "./chat-question-service";
import { buildPromptParts } from "../backends/prompt-parts";
import type { ChatAttachmentService } from "./chat-attachment-service";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { withTimeout } from "../utils/async-operation";
import { requireMatchingHarnessBinding } from "../backends/harness-binding";
import { updateQuestionAnswerStatus } from "@/shared/harness-questions";
import { readProviderLimit } from "@/shared/provider-limit";
import type {
  ChatConversationPort,
  ChatInteractionPort,
  ChatMessageOptions,
  ChatSessionPort,
  ChatStatePort,
  NormalizedChatMessageInput,
} from "./chat-service-contracts";
import type { ReplyToChatQuestionRequest } from "@/contracts/api";
import { requireCollaborationActor } from "../context/user-context";
import { ChatProviderLimitService } from "./chat-provider-limit-service";

const log = createLogger("chat-interaction-service");

function chatAttachmentBudgetError(actualBytes: number): DomainError {
  return new DomainError(
    "chat_attachment_budget_exceeded",
    `Attachments in a chat turn cannot exceed ${MESSAGE_ATTACHMENT_MAX_TURN_MIB} MiB.`,
    { details: { actualBytes, maximumBytes: MESSAGE_ATTACHMENT_MAX_TURN_BYTES } },
  );
}

function assertChatAttachmentBudget(actualBytes: number): void {
  if (actualBytes > MESSAGE_ATTACHMENT_MAX_TURN_BYTES) {
    throw chatAttachmentBudgetError(actualBytes);
  }
}

function getQueuedPromptAttachmentByteLength(
  queuedMessages: readonly QueuedChatMessage[],
  incoming: NormalizedChatMessageInput,
  blockedMessageIds: ReadonlySet<string>,
): number {
  let totalBytes = getMessageAttachmentByteLength(incoming.attachments);
  if (incoming.transcriptMessage) {
    return totalBytes;
  }

  for (let index = queuedMessages.length - 1; index >= 0; index -= 1) {
    const previous = queuedMessages[index]!;
    if (blockedMessageIds.has(previous.id)) {
      continue;
    }
    if (previous.transcriptMessage || previous.clientId !== incoming.clientId) {
      break;
    }
    totalBytes += getMessageAttachmentByteLength(previous.attachments ?? []);
  }
  return totalBytes;
}

export class ChatInteractionService implements ChatInteractionPort {
  private shuttingDown = false;

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    await withTimeout(Promise.all([
      this.inputOperations.drain(),
      Promise.allSettled([...this.pendingReplies]),
    ]), 5_000, "Chat input shutdown timed out");
  }
  private readonly queuedMessageDrains = new Set<string>();
  private readonly inputOperations = new KeyedOperationQueue();
  private readonly pendingReplies = new Set<Promise<unknown>>();
  private readonly state: ChatStatePort;
  private readonly conversation: ChatConversationPort;
  private readonly session: ChatSessionPort;
  private readonly attachments: ChatAttachmentService;
  private readonly providerLimits: ChatProviderLimitService;

  constructor(dependencies: {
    state: ChatStatePort;
    conversation: ChatConversationPort;
    session: ChatSessionPort;
    questions?: Pick<ChatQuestionService, "reply" | "replySecret">;
    attachments: ChatAttachmentService;
  }) {
    this.state = dependencies.state;
    this.conversation = dependencies.conversation;
    this.session = dependencies.session;
    this.questions = dependencies.questions;
    this.attachments = dependencies.attachments;
    this.providerLimits = new ChatProviderLimitService(dependencies);
  }
  private readonly questions?: Pick<ChatQuestionService, "reply" | "replySecret">;

  replyToSecret(chatId: string, requestId: string, value: string | null): Promise<Chat> {
    return this.trackReply(async () => {
      if (!this.questions) throw new HarnessError("harness_unsupported_feature", "Private secret requests are unavailable.");
      return await this.questions.replySecret(chatId, requestId, value);
    });
  }

  replyToQuestion(chatId: string, requestId: string, reply: ReplyToChatQuestionRequest): Promise<Chat> {
    return this.trackReply(async () => {
      if (!this.questions) throw new HarnessError("harness_unsupported_feature", "Chat questions are unavailable.");
      return await this.questions.reply(chatId, requestId, reply);
    });
  }

  sendMessage(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    return this.serializeInput(chatId, () => this.sendMessageUnlocked(chatId, options));
  }

  recoverProviderLimit(chatId: string, action: "continue" | "schedule" | "cancel"): Promise<Chat> {
    return this.serializeInput(chatId, () => this.providerLimits.recover(chatId, action));
  }

  attemptProviderContinuation(chatId: string, interruptionId: string, recovering = false): Promise<Chat | null> {
    return this.serializeInput(chatId, () => this.providerLimits.attempt(chatId, interruptionId, recovering));
  }

  private async sendMessageUnlocked(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      throw new Error(`Chat not found: ${chatId}`);
    }
    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");

    const input = this.normalizeMessageInput(options);
    assertChatAttachmentBudget(getMessageAttachmentByteLength(input.attachments));
    const previousLimit = chat.state.harness?.providerLimit;
    const wasBlocked = chat.state.status === "blocked" && Boolean(previousLimit);
    const preserveContinuationOnLimit = wasBlocked
      && previousLimit?.continuation?.status === "scheduled"
      && chat.state.session?.binding
      ? {
          conversation: chat.state.session.binding,
          model: { ...chat.config.model },
          actor: requireCollaborationActor(),
        }
      : undefined;
    const cancelled = previousLimit
      ? await this.state.mutateState(chatId, (current) => ({
          ...current.state, harness: { ...current.state.harness, providerLimit: undefined },
        }))
      : chat;
    const activeChat = await this.reactivateDoneChat(cancelled);
    if (this.shouldQueueMessage(activeChat)) {
      return this.enqueueMessage(activeChat, input);
    }

    try {
      return await this.conversation.dispatchMessage(activeChat, input, {
        ...(wasBlocked ? { deferUntilAccepted: true } : {}),
        ...(preserveContinuationOnLimit ? { preserveContinuationOnLimit } : {}),
      });
    } catch (error) {
      if (!(error instanceof ChatBusyError)) {
        throw error;
      }

      const latest = await this.state.getChat(chatId);
      if (latest && this.shouldQueueMessage(latest)) {
        return this.enqueueMessage(latest, input);
      }
      throw error;
    }
  }

  removeQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat | null> {
    return this.serializeInput(chatId, () => this.removeQueuedMessageUnlocked(chatId, queuedMessageId));
  }

  private async removeQueuedMessageUnlocked(chatId: string, queuedMessageId: string): Promise<Chat | null> {
    const chat = await this.state.getChat(chatId);
    if (!chat) {
      return null;
    }

    const queuedMessages = chat.state.queuedMessages ?? [];
    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    if (chat.state.harness?.inputs?.some((receipt) => receipt.admission.inputId === queuedMessageId && receipt.admission.status !== "rejected")) {
      throw new HarnessError("harness_input_unresolved", "This input has unknown native admission and cannot be removed as an unsent message.");
    }
    const nextQueuedMessages = queuedMessages.filter((queuedMessage) => queuedMessage.id !== queuedMessageId);
    if (nextQueuedMessages.length === queuedMessages.length) {
      return chat;
    }

    const updated = await this.state.updateState(chat, {
      ...chat.state,
      queuedMessages: nextQueuedMessages,
      harness: updateQuestionAnswerStatus(chat.state.harness, queuedMessageId, "pending"),
      lastActivityAt: createTimestamp(),
    });
    this.state.emitChatUpdated(updated);
    return updated;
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
        await this.serializeInput(chatId, () => this.drainQueuedMessages(chatId));
      } catch (error) {
        log.error("Failed to drain queued chat messages", { chatId, error: String(error) });
      } finally {
        this.queuedMessageDrains.delete(chatId);
      }
    })();
  }

  steerQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }> {
    return this.serializeInput(chatId, () => this.steerQueuedMessageUnlocked(chatId, queuedMessageId));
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
    const attachmentBytes = getMessageAttachmentByteLength(message.attachments ?? []);
    const attachmentFiles = await this.attachments.prepare(chat, message);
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
      const activeTurnAttachmentBytes =
        current.state.harness?.activeTurnAttachmentBytes ?? MESSAGE_ATTACHMENT_MAX_TURN_BYTES;
      assertChatAttachmentBudget(activeTurnAttachmentBytes + attachmentBytes);
      reserved = true;
      return {
        ...current.state,
        harness: {
          ...current.state.harness,
          activeTurnAttachmentBytes: activeTurnAttachmentBytes + attachmentBytes,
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
        prompt: { parts: buildPromptParts(message.content, message.attachments ?? [], attachmentFiles) },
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
      chat = await this.state.mutateState(chatId, (current) => {
        const activeTurnAttachmentBytes = current.state.harness?.activeTurnAttachmentBytes;
        return {
          ...current.state,
          harness: {
            ...current.state.harness,
            ...(admission.status === "rejected" && activeTurnAttachmentBytes !== undefined
              ? {
                  activeTurnAttachmentBytes: Math.max(0, activeTurnAttachmentBytes - attachmentBytes),
                }
              : {}),
            inputs: retainHarnessInputReceipt(current.state.harness?.inputs ?? [], {
              conversation: binding, admission, submittedAt: createTimestamp(),
            }),
          },
        };
      });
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
      const legacyBudgetMissing = chat.state.harness?.activeTurnAttachmentBytes === undefined;
      if (legacyBudgetMissing) {
        chat = await this.state.mutateState(chatId, (current) => {
          if (current.state.harness?.activeTurnAttachmentBytes !== undefined) return undefined;
          const turnIsActive = isChatBusyStatus(current.state.status) || current.state.status === "reconnecting";
          return {
            ...current.state,
            harness: {
              ...current.state.harness,
              activeTurnAttachmentBytes: turnIsActive ? MESSAGE_ATTACHMENT_MAX_TURN_BYTES : 0,
            },
          };
        });
      }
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
          const currentMessage = current.state.queuedMessages?.find((entry) => entry.id === queuedMessageId);
          const activeTurnAttachmentBytes = current.state.harness?.activeTurnAttachmentBytes;
          const releaseBytes = admission.status === "rejected" && !legacyBudgetMissing
            ? getMessageAttachmentByteLength(currentMessage?.attachments ?? [])
            : 0;
          return {
            ...current.state,
            harness: {
              ...current.state.harness,
              ...(activeTurnAttachmentBytes !== undefined && releaseBytes > 0
                ? { activeTurnAttachmentBytes: Math.max(0, activeTurnAttachmentBytes - releaseBytes) }
                : {}),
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
  ): Promise<Chat> {
    const now = createTimestamp();
    const queuedMessage = {
      id: input.transcriptMessage?.id ?? `chat-queued-${crypto.randomUUID()}`,
      content: input.message,
      attachments: input.attachments.length > 0 ? input.attachments : undefined,
      createdAt: now,
      transcriptMessage: input.transcriptMessage,
      clientId: input.clientId,
    };
    if ((chat.state.queuedMessages?.length ?? 0) >= 200) throw new HarnessError("harness_input_capacity", "Queued input capacity reached.");
    const blockedMessageIds = new Set(
      (chat.state.harness?.inputs ?? [])
        .filter((receipt) => receipt.admission.status !== "rejected")
        .map((receipt) => receipt.admission.inputId),
    );
    assertChatAttachmentBudget(getQueuedPromptAttachmentByteLength(
      chat.state.queuedMessages ?? [],
      { ...input, transcriptMessage: queuedMessage.transcriptMessage },
      blockedMessageIds,
    ));
    const updated = await this.state.updateState(chat, {
      ...chat.state,
      queuedMessages: [...(chat.state.queuedMessages ?? []), queuedMessage],
      harness: updateQuestionAnswerStatus(chat.state.harness, queuedMessage.id, "queued"),
      lastActivityAt: now,
    });
    this.state.emitChatUpdated(updated);
    // Async answers must reach the active turn instead of waiting for it to finish.
    if (input.transcriptMessage?.question) {
      return (await this.steerQueuedMessageUnlocked(chat.config.id, queuedMessage.id)).chat;
    }
    return updated;
  }

  private async drainQueuedMessages(chatId: string): Promise<void> {
    if (this.shuttingDown) return;
    if (this.conversation.hasActiveStream(chatId)) {
      return;
    }

    const chat = await this.state.getChat(chatId);
    if (!chat || chat.state.status === "blocked" || this.shouldQueueMessage(chat)) {
      return;
    }

    if (chat.state.harness?.integrity === "invalid") throw new HarnessError("harness_request_failed", "Input admission history is corrupt.");
    const blocked = new Set((chat.state.harness?.inputs ?? []).filter((receipt) => receipt.admission.status !== "rejected").map((receipt) => receipt.admission.inputId));
    const availableMessages = (chat.state.queuedMessages ?? []).filter((message) => !blocked.has(message.id));
    // Question replies own an existing transcript message and cannot be folded
    // into a new combined composer message.
    const first = availableMessages[0];
    const boundary = availableMessages.findIndex((message, index) => index > 0
      && (message.transcriptMessage || message.clientId !== first?.clientId));
    const queuedMessages = first?.transcriptMessage ? availableMessages.slice(0, 1)
      : boundary > 0 ? availableMessages.slice(0, boundary) : availableMessages;
    if (queuedMessages.length === 0) {
      return;
    }

    const message = queuedMessages
      .map((queuedMessage) => queuedMessage.content.trim())
      .filter((content) => content.length > 0)
      .join("\n");
    const attachments = queuedMessages.flatMap((queuedMessage) => queuedMessage.attachments ?? []);
    if (!message && attachments.length === 0) {
      const updated = await this.state.updateState(chat, {
        ...chat.state,
        queuedMessages: chat.state.queuedMessages?.filter((entry) => blocked.has(entry.id)),
        lastActivityAt: createTimestamp(),
      });
      this.state.emitChatUpdated(updated);
      return;
    }
    const attachmentBytes = getMessageAttachmentByteLength(attachments);
    if (attachmentBytes > MESSAGE_ATTACHMENT_MAX_TURN_BYTES) {
      const error = chatAttachmentBudgetError(attachmentBytes);
      log.error("Refusing to dispatch an oversized queued chat prompt", {
        chatId,
        actualBytes: attachmentBytes,
        maximumBytes: MESSAGE_ATTACHMENT_MAX_TURN_BYTES,
      });
      await this.state.markChatError(chat, error.message, error.code);
      return;
    }

    try {
      await this.conversation.dispatchMessage(
        chat,
        {
          message, attachments,
          transcriptMessage: queuedMessages[0]?.transcriptMessage,
          clientId: queuedMessages[0]?.clientId,
        },
        { clearQueuedMessageIds: queuedMessages.map((entry) => entry.id) },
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
    }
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
