/**
 * Persistence and state-event boundary for chat workflows.
 */

import {
  deleteChat,
  getMostRecentExecutionHostChatModel,
  getMostRecentWorkspaceChatModel,
  getWorkspaceChatNameStats,
  listAncestorChatIds,
  listChatSummaries,
  listChatSummariesByWorkspace,
  listChildChatSummaries,
  listChatsByWorkspace,
  loadChat,
  loadChatMetadata,
  loadChatStreamControlState,
  claimChatPlanningKickoff,
  getChatTranscriptMeta,
  hasSingleChatUserMessage,
  getChatMessageFromTranscript,
  listChatTranscriptEntriesAfter,
  getChatToolCallFromTranscript,
  saveChat,
  updateChatConfig,
  updateChatState,
  updateChatStreamState,
} from "../persistence/chats";
import { chatTranscriptStore } from "../persistence/transcripts/chat-store";
import type { TranscriptStorageCursor } from "../persistence/transcripts/types";
import { createTranscriptFromStoragePage } from "./transcript-service";
import { getWorkspace, touchWorkspace } from "../persistence/workspaces";
import type {
  Chat,
  ChatMetadata,
  ChatMetadataState,
  ChatConfig,
  ChatState,
  ChatStatus,
  ChatTranscriptStorageEntry,
  ChatStreamControlState,
  ChatStartupStage,
  MessageData,
  RecentExecutionHostChatModel,
  RecentWorkspaceChatModel,
  TranscriptChangeSet,
  Workspace,
  TranscriptSnapshotOptions,
} from "@/shared";
import { createTranscriptChangeSet } from "@/shared";
import { retainAcceptedSubmissionIds } from "@/shared/harness-control";
import type { ChatSnapshot, ToolCallRecord } from "@/shared";
import type { ChatEvent } from "@/shared/events";
import { createTimestamp } from "@/shared/events";
import { ChatBusyError, hasRemoteChatContinuity, isStandaloneChat, shouldIncludeConversationTranscriptLog } from "@/shared";
import { chatEventEmitter, SimpleEventEmitter, subagentEventEmitter } from "./event-emitter";
import type { ChatPullRequestRefreshTrigger, ChatStatePort, MarkChatErrorOptions } from "./chat-service-contracts";
import { closeOpenQuestions, formatHarnessQuestions, reconcileQuestionAnswerAdmissions } from "@/shared/harness-questions";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { HarnessError } from "../backends/harness-errors";
import { projectChatQuestionMessages } from "./chat-question-transcript";
import { agentNotificationService } from "./agent-notification-service";
import { prependQueuedMessages } from "./chat-queued-messages";
import { isQuestionOpen } from "@/shared/harness-questions";
import {
  MAX_PROVIDER_CONTINUATION_ATTEMPTS,
  nextProviderContinuationAt,
  readProviderLimit,
  resolveProviderLimitRetryAt,
} from "@/shared/provider-limit";
import { readHarnessDiagnostic } from "../backends/harness-diagnostics";
import { getCollaborationActor } from "../context/user-context";
import { pruneSupersededOrphanedInputReceipts } from "./harness-input-ledger";
import { ChatDirectoryService } from "./chat-directory-service";
import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("core:chat-state");
const CHAT_TRANSCRIPT_EXPORT_PAGE_SIZE = 4;

export class ChatStateService implements ChatStatePort {
  private readonly mutations = new KeyedOperationQueue();

  constructor(
    private readonly emitter: SimpleEventEmitter<ChatEvent> = chatEventEmitter,
  ) {}

  async getChat(chatId: string): Promise<Chat | null> {
    return loadChat(chatId);
  }

  async getChatSummary(chatId: string): Promise<Chat | null> {
    return loadChatMetadata(chatId);
  }

  async hasSingleUserMessage(chatId: string): Promise<boolean> {
    return hasSingleChatUserMessage(chatId);
  }

  async claimPlanningKickoff(chatId: string, messageId: string): Promise<boolean> {
    return claimChatPlanningKickoff(chatId, messageId);
  }

  async getChatMessage(chatId: string, messageId: string): Promise<MessageData | null> {
    if (!await this.getChatStreamControlState(chatId)) return null;
    return getChatMessageFromTranscript(chatId, messageId);
  }

  async getChatStreamControlState(chatId: string): Promise<ChatStreamControlState | null> {
    return loadChatStreamControlState(chatId);
  }

  async getChatSnapshot(
    chatId: string,
    options: TranscriptSnapshotOptions = {},
  ): Promise<ChatSnapshot | null> {
    const chat = await loadChatMetadata(chatId);
    if (!chat) {
      return null;
    }

    const stored = await chatTranscriptStore.getSnapshot(chatId, options);
    if (!stored) {
      throw new Error(`Chat transcript metadata is unavailable: ${chatId}`);
    }

    const { meta, page } = stored;
    const { messages: _messages, logs: _logs, toolCalls: _toolCalls, ...state } = chat.state;
    return {
      config: chat.config,
      state,
      transcript: createTranscriptFromStoragePage(page, {
        revision: meta.revision,
        totalEntries: meta.entryCount,
      }, shouldIncludeConversationTranscriptLog),
    };
  }

  async getChatSnapshotHeader(
    chatId: string,
  ): Promise<{
    config: ChatSnapshot["config"];
    state: ChatSnapshot["state"];
    transcriptMeta: { revision: string; entryCount: number };
  } | null> {
    const chat = await loadChatMetadata(chatId);
    if (!chat) {
      return null;
    }

    const transcriptMeta = await getChatTranscriptMeta(chatId);
    if (!transcriptMeta) {
      throw new Error(`Chat transcript metadata is unavailable: ${chatId}`);
    }

    const { messages: _messages, logs: _logs, toolCalls: _toolCalls, ...state } = chat.state;
    return {
      config: chat.config,
      state,
      transcriptMeta,
    };
  }

  async getChatToolCall(chatId: string, toolCallId: string): Promise<ToolCallRecord | null> {
    if (!await this.getChatSnapshotHeader(chatId)) return null;
    return getChatToolCallFromTranscript(chatId, toolCallId);
  }

  async getChatTranscriptExportMeta(
    chatId: string,
  ): Promise<{ revision: string; entryCount: number } | null> {
    if (!await this.getChatSummary(chatId)) {
      return null;
    }
    return getChatTranscriptMeta(chatId);
  }

  async *iterateChatTranscriptEntries(
    chatId: string,
    options: { fileAttachmentsOnly?: boolean } = {},
  ): AsyncIterable<ChatTranscriptStorageEntry> {
    if (!await this.getChatSummary(chatId)) {
      return;
    }
    let after: TranscriptStorageCursor | undefined;
    while (true) {
      const page = await listChatTranscriptEntriesAfter(chatId, {
        ...(after ? { after } : {}),
        limit: CHAT_TRANSCRIPT_EXPORT_PAGE_SIZE,
        includeToolPayload: !options.fileAttachmentsOnly,
        fileAttachmentsOnly: options.fileAttachmentsOnly,
      });
      if (page.invalidEntryCount > 0) {
        throw new Error(
          `The persisted chat transcript contains ${String(page.invalidEntryCount)} unreadable entries.`,
        );
      }
      while (page.entries.length > 0) {
        yield page.entries.shift()!;
      }
      if (!page.nextCursor) {
        return;
      }
      after = page.nextCursor;
    }
  }

  async getChatSummaries(): Promise<Chat[]> {
    return (await listChatSummaries()).filter(isStandaloneChat);
  }

  async getChatsByWorkspace(workspaceId: string): Promise<Chat[]> {
    return (await listChatsByWorkspace(workspaceId)).filter(isStandaloneChat);
  }

  async getChatSummariesByWorkspace(workspaceId: string): Promise<Chat[]> {
    return (await listChatSummariesByWorkspace(workspaceId)).filter(isStandaloneChat);
  }

  async getWorkspace(workspaceId: string): Promise<Workspace | null> {
    return getWorkspace(workspaceId);
  }

  async touchWorkspace(workspaceId: string): Promise<void> {
    await touchWorkspace(workspaceId);
  }

  async getWorkspaceChatNameStats(
    workspaceId: string,
    namePrefixes: readonly string[],
  ): Promise<{ standaloneChatCount: number; maxGeneratedSuffix: number }> {
    return getWorkspaceChatNameStats(workspaceId, namePrefixes);
  }

  async getMostRecentWorkspaceChatModel(
    workspaceId: string,
    options?: { adapter?: import("@/shared/harness-events").HarnessAdapter; includeLegacyDefault?: boolean },
  ): Promise<RecentWorkspaceChatModel | null> {
    return getMostRecentWorkspaceChatModel(workspaceId, options);
  }

  async getMostRecentExecutionHostChatModel(
    targetKey: string,
  ): Promise<RecentExecutionHostChatModel | null> {
    return getMostRecentExecutionHostChatModel(targetKey);
  }

  async saveNewChat(chat: Chat, agentBundle?: import("@/shared/agent-profile").ChatAgentBundle): Promise<void> {
    await saveChat(chat, agentBundle ? { agentBundle } : undefined);
  }

  async updateConfig(
    chatId: string,
    config: ChatConfig,
    options?: { expectedName?: string },
  ): Promise<Chat | null> {
    return this.mutations.run(chatId, async () => {
      const saved = await updateChatConfig(chatId, config, options);
      if (!saved) {
        return null;
      }
      return this.getChat(chatId);
    });
  }

  updateState(
    chat: Chat,
    state: ChatState,
    options: {
      transcriptChanges?: TranscriptChangeSet;
      expectedStatus?: ChatStatus;
      streaming?: boolean;
      completedTurn?: boolean;
      refreshPullRequests?: ChatPullRequestRefreshTrigger;
      statusChangedAt?: string | null;
    } = {},
  ): Promise<Chat> {
    return this.mutations.run(chat.config.id, () => this.persistState(chat, state, options));
  }

  schedulePullRequestRefresh(
    chat: Chat,
    options: { immediate?: boolean; requestedAt?: number; ifUnresolvedSince?: number } = { immediate: true },
  ): void {
    void new ChatDirectoryService(this).refreshPullRequests(chat, options).catch((error: unknown) => {
      log.warn("Could not schedule the pull request refresh", {
        chatId: chat.config.id, errorType: error instanceof Error ? error.name : "unknown",
      });
    });
  }

  mutateState(
    chatId: string,
    update: (current: Chat) => ChatState | undefined,
    options: {
      statusChangedAt?: string | null;
      revertAttachmentBlobs?: (nextState: ChatState, current: Chat) => {
        blobIds: readonly string[];
        expiresAt: string;
      } | undefined;
    } = {},
  ): Promise<Chat> {
    return this.mutations.run(chatId, async () => {
      const current = await this.getChat(chatId);
      if (!current) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      // Keep the mutation synchronous so provider I/O never holds the state queue.
      const state = update(current);
      if (!state) return current;
      const revertAttachmentBlobs = options.revertAttachmentBlobs?.(state, current);
      return await this.persistState(current, state, {
        statusChangedAt: options.statusChangedAt,
        revertAttachmentBlobs,
      });
    });
  }

  mutateMetadata(
    chatId: string,
    update: (current: ChatMetadata) => ChatMetadataState | undefined,
  ): Promise<ChatMetadata> {
    return this.mutations.run(chatId, async () => {
      const current = await this.getChatSummary(chatId);
      if (!current) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      const state = update(current);
      if (!state) return current;
      const questionsChanged = state.harness?.questions !== current.state.harness?.questions
        || state.harness?.inputs !== current.state.harness?.inputs && Boolean(state.harness?.questions?.length);
      // Question projections need the existing message bodies, unlike other metadata.
      const transcript = questionsChanged ? await this.getChat(chatId) : current;
      if (!transcript) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      const previous = {
        ...current,
        state: {
          ...current.state,
          messages: transcript.state.messages,
          logs: transcript.state.logs,
          toolCalls: transcript.state.toolCalls,
        },
      };
      return this.persistState(previous, {
        ...state,
        messages: previous.state.messages,
        logs: previous.state.logs,
        toolCalls: previous.state.toolCalls,
      });
    });
  }

  private async persistState(
    chat: Chat,
    state: ChatState,
    options: {
      transcriptChanges?: TranscriptChangeSet;
      expectedStatus?: ChatStatus;
      streaming?: boolean;
      completedTurn?: boolean;
      refreshPullRequests?: ChatPullRequestRefreshTrigger;
      statusChangedAt?: string | null;
      revertAttachmentBlobs?: {
        blobIds: readonly string[];
        expiresAt: string;
      };
    } = {},
  ): Promise<Chat> {
    const unchangedCollections = state.messages === chat.state.messages
      && state.logs === chat.state.logs && state.toolCalls === chat.state.toolCalls;
    if (state.harness?.inputs !== chat.state.harness?.inputs) {
      state = {
        ...state,
        harness: reconcileQuestionAnswerAdmissions(state.harness, state.queuedMessages?.map((message) => message.id) ?? []),
      };
    }
    const questionMessages = state.harness?.questions !== chat.state.harness?.questions
      ? await projectChatQuestionMessages({
          messages: state.messages,
          requests: state.harness?.questions,
          getMessage: (id) => this.getChatMessage(chat.config.id, id),
        })
      : [];
    if (questionMessages.length) {
      const updates = new Map(questionMessages.map((message) => [message.id, message]));
      state = {
        ...state,
        messages: state.messages.map((message) => {
          const updated = updates.get(message.id);
          updates.delete(message.id);
          return updated ?? message;
        }).concat([...updates.values()]),
      };
    }
    const questionUpserts = questionMessages.map((message) => ({
      id: message.id, kind: "message" as const, timestamp: message.timestamp, payload: message,
    }));
    const transcriptChanges = options.transcriptChanges
      ? {
          ...options.transcriptChanges,
          upserts: [...options.transcriptChanges.upserts, ...questionUpserts],
          entryCount: state.messages.length + state.logs.length + state.toolCalls.length,
        }
      : unchangedCollections ? createTranscriptChangeSet(state, questionUpserts) : undefined;
    const previous = options.streaming ? null : await this.getChatSummary(chat.config.id);
    if (!options.streaming && !previous) {
      throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
    }
    const saved = options.streaming
      ? await updateChatStreamState(chat.config.id, state.lastActivityAt, {
        transcriptChanges,
        expectedStatus: options.expectedStatus,
      })
      : await updateChatState(chat.config.id, state, {
        previousState: chat.state,
        transcriptChanges,
        expectedStatus: options.expectedStatus,
        statusChangedAt: options.statusChangedAt,
        revertAttachmentBlobs: options.revertAttachmentBlobs,
      });
    if (!saved) {
      if (options.expectedStatus !== undefined) {
        const latest = await this.getChat(chat.config.id);
        if (latest && latest.state.status !== options.expectedStatus) {
          throw new ChatBusyError("Chat changed while marking it as done");
        }
      }
      throw new Error(`Failed to persist chat state for ${chat.config.id}`);
    }

    const updated: Chat = {
      config: saved.chat.config,
      state: {
        ...saved.chat.state,
        messages: state.messages,
        logs: state.logs,
        toolCalls: state.toolCalls,
      },
    };
    if (previous) {
      for (const request of updated.state.harness?.questions ?? []) {
        if (request.status === "pending"
          && !previous.state.harness?.questions?.some((existing) => existing.requestId === request.requestId)) {
          const secret = request.secretIdentifier !== undefined;
          agentNotificationService.notify(secret ? "secret" : "question", {
            kind: "Chat", id: updated.config.id,
            context: secret
              ? request.questions.map((question) => `${question.header}: ${question.question}`).join("\n\n")
              : formatHarnessQuestions(request.questions),
          });
        }
      }
      for (const request of updated.state.pendingPermissionRequests ?? []) {
        if (request.status === "pending"
          && !previous.state.pendingPermissionRequests?.some((existing) => existing.requestId === request.requestId)) {
          agentNotificationService.notify("approval", {
            kind: "Chat", id: updated.config.id,
          });
        }
      }
    }
    if (chat.config.scope === "workspace" && saved.previousStatus !== updated.state.status) {
      if (updated.state.status === "failed") agentNotificationService.notify("error", { kind: "Chat", id: updated.config.id });
      if (options.completedTurn && updated.state.status === "idle"
        && !updated.state.interruptRequested
        && !updated.state.harness?.questions?.some(isQuestionOpen)
        && !updated.state.pendingPermissionRequests?.some((request) => request.status === "pending")) {
        agentNotificationService.notify("completed", { kind: "Chat", id: updated.config.id });
      }
    }
    if (saved.previousStatus !== updated.state.status) {
      const statusTimestamp = state.lastActivityAt ?? createTimestamp();
      this.emitter.emit({
        type: "chat.status",
        chatId: chat.config.id,
        scope: chat.config.scope,
        status: updated.state.status,
        revision: updated.state.revision,
        timestamp: statusTimestamp,
      });
      this.emitParentSubagentChanged(updated, statusTimestamp);
    }
    const refreshPullRequests = options.refreshPullRequests ?? options.completedTurn;
    if (refreshPullRequests) {
      this.schedulePullRequestRefresh(
        updated,
        typeof refreshPullRequests === "object" ? refreshPullRequests : { immediate: true },
      );
    }
    for (const message of questionMessages) {
      this.emitter.emit({
        type: "chat.message", chatId: chat.config.id, scope: chat.config.scope,
        message, timestamp: state.lastActivityAt ?? createTimestamp(),
      });
    }
    return updated;
  }

  async updateStartupStage(
    chat: Chat,
    startupStage: ChatStartupStage | undefined,
    options: { expectedStatus?: ChatStatus } = {},
  ): Promise<Chat> {
    let current = chat;
    if (options.expectedStatus !== undefined) {
      const latest = await this.getChat(chat.config.id);
      if (!latest) {
        throw new Error(`Chat not found: ${chat.config.id}`);
      }
      if (latest.state.status !== options.expectedStatus) {
        throw new ChatBusyError("Chat changed while updating startup stage");
      }
      current = latest;
    }
    if (current.state.startupStage === startupStage) {
      return current;
    }

    const updated = await this.updateState(current, {
      ...current.state,
      startupStage,
      lastActivityAt: hasRemoteChatContinuity(current) ? current.state.lastActivityAt : createTimestamp(),
    }, options);
    this.emitChatUpdated(updated);
    return updated;
  }

  async markChatError(
    chat: Chat,
    message: string,
    code?: string,
    details?: Readonly<Record<string, unknown>>,
    options?: MarkChatErrorOptions,
  ): Promise<Chat> {
    const now = createTimestamp();
    const rawLimit = readProviderLimit(code, details);
    const commitMessage = !rawLimit ? options?.commitMessage : undefined;

    const updated = await this.mutations.run(chat.config.id, async () => {
      const current = await this.getChat(chat.config.id) ?? chat;
      const nowMs = Date.now();
      const modelId = current.config.model.modelID;
      const subscriptionLimits = options?.subscriptionLimits ?? current.state.usage?.subscriptionLimits;
      const resolvedRetryAt = rawLimit
        ? resolveProviderLimitRetryAt(rawLimit, subscriptionLimits, nowMs, modelId)
        : undefined;
      const limit = rawLimit
        ? { ...rawLimit, ...(resolvedRetryAt ? { retryAt: resolvedRetryAt } : {}) }
        : undefined;
      const previous = current.state.harness?.providerLimit;
      const attemptingContinuation = previous?.continuation?.status === "attempting" ? previous.continuation : undefined;
      const standaloneBlocked = Boolean(limit && isStandaloneChat(current));
      const restoreDone = standaloneBlocked && (
        options?.blockedStatus === "done"
        || (current.state.status === "reconnecting" && previous?.restoreStatus === "done")
      );
      let nextContinuation: typeof attemptingContinuation;
      let prunedInputsForContinuation: ReturnType<typeof pruneSupersededOrphanedInputReceipts> | undefined;
      if (limit && attemptingContinuation) {
        if (current.config.autoContinueOnProviderLimit !== true) {
          nextContinuation = undefined;
        } else if (limit.kind === "billing") {
          nextContinuation = {
            ...attemptingContinuation,
            status: "paused",
            nextAttemptAt: undefined,
            reason: "Billing requires your attention.",
          };
        } else if (attemptingContinuation.attempts >= MAX_PROVIDER_CONTINUATION_ATTEMPTS) {
          nextContinuation = {
            ...attemptingContinuation,
            status: "paused",
            nextAttemptAt: undefined,
            reason: "Automatic continuation stopped after 12 attempts.",
          };
        } else {
          const nextAttemptAt = nextProviderContinuationAt(limit, subscriptionLimits, nowMs, {
            afterRejection: true,
            modelId,
          });
          nextContinuation = nextAttemptAt
            ? {
                ...attemptingContinuation,
                status: "scheduled",
                nextAttemptAt,
                reason: undefined,
              }
            : {
                ...attemptingContinuation,
                status: "paused",
                nextAttemptAt: undefined,
                reason: "Quota is still unavailable and the provider did not report a future reset time. Continue manually.",
              };
        }
      } else if (
        limit
        && standaloneBlocked
        && !restoreDone
        && current.config.autoContinueOnProviderLimit === true
        && limit.kind !== "billing"
      ) {
        const actor = getCollaborationActor();
        const binding = current.state.session?.binding;
        const pruned = pruneSupersededOrphanedInputReceipts(current.state);
        const candidateInputs = pruned.removed ? pruned.inputs : current.state.harness?.inputs;
        const eligible = Boolean(binding && actor)
          && current.state.harness?.integrity !== "invalid"
          && !candidateInputs?.some((receipt) =>
            receipt.admission.status === "unknown" || receipt.admission.status === "accepted")
          && !current.state.harness?.questions?.some(isQuestionOpen)
          && !current.state.pendingPermissionRequests?.some((request) => request.status === "pending")
          && !(current.state.harness?.historyRecovery
            && current.state.harness.historyRecovery.status !== "complete");
        if (eligible) {
          const nextAttemptAt = nextProviderContinuationAt(limit, subscriptionLimits, nowMs, { modelId });
          if (nextAttemptAt) {
            if (pruned.removed) prunedInputsForContinuation = pruned;
            nextContinuation = {
              status: "scheduled",
              attempts: 0,
              nextAttemptAt,
              conversation: binding!,
              model: { ...current.config.model },
              actor: actor!,
            };
          } else {
            nextContinuation = {
              status: "paused",
              attempts: 0,
              conversation: binding!,
              model: { ...current.config.model },
              actor: actor!,
              reason: "Automatic continuation requires quota reset or availability info from the provider. Continue manually.",
            };
          }
        }
      }

      const blockedStatus = standaloneBlocked ? (restoreDone ? "done" : (options?.blockedStatus ?? "blocked")) : "failed";
      const completedAt = restoreDone
        ? (options?.blockedCompletedAt ?? current.state.completedAt ?? now)
        : now;
      const rollbackMessageId = standaloneBlocked ? options?.rollbackMessageId : undefined;
      const nextMessages = rollbackMessageId
        ? current.state.messages.filter((entry) => entry.id !== rollbackMessageId)
        : commitMessage
          ? (current.state.messages.some((entry) => entry.id === commitMessage.id)
              ? current.state.messages.map((entry) => entry.id === commitMessage.id ? commitMessage : entry)
              : [...current.state.messages, commitMessage])
          : current.state.messages;
      const nextQueuedMessages = standaloneBlocked && options?.requeueMessages?.length
        ? prependQueuedMessages(current.state.queuedMessages, options.requeueMessages)
        : current.state.queuedMessages;
      const requeuedSubmissionIds = standaloneBlocked && options?.requeueMessages?.length
        ? options.requeueMessages.map((entry) => entry.submissionId)
        : undefined;
      const acceptedSubmissionIds = retainAcceptedSubmissionIds(
        current.state.harness?.acceptedSubmissionIds,
        requeuedSubmissionIds,
      );
      const nextState: ChatState = {
        ...current.state,
        messages: nextMessages,
        queuedMessages: nextQueuedMessages,
        status: blockedStatus,
        error: {
          message,
          timestamp: now,
          ...(code ? { code } : {}),
        },
        completedAt,
        harness: {
          ...current.state.harness,
          ...(prunedInputsForContinuation ? { inputs: prunedInputsForContinuation.inputs } : {}),
          ...(acceptedSubmissionIds ? { acceptedSubmissionIds } : {}),
          lastFailure: readHarnessDiagnostic(details) ?? current.state.harness?.lastFailure,
          deferredTurn: undefined,
          providerLimit: limit ? {
            ...limit,
            id: attemptingContinuation ? previous!.id : crypto.randomUUID(),
            ...(restoreDone ? { restoreStatus: "done" as const } : {}),
            ...(nextContinuation ? { continuation: nextContinuation } : {}),
          } : undefined,
          activeTurnAttachmentBytes: 0,
          questions: closeOpenQuestions(current.state.harness?.questions, "expired"),
        },
        startupStage: undefined,
        pendingPermissionRequests: (current.state.pendingPermissionRequests ?? []).map((request) =>
          request.status === "pending"
            ? {
                ...request,
                status: "cancelled",
                resolvedAt: now,
                error: message,
              }
            : request
        ),
        activeMessageId: undefined,
        interruptRequested: false,
        lastActivityAt: now,
      };
      const transcriptChanges = rollbackMessageId
        ? createTranscriptChangeSet(nextState, [], [{ id: rollbackMessageId, kind: "message" }])
        : commitMessage
          ? createTranscriptChangeSet(nextState, [{
              id: commitMessage.id,
              kind: "message",
              timestamp: commitMessage.timestamp,
              payload: commitMessage,
            }])
          : undefined;

      return this.persistState(current, nextState, {
        ...(transcriptChanges ? { transcriptChanges } : {}),
        ...(blockedStatus === "done" ? { statusChangedAt: null } : {}),
      });
    });

    if (commitMessage) {
      this.emitter.emit({
        type: "chat.message",
        chatId: updated.config.id,
        scope: updated.config.scope,
        message: updated.state.messages.find((entry) => entry.id === commitMessage.id) ?? commitMessage,
        timestamp: commitMessage.timestamp,
      });
    }
    this.emitter.emit({
      type: "chat.error",
      chatId: updated.config.id,
      scope: updated.config.scope,
      message,
      ...(code ? { code } : {}),
      timestamp: now,
    });
    this.emitChatUpdated(updated);
    return updated;
  }

  async deletePersistedChat(chatId: string): Promise<boolean> {
    return deleteChat(chatId);
  }

  private emitParentSubagentChanged(chat: Pick<ChatMetadata, "config">, timestamp: string): void {
    const directParentId = chat.config.parentChatId;
    if (!directParentId) {
      return;
    }
    subagentEventEmitter.emit({
      type: "subagent.changed",
      chatId: directParentId,
      timestamp,
    });
    void listAncestorChatIds(directParentId)
      .then((ancestors) => {
        for (const ancestorId of ancestors) {
          subagentEventEmitter.emit({
            type: "subagent.changed",
            chatId: ancestorId,
            timestamp,
          });
        }
      })
      .catch(() => {
        // Parent may already be deleted or outside the current user context.
      });
  }

  async getChildChatSummaries(parentChatId: string): Promise<Chat[]> {
    return listChildChatSummaries(parentChatId);
  }

  emitChatCreated(chat: Chat, timestamp: string): void {
    this.emitter.emit({
      type: "chat.created",
      chatId: chat.config.id,
      config: chat.config,
      timestamp,
    });
    this.emitParentSubagentChanged(chat, timestamp);
  }

  emitChatUpdated(chat: ChatMetadata, timestamp?: string): void {
    const eventTimestamp = timestamp ?? chat.state.lastActivityAt ?? createTimestamp();
    this.emitter.emit({
      type: "chat.updated",
      chatId: chat.config.id,
      chat,
      timestamp: eventTimestamp,
    });
    this.emitParentSubagentChanged(chat, eventTimestamp);
  }

  emitChatDeleted(chat: Chat, timestamp: string): void {
    this.emitter.emit({
      type: "chat.deleted",
      chatId: chat.config.id,
      workspaceId: chat.config.workspaceId,
      scope: chat.config.scope,
      timestamp,
    });
    this.emitParentSubagentChanged(chat, timestamp);
  }

  emit(event: ChatEvent): void {
    this.emitter.emit(event);
  }
}
