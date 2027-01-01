import { createLogger } from "@pablozaiden/webapp/server";
import type { Chat } from "@/shared/chat";
import { getChatWorkspaceId, isStandaloneChat, isWorkspaceChat } from "@/shared/chat";
import { executionHostBindingsEqual } from "@/shared/execution-host";
import { isQuestionOpen } from "@/shared/harness-questions";
import {
  canAutoContinueProviderLimit,
  isChatProviderLimitBlocked,
  MAX_PROVIDER_CONTINUATION_ATTEMPTS,
  nextProviderContinuationAt,
  readProviderLimit,
  readSubscriptionLimitRecovery,
  resolveProviderLimitRetryAt,
} from "@/shared/provider-limit";
import type { ChatProviderLimit, ProviderContinuation } from "@/shared/provider-limit";
import { createTimestamp } from "@/shared/events";
import { isDomainError } from "../domain/domain-error";
import { HarnessError } from "../backends/harness-errors";
import { requireMatchingHarnessBindings } from "../backends/harness-binding";
import { requireCollaborationActor, requireCurrentUserId, runWithCollaborationActor } from "../context/user-context";
import { withWorkspaceAccess } from "./collaboration-authority";
import type { ChatConversationPort, ChatSessionPort, ChatStatePort } from "./chat-service-contracts";
import { pruneSupersededOrphanedInputReceipts } from "./harness-input-ledger";
import { selectQueuedMessageBatch } from "./chat-queued-messages";

const log = createLogger("chat-provider-limit-service");
const CONTINUE_MESSAGE = "Continue the interrupted task from the current conversation and project state. Check what has already completed before taking further actions; do not blindly repeat earlier operations.";
const MISSING_QUOTA_INFO_REASON = "Automatic continuation requires quota reset or availability info from the provider. Continue manually.";

export class ChatProviderLimitService {
  constructor(private readonly dependencies: {
    state: ChatStatePort;
    session: ChatSessionPort;
    conversation: Pick<ChatConversationPort, "dispatchMessage">;
  }) {}

  async syncForPreference(chatId: string, enabled: boolean): Promise<Chat | null> {
    let chat = await this.dependencies.state.getChat(chatId);
    if (!chat || !isStandaloneChat(chat)) return chat;
    const limit = chat.state.harness?.providerLimit;
    if (!enabled) {
      if (!limit?.continuation) return chat;
      try {
        return await this.update(chatId, limit.id, (current) => ({ ...current, continuation: undefined }));
      } catch (error) {
        if (error instanceof HarnessError) return this.dependencies.state.getChat(chatId);
        throw error;
      }
    }
    if (
      chat.state.status !== "blocked"
      || !isChatProviderLimitBlocked(chat.state)
      || !limit
      || limit.kind === "billing"
      || limit.continuation?.status === "scheduled"
      || limit.continuation?.status === "attempting"
    ) {
      return chat;
    }
    chat = await this.pruneSupersededInputs(chat);
    try {
      this.assertBlocked(chat);
    } catch (error) {
      if (error instanceof HarnessError) return chat;
      throw error;
    }
    const activeLimit = chat.state.harness!.providerLimit!;
    const modelId = chat.config.model.modelID;
    let subscriptionLimits = chat.state.usage?.subscriptionLimits;
    if (!canAutoContinueProviderLimit(activeLimit, subscriptionLimits, Date.now(), modelId)) {
      subscriptionLimits = await this.dependencies.session.refreshUsage(chatId, { forceRefreshLimits: true });
    }
    const latest = await this.dependencies.state.getChat(chatId);
    if (
      !latest
      || latest.config.autoContinueOnProviderLimit !== true
      || latest.state.harness?.providerLimit?.id !== activeLimit.id
    ) {
      return latest;
    }
    try {
      this.assertBlocked(latest);
    } catch (error) {
      if (error instanceof HarnessError) return latest;
      throw error;
    }
    const nowMs = Date.now();
    const latestLimit = latest.state.harness!.providerLimit!;
    const resolvedRetryAt = resolveProviderLimitRetryAt(latestLimit, subscriptionLimits, nowMs, modelId);
    const nextAttemptAt = nextProviderContinuationAt(latestLimit, subscriptionLimits, nowMs, { modelId });
    const baseContinuation = {
      attempts: 0,
      conversation: latest.state.session!.binding!,
      model: { ...latest.config.model },
      actor: requireCollaborationActor(),
    };
    try {
      return await this.update(chatId, latestLimit.id, (current) => ({
        ...current,
        ...(resolvedRetryAt ? { retryAt: resolvedRetryAt } : {}),
        continuation: nextAttemptAt
          ? { ...baseContinuation, status: "scheduled", nextAttemptAt }
          : { ...baseContinuation, status: "paused", reason: MISSING_QUOTA_INFO_REASON },
      }));
    } catch (error) {
      if (error instanceof HarnessError) return this.dependencies.state.getChat(chatId);
      throw error;
    }
  }

  async recover(chatId: string, action: "continue" | "schedule" | "cancel"): Promise<Chat> {
    let chat = await this.requireChat(chatId);
    if (action === "cancel") {
      const limit = chat.state.harness?.providerLimit;
      const cancelled = limit
        ? await this.update(chatId, limit.id, (current) => ({ ...current, continuation: undefined }))
        : chat;
      return this.syncAutoContinuePreference(cancelled, false);
    }
    chat = await this.pruneSupersededInputs(chat);
    this.assertBlocked(chat);
    const limit = chat.state.harness!.providerLimit!;
    if (action === "continue") {
      const current = await this.update(chatId, limit.id, (value) => ({ ...value, continuation: undefined }));
      return this.execute(current);
    }
    if (limit.kind === "billing") {
      throw new HarnessError("harness_unsupported_feature", "Resolve the billing issue before continuing.");
    }
    if (limit.continuation?.status === "scheduled" || limit.continuation?.status === "attempting") {
      return this.syncAutoContinuePreference(chat, true);
    }
    const modelId = chat.config.model.modelID;
    let subscriptionLimits = chat.state.usage?.subscriptionLimits;
    if (!canAutoContinueProviderLimit(limit, subscriptionLimits, Date.now(), modelId)) {
      subscriptionLimits = await this.dependencies.session.refreshUsage(chatId, { forceRefreshLimits: true });
    }
    const nowMs = Date.now();
    const resolvedRetryAt = resolveProviderLimitRetryAt(limit, subscriptionLimits, nowMs, modelId);
    const nextAttemptAt = nextProviderContinuationAt(limit, subscriptionLimits, nowMs, { modelId });
    if (!nextAttemptAt) {
      throw new HarnessError("harness_unsupported_feature", MISSING_QUOTA_INFO_REASON);
    }
    const scheduled = await this.update(chatId, limit.id, (current) => ({
      ...current,
      ...(resolvedRetryAt ? { retryAt: resolvedRetryAt } : {}),
      continuation: {
        status: "scheduled", attempts: 0,
        nextAttemptAt,
        conversation: chat.state.session!.binding!,
        model: { ...chat.config.model },
        actor: requireCollaborationActor(),
      },
    }));
    return this.syncAutoContinuePreference(scheduled, true);
  }

  async attempt(chatId: string, interruptionId: string, recovering = false): Promise<Chat | null> {
    const chat = await this.dependencies.state.getChat(chatId);
    const limit = chat?.state.harness?.providerLimit;
    const continuation = limit?.continuation;
    if (!chat || limit?.id !== interruptionId || !continuation) return chat;
    const cancelledBeforeStart = await this.cancelIfDisabled(chat, interruptionId);
    if (cancelledBeforeStart) return cancelledBeforeStart;
    if (recovering && continuation.status === "attempting") {
      return this.pause(chatId, interruptionId, "Continuation was interrupted. Check its delivery before continuing manually.");
    }
    if (continuation.status !== "scheduled" || !continuation.nextAttemptAt
      || Date.parse(continuation.nextAttemptAt) > Date.now()) return chat;
    try {
      return await runWithCollaborationActor(continuation.actor, async () => {
        const execute = async () => {
          let currentChat = await this.pruneSupersededInputs(chat);
          const cancelledAfterPrune = await this.cancelIfDisabled(currentChat, interruptionId);
          if (cancelledAfterPrune) return cancelledAfterPrune;
          this.assertBlocked(currentChat);
          await this.assertTarget(currentChat, continuation);
          if (continuation.attempts >= MAX_PROVIDER_CONTINUATION_ATTEMPTS) {
            throw new HarnessError("harness_unsupported_feature", "Automatic continuation stopped after 12 attempts.");
          }
          const originalBinding = currentChat.state.session!.binding!;
          currentChat = await this.dependencies.session.reconnectSession(currentChat);
          if (currentChat.state.harness?.providerLimit?.id !== interruptionId) {
            throw new HarnessError("harness_session_busy", "The chat changed before continuation.");
          }
          const cancelledAfterReconnect = await this.cancelIfDisabled(currentChat, interruptionId);
          if (cancelledAfterReconnect) return cancelledAfterReconnect;
          this.assertBlocked(currentChat);
          requireMatchingHarnessBindings(currentChat.state.session!.binding!, originalBinding);
          await this.assertTarget(currentChat, continuation);
          if (currentChat.state.harness.providerLimit.continuation?.status !== "scheduled") {
            throw new HarnessError("harness_session_busy", "Automatic continuation was cancelled.");
          }

          const liveLimits = await this.dependencies.session.refreshUsage(chatId, { forceRefreshLimits: true });
          const nowMs = Date.now();
          const modelId = currentChat.config.model.modelID;
          const currentLimit = currentChat.state.harness.providerLimit;
          const reschedule = (nextAttemptAt: string, resolvedRetryAt?: string) =>
            this.update(chatId, interruptionId, (value, latest) => {
              if (latest.config.autoContinueOnProviderLimit !== true) {
                return { ...value, continuation: undefined };
              }
              return {
                ...value,
                ...(resolvedRetryAt ? { retryAt: resolvedRetryAt } : {}),
                continuation: value.continuation ? {
                  ...value.continuation,
                  status: "scheduled",
                  nextAttemptAt,
                  reason: undefined,
                } : undefined,
              };
            });
          const recovery = readSubscriptionLimitRecovery(liveLimits, nowMs, modelId);
          if (recovery.status === "exhausted") {
            const resolvedRetryAt = resolveProviderLimitRetryAt(currentLimit, liveLimits, nowMs, modelId);
            const nextAttemptAt = nextProviderContinuationAt(currentLimit, liveLimits, nowMs, { modelId })!;
            return reschedule(nextAttemptAt, resolvedRetryAt);
          }
          if (recovery.status === "unknown" && currentLimit.retryAt && Date.parse(currentLimit.retryAt) > nowMs) {
            return reschedule(currentLimit.retryAt);
          }

          const current = await this.update(chatId, interruptionId, (value, latest) => {
            if (latest.config.autoContinueOnProviderLimit !== true) {
              return { ...value, continuation: undefined };
            }
            return {
              ...value,
              continuation: {
                ...continuation, status: "attempting", attempts: continuation.attempts + 1,
                nextAttemptAt: undefined, reason: undefined,
              },
            };
          });
          if (current.config.autoContinueOnProviderLimit !== true
            || current.state.harness?.providerLimit?.continuation?.status !== "attempting") {
            return current;
          }
          return this.execute(current, continuation, { reconnected: true });
        };
        if (isWorkspaceChat(chat)) return withWorkspaceAccess(getChatWorkspaceId(chat), execute);
        if (continuation.actor.kind !== "user" || continuation.actor.userId !== requireCurrentUserId()) {
          throw new HarnessError("harness_session_not_owned", "The chat owner is no longer available.");
        }
        return execute();
      });
    } catch (error) {
      if (isDomainError(error) && readProviderLimit(error.code, error.details)) {
        return this.dependencies.state.getChat(chatId);
      }
      log.warn("Automatic provider continuation paused", { chatId, error: String(error) });
      return this.pause(chatId, interruptionId, error instanceof Error ? error.message : String(error));
    }
  }

  private assertBlocked(chat: Chat): void {
    const harness = chat.state.harness;
    if (!isStandaloneChat(chat) || !isChatProviderLimitBlocked(chat.state) || !harness?.providerLimit) {
      throw new HarnessError("harness_session_busy", "This chat is not blocked by a provider limit.");
    }
    if (!chat.state.session?.binding) {
      throw new HarnessError("harness_session_not_found", "The saved native conversation is unavailable.");
    }
    if (harness.integrity === "invalid"
      || harness.inputs?.some((receipt) =>
        receipt.admission.status === "unknown" || receipt.admission.status === "accepted")
      || harness.questions?.some(isQuestionOpen)
      || chat.state.pendingPermissionRequests?.some((request) => request.status === "pending")
      || (harness.historyRecovery && harness.historyRecovery.status !== "complete")) {
      throw new HarnessError("harness_input_unresolved", "Resolve pending inputs and interactions before continuing.");
    }
  }

  private async assertTarget(chat: Chat, continuation: ProviderContinuation): Promise<void> {
    const binding = chat.state.session?.binding;
    if (!binding) throw new HarnessError("harness_session_not_found", "The saved native conversation is unavailable.");
    requireMatchingHarnessBindings(binding, continuation.conversation);
    const model = chat.config.model;
    if (model.providerID !== continuation.model.providerID || model.modelID !== continuation.model.modelID
      || model.variant !== continuation.model.variant) {
      throw new HarnessError("harness_session_not_owned", "The chat model changed. Continue manually.");
    }
    const currentHost = isWorkspaceChat(chat)
      ? (await this.dependencies.state.getWorkspace(getChatWorkspaceId(chat)))?.executionHostBinding
      : chat.config.source?.kind === "execution_host" ? chat.config.source.executionHost : undefined;
    if (!currentHost || !binding.executionHost || !executionHostBindingsEqual(currentHost, binding.executionHost)) {
      throw new HarnessError("harness_session_not_owned", "The execution host changed. Continue manually.");
    }
    if (await this.dependencies.session.getChatAdapter(chat) !== continuation.conversation.adapter) {
      throw new HarnessError("harness_session_not_owned", "The chat adapter changed. Continue manually.");
    }
  }

  private async execute(
    chat: Chat,
    authorization?: ProviderContinuation,
    options?: { reconnected?: boolean },
  ): Promise<Chat> {
    const interruptionId = chat.state.harness!.providerLimit!.id;
    const originalBinding = chat.state.session!.binding!;
    let current = options?.reconnected ? chat : await this.dependencies.session.reconnectSession(chat);
    if (current.state.harness?.providerLimit?.id !== interruptionId) {
      throw new HarnessError("harness_session_busy", "The chat changed before continuation.");
    }
    this.assertBlocked(current);
    requireMatchingHarnessBindings(current.state.session!.binding!, originalBinding);
    if (authorization) await this.assertTarget(current, authorization);
    const activity = await this.dependencies.session.getActivity(chat.config.id);
    if (activity.observation !== "available" || activity.coverage !== "native" || activity.principalProcessing
      || activity.activities.some((item) =>
        item.kind === "subagent" && !["completed", "failed", "stopped", "idle"].includes(item.status),
      )) {
      throw new HarnessError("harness_session_busy", "Native execution is active or cannot be confirmed inactive. Continue manually after checking Activity.");
    }
    current = await this.requireChat(chat.config.id);
    this.assertBlocked(current);
    if (current.state.harness?.providerLimit?.id !== interruptionId) {
      throw new HarnessError("harness_session_busy", "The chat changed before continuation.");
    }
    if (authorization) {
      const cancelled = await this.cancelIfDisabled(current, interruptionId);
      if (cancelled) return cancelled;
      if (current.state.harness.providerLimit.continuation?.status !== "attempting") {
        throw new HarnessError("harness_session_busy", "Automatic continuation was cancelled.");
      }
      await this.assertTarget(current, authorization);
    }
    let batch = selectQueuedMessageBatch(current);
    while (batch.emptyEntryIds.length > 0) {
      const emptyIds = new Set(batch.emptyEntryIds);
      current = await this.dependencies.state.mutateState(chat.config.id, (latest) => ({
        ...latest.state,
        queuedMessages: latest.state.queuedMessages?.filter((entry) => !emptyIds.has(entry.id)),
        lastActivityAt: createTimestamp(),
      }));
      this.dependencies.state.emitChatUpdated(current);
      batch = selectQueuedMessageBatch(current);
    }
    if (batch.entries.length > 0) {
      const submissionIds = batch.entries
        .map((entry) => entry.submissionId)
        .filter((id): id is string => Boolean(id));
      return this.dependencies.conversation.dispatchMessage(current, {
        message: batch.message,
        attachments: batch.attachments,
        transcriptMessage: batch.entries[0]?.transcriptMessage,
        clientId: batch.entries[0]?.clientId,
        ...(submissionIds.length > 0 ? { submissionIds } : {}),
      }, {
        deferUntilAccepted: true,
        clearQueuedMessageIds: batch.entries.map((entry) => entry.id),
        requeueOnLimit: batch.entries,
      });
    }
    const inputId = `chat-provider-continue-${crypto.randomUUID()}`;
    return this.dependencies.conversation.dispatchMessage(current, {
      message: CONTINUE_MESSAGE, attachments: [],
      transcriptMessage: {
        id: inputId, role: "user", content: CONTINUE_MESSAGE, timestamp: new Date().toISOString(),
      },
    }, {
      deferUntilAccepted: true,
      isProviderContinuation: true,
    });
  }

  private async cancelIfDisabled(chat: Chat, interruptionId: string): Promise<Chat | null> {
    if (chat.config.autoContinueOnProviderLimit === true) return null;
    if (chat.state.harness?.providerLimit?.id !== interruptionId || !chat.state.harness.providerLimit.continuation) {
      return chat;
    }
    try {
      return await this.update(chat.config.id, interruptionId, (limit) => ({
        ...limit,
        continuation: undefined,
      }));
    } catch (error) {
      if (error instanceof HarnessError) return (await this.dependencies.state.getChat(chat.config.id)) ?? chat;
      throw error;
    }
  }

  private async pause(chatId: string, interruptionId: string, reason: string): Promise<Chat | null> {
    const chat = await this.dependencies.state.getChat(chatId);
    if (!chat || chat.state.harness?.providerLimit?.id !== interruptionId) return chat;
    return this.update(chatId, interruptionId, (limit, current) => ({
      ...limit,
      continuation: current.config.autoContinueOnProviderLimit !== true
        ? undefined
        : limit.continuation
          ? { ...limit.continuation, status: "paused", nextAttemptAt: undefined, reason }
          : undefined,
    }));
  }

  private async update(
    chatId: string,
    interruptionId: string,
    update: (limit: ChatProviderLimit, current: Chat) => ChatProviderLimit,
  ): Promise<Chat> {
    const chat = await this.dependencies.state.mutateState(chatId, (current) => {
      const limit = current.state.harness?.providerLimit;
      if (limit?.id !== interruptionId) throw new HarnessError("harness_session_busy", "The provider interruption changed.");
      return { ...current.state, harness: { ...current.state.harness, providerLimit: update(limit, current) } };
    });
    this.dependencies.state.emitChatUpdated(chat);
    return chat;
  }

  private async pruneSupersededInputs(chat: Chat): Promise<Chat> {
    if (!pruneSupersededOrphanedInputReceipts(chat.state).removed) return chat;
    const updated = await this.dependencies.state.mutateState(chat.config.id, (current) => {
      const pruned = pruneSupersededOrphanedInputReceipts(current.state);
      return pruned.removed
        ? { ...current.state, harness: { ...current.state.harness, inputs: pruned.inputs } }
        : undefined;
    });
    this.dependencies.state.emitChatUpdated(updated);
    return updated;
  }

  private async syncAutoContinuePreference(chat: Chat, enabled: boolean): Promise<Chat> {
    if (!isStandaloneChat(chat) || (chat.config.autoContinueOnProviderLimit === true) === enabled) {
      return chat;
    }
    const updated = await this.dependencies.state.updateConfig(chat.config.id, {
      ...chat.config,
      autoContinueOnProviderLimit: enabled,
      updatedAt: createTimestamp(),
    });
    if (!updated) return chat;
    this.dependencies.state.emitChatUpdated(updated, updated.config.updatedAt);
    return updated;
  }

  private async requireChat(chatId: string): Promise<Chat> {
    const chat = await this.dependencies.state.getChat(chatId);
    if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
    return chat;
  }
}
