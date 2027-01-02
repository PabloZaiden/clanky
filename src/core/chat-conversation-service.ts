/**
 * Harness prompt execution and persisted conversation materialization.
 */

import { setImmediate } from "node:timers/promises";
import type {
  Backend,
  PromptInput,
} from "../backends/types";
import type { HarnessEvent as AgentEvent } from "@/shared/harness-events";
import type {
  Chat,
  ChatConfig,
  ChatMetadata,
  ChatPermissionRequest,
  ChatState,
  ChatStatus,
  MessageData,
  PersistedMessage,
  PersistedToolCall,
  ConversationLogEntry,
  TranscriptChangeSet,
} from "@/shared";
import { createTranscriptChangeSet, shouldIncludeConversationTranscriptLog } from "@/shared";
import { retainAcceptedSubmissionIds } from "@/shared/harness-control";
import { attachmentUploadService } from "./attachment-upload-service";
import {
  ChatBusyError,
  getChatWorkspaceId,
  hasActiveChatBackgroundWork,
  isChatBusyStatus,
  isExecutionHostChat,
  isStandaloneChat,
  isWorkspaceChat,
  hasRemoteChatContinuity,
  resolveChatAdapter,
} from "@/shared/chat";
import type { ChatEvent } from "@/shared/events";
import { createTimestamp } from "@/shared/events";
import type { AgentStreamEventResult } from "./agent-stream-controller";
import { chatEventEmitter, SimpleEventEmitter } from "./event-emitter";
import { TranscriptMemoryIndex } from "./transcript-memory-index";
import { StreamVersion } from "./stream-version";
import type { LiveTranscriptState } from "./transcript-stream-projection";
import {
  AgentEventTranscriptInterpreter,
  reconcileHarnessDelta,
  type AgentEventTranscriptBlock,
} from "./agent-event-transcript-interpreter";
import { createLogger } from "@pablozaiden/webapp/server";
import { DEFAULT_CHAT_NAME_TIMEOUT_MS, generateChatName } from "../utils/name-generator";
import { resolveToolCallImagePreview, getImageViewToolPath } from "./tool-call-image-preview";
import { hasToolCallImagePreview, mergeToolCallRecord, upsertToolCallExtra, type ToolCallExtra } from "@/shared/tool-call";
import { isPersistenceError } from "../persistence/errors";
import { saveChatTurnStats, type TurnMeasurement } from "../persistence/chat-turn-stats";
import { isGeneratedChatName } from "./chat-name";
import type {
  ChatDirectoryResolution,
  ChatConversationPort,
  ChatSessionPort,
  ChatStatePort,
  ChatWorktreePort,
  ChatPullRequestRefreshTrigger,
  DispatchMessageOptions,
  MarkChatErrorOptions,
  NormalizedChatMessageInput,
} from "./chat-service-contracts";
import {
  ChatHistoryExportService,
  type ChatHistoryPromptContext,
} from "./chat-history-export-service";
import { buildPromptParts } from "../backends/prompt-parts";
import type { ChatAttachmentService } from "./chat-attachment-service";
import { createChatLatencyTimer } from "./chat-latency-instrumentation";
import { createIdempotentAsyncOperation, withTimeout } from "../utils/async-operation";
import type { QueuedChatMessage } from "@/shared/chat";
import type { HarnessInputAdmission } from "@/shared/harness-control";
import { clearAdmittedAndOrphanedUnknownReceipts, isHarnessInputValidationError, retainHarnessInputReceipt } from "./harness-input-ledger";
import { createTransientHarnessSession, cleanupTransientHarnessSession } from "./harness-session";
import { HarnessError } from "../backends/harness-errors";
import { logHarnessFailure, readHarnessDiagnostic, runHarnessOperation } from "../backends/harness-diagnostics";
import type { HarnessDiagnostic } from "@/shared/harness-diagnostics";
import { harnessActivityService } from "./harness-activity-service";
import { DomainError, isDomainError } from "../domain/domain-error";
import { closeOpenQuestions, formatHarnessQuestions, updateQuestionAnswerStatus } from "@/shared/harness-questions";
import { projectChatQuestionMessages } from "./chat-question-transcript";
import { NativeChatObserver } from "./native-chat-observer";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { requireMatchingHarnessBindings } from "../backends/harness-binding";
import type { CurrentUser } from "@/platform/contracts";
import { captureWorkspaceExecutionContext, requireExecutionOwnerUser, runWithExecutionOwner, runWithWorkspaceExecutionContext, type WorkspaceExecutionContext } from "../context/user-context";
import { ChatDirectoryService } from "./chat-directory-service";
import { INITIAL_PLANNING_GUIDANCE } from "@/shared/prompt-templates";
import { backendManager } from "./backend";
import { isChatProviderLimitBlocked, readProviderLimit } from "@/shared/provider-limit";

const log = createLogger("chat-conversation-service");
const DEFAULT_CHAT_IDLE_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const CHAT_STREAM_STATUS_RELOAD_INTERVAL_MS = 500;
const CHAT_INTERRUPT_ABORT_TIMEOUT_MS = 5_000;
const CHAT_INTERRUPT_TERMINAL_WAIT_TIMEOUT_MS = 3_000;
const CHAT_INTERRUPT_STARTUP_SETTLE_TIMEOUT_MS = 5_000;

interface ActiveTurnState {
  message: MessageData;
  persistedInTranscript: boolean;
  accepted: boolean;
  deferredNamingMessage?: string;
  requeueOnLimit?: QueuedChatMessage[];
  restoreStatusOnLimit?: "done";
  restoreCompletedAtOnLimit?: string;
}

function isTurnProgressEvent(event: AgentEvent): boolean {
  if (event.scope.kind !== "principal") return false;
  switch (event.type) {
    case "message.delta":
      return event.content.length > 0;
    case "message.complete":
      return event.content.length > 0 || Boolean(event.attachments?.length);
    case "reasoning.delta":
      return event.content.length > 0;
    case "tool.start":
    case "tool.complete":
    case "permission.asked":
    case "question.asked":
    case "prompt.complete":
      return true;
    default:
      return false;
  }
}

interface ActiveChatStream {
  owner: CurrentUser;
  execution?: WorkspaceExecutionContext;
  completion: Promise<void>;
  streamState: ChatStreamConsumptionState;
  stopTranscriptSynchronization?: () => void;
  native: {
    observer: NativeChatObserver;
    freshSession: boolean;
    binding: HarnessConversationBinding;
    backend: Backend;
    executing: boolean;
    activeTurn?: ActiveTurnState;
    measurement?: TurnMeasurement;
    historyPromptContext?: ChatHistoryPromptContext;
    completedMessages: Set<string>;
    completedTools: Set<string>;
    pendingMessages: Map<string, AgentEventTranscriptInterpreter>;
    retainedMessages: Map<string, AgentEventTranscriptInterpreter | undefined>;
    unfinishedMessageIds: Set<string>;
    currentMessageId?: string;
    terminalWaiters?: Set<{ resolve: () => void; reject: (error: Error) => void }>;
  };
}

interface StartupOperation {
  controller: AbortController;
  settled: Promise<void>;
  resolveSettled: () => void;
  interrupted: boolean;
}

interface ChatTranscriptMemory {
  version: StreamVersion;
  messages: TranscriptMemoryIndex<PersistedMessage>;
  logs: TranscriptMemoryIndex<ConversationLogEntry>;
  toolCalls: TranscriptMemoryIndex<PersistedToolCall>;
  unpersisted: {
    messages: Set<string>;
    logs: Set<string>;
    toolCalls: Set<string>;
  };
}

function createChatTranscriptMemory(
  state: ChatState,
  maxEntries = Number.POSITIVE_INFINITY,
  previous?: ChatTranscriptMemory,
): ChatTranscriptMemory {
  const messages = state.messages ?? [];
  const logs = (state.logs ?? []).filter(shouldIncludeConversationTranscriptLog);
  const toolCalls = state.toolCalls ?? [];
  const version = new StreamVersion();
  return {
    version,
    messages: new TranscriptMemoryIndex(
      messages,
      maxEntries,
      () => version.advance(),
      previous?.messages.truncated ?? false,
    ),
    logs: new TranscriptMemoryIndex(
      logs,
      maxEntries,
      () => version.advance(),
      previous?.logs.truncated ?? false,
    ),
    toolCalls: new TranscriptMemoryIndex(
      toolCalls,
      maxEntries,
      () => version.advance(),
      previous?.toolCalls.truncated ?? false,
    ),
    unpersisted: {
      messages: new Set(previous?.unpersisted.messages),
      logs: new Set(previous?.unpersisted.logs),
      toolCalls: new Set(previous?.unpersisted.toolCalls),
    },
  };
}

interface ChatStreamConsumptionState {
  chat: Chat;
  transcriptMemory: ChatTranscriptMemory;
  interpreter: AgentEventTranscriptInterpreter;
  lastStatusReloadAt: number;
  completedResponse?: { nativeMessageId: string | null; transcriptMessageId: string };
  deletionCheckpointed?: boolean;
  passiveMessage?: boolean;
  pullRequestRefreshRequestedAt?: number;
  restoredPendingRefresh?: Set<string>;
}

interface ChatPromptStartOptions {
  chat: Chat;
  backend: Backend;
  sessionId: string;
  prompt: PromptInput;
  signal?: AbortSignal;
  answerInputId?: string;
  historyPromptContext?: ChatHistoryPromptContext;
  onAdmitted?: () => Promise<void>;
  inputIds?: readonly string[];
  activeTurn?: ActiveTurnState;
}

export type ChatPermissionHandler = (
  chat: Chat,
  backend: Backend,
  request: ChatPermissionRequest,
) => Promise<Chat>;

export interface ChatConversationServiceDependencies {
  attachments: ChatAttachmentService;
  state: ChatStatePort;
  session: ChatSessionPort;
  worktree: ChatWorktreePort;
  historyExport: ChatHistoryExportService;
  emitter?: SimpleEventEmitter<ChatEvent>;
  scheduleQueuedMessageDrain?: (chatId: string) => void;
  hasSideChatBootstrap?: (chatId: string) => boolean;
  cancelSideChatBootstrap?: (chatId: string) => Promise<void>;
}

export class ChatConversationService implements ChatConversationPort {
  private shuttingDown = false;
  private readonly activeStreams = new Map<string, ActiveChatStream>();
  private readonly startupOperations = new Map<string, StartupOperation>();
  private readonly interruptingChats = new Set<string>();
  private readonly state: ChatStatePort;
  private readonly session: ChatSessionPort;
  private readonly worktree: ChatWorktreePort;
  private readonly historyExport: ChatHistoryExportService;
  private readonly attachments: ChatAttachmentService;
  private readonly emitter: SimpleEventEmitter<ChatEvent>;
  private readonly scheduleQueuedMessageDrain: (chatId: string) => void;
  private readonly hasSideChatBootstrap: (chatId: string) => boolean;
  private readonly cancelSideChatBootstrap: (chatId: string) => Promise<void>;
  private permissionHandler: ChatPermissionHandler | undefined;
  private questionHandler?: (chat: Chat, event: AgentEvent, questionMessageId?: string) => Promise<void>;

  constructor(dependencies: ChatConversationServiceDependencies) {
    this.state = dependencies.state;
    this.session = dependencies.session;
    this.worktree = dependencies.worktree;
    this.historyExport = dependencies.historyExport;
    this.attachments = dependencies.attachments;
    this.emitter = dependencies.emitter ?? chatEventEmitter;
    this.scheduleQueuedMessageDrain = dependencies.scheduleQueuedMessageDrain ?? (() => {});
    this.hasSideChatBootstrap = dependencies.hasSideChatBootstrap ?? (() => false);
    this.cancelSideChatBootstrap = dependencies.cancelSideChatBootstrap ?? (async () => {});
  }

  setPermissionHandler(handler: ChatPermissionHandler): void {
    this.permissionHandler = handler;
  }

  getLiveTranscript(chatId: string): LiveTranscriptState | undefined {
    const memory = this.activeStreams.get(chatId)?.streamState?.transcriptMemory;
    if (!memory) return undefined;
    return {
      messages: [...memory.messages.values],
      logs: [...memory.logs.values],
      toolCalls: [...memory.toolCalls.values],
      position: memory.version.position,
      truncated: {
        messages: memory.messages.truncated,
        logs: memory.logs.truncated,
        toolCalls: memory.toolCalls.truncated,
      },
      unpersisted: {
        messages: new Set(memory.unpersisted.messages),
        logs: new Set(memory.unpersisted.logs),
        toolCalls: new Set(memory.unpersisted.toolCalls),
      },
    };
  }

  withLiveActivity(chat: Chat): Chat {
    const live = this.activeStreams.get(chat.config.id)?.streamState?.chat.state;
    if (!live) return chat;
    return {
      ...chat,
      state: {
        ...chat.state,
        lastActivityAt: live.lastActivityAt,
        lastUserMessageAt: live.lastUserMessageAt,
      },
    };
  }

  setQuestionHandler(handler: (chat: Chat, event: AgentEvent, questionMessageId?: string) => Promise<void>): void {
    this.questionHandler = handler;
  }

  async runStartupOperation<T>(
    chatId: string,
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertRunning();
    if (this.startupOperations.has(chatId)) {
      throw new ChatBusyError();
    }
    const startup = createStartupOperation();
    const abort = () => startup.controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    this.startupOperations.set(chatId, startup);
    try {
      throwIfChatStartupAborted(startup.controller.signal);
      return await operation(startup.controller.signal);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.startupOperations.get(chatId) === startup) {
        this.startupOperations.delete(chatId);
      }
      startup.resolveSettled();
    }
  }

  async dispatchMessage(
    chat: Chat,
    input: NormalizedChatMessageInput,
    options: DispatchMessageOptions = {},
  ): Promise<Chat> {
    this.assertRunning();
    const timer = createChatLatencyTimer();
    this.assertChatIsAvailable(chat);
    if (this.startupOperations.has(chat.config.id)) {
      throw new ChatBusyError();
    }
    const startupOperation = createStartupOperation();
    this.startupOperations.set(chat.config.id, startupOperation);

    const transcriptMessage = input.transcriptMessage;
    const answerInputId = transcriptMessage?.question ? transcriptMessage.id : undefined;
    const answerHarness = answerInputId ? {
      ...chat.state.harness,
      inputs: chat.state.harness?.inputs?.filter(
        (receipt) => receipt.admission.inputId !== answerInputId || receipt.admission.status !== "rejected",
      ),
    } : chat.state.harness;
    let historyPromptContext: ChatHistoryPromptContext | null = null;
    let historyPromptTransferred = false;
    let promptAttempted = false;
    const deferUntilAccepted = Boolean(options.deferUntilAccepted) && !answerInputId;
    const messageSubmissionIds = input.submissionIds?.length
      ? input.submissionIds
      : input.submissionId
        ? [input.submissionId]
        : undefined;
    const baseUserMessage: MessageData = (transcriptMessage && chat.state.messages.find(
      (message) => message.id === transcriptMessage.id,
    )) ?? transcriptMessage ?? {
      id: options.clearQueuedMessageIds?.length
        ? `chat-user-${new Bun.CryptoHasher("sha256").update(JSON.stringify(options.clearQueuedMessageIds)).digest("hex")}`
        : `chat-user-${crypto.randomUUID()}`,
      role: "user",
      content: input.message,
      attachments: input.attachments.length > 0 ? input.attachments : undefined,
      timestamp: createTimestamp(),
    };
    const mergedSubmissionIds = messageSubmissionIds?.length
      ? Array.from(new Set([...(baseUserMessage.submissionIds ?? []), ...messageSubmissionIds]))
      : baseUserMessage.submissionIds;
    let userMessage: MessageData = mergedSubmissionIds?.length
      ? { ...baseUserMessage, submissionIds: mergedSubmissionIds }
      : baseUserMessage;
    const requeueOnLimit: QueuedChatMessage[] | undefined = options.requeueOnLimit?.length
      ? [...options.requeueOnLimit]
      : !answerInputId && !options.isProviderContinuation
        ? [{
            id: userMessage.id,
            content: input.message,
            ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
            createdAt: userMessage.timestamp,
            ...(input.clientId ? { clientId: input.clientId } : {}),
            ...(input.submissionId ? { submissionId: input.submissionId } : {}),
          }]
        : undefined;
    const restoreStatusOnLimit = chat.state.status === "done" ? "done" as const : undefined;
    const restoreCompletedAtOnLimit = restoreStatusOnLimit ? chat.state.completedAt : undefined;
    const namingMessage = options.isProviderContinuation ? "" : (transcriptMessage?.content ?? input.message).trim();
    const activeTurn: ActiveTurnState = {
      message: userMessage,
      persistedInTranscript: false,
      accepted: false,
      deferredNamingMessage: deferUntilAccepted ? namingMessage : undefined,
      requeueOnLimit,
      restoreStatusOnLimit,
      restoreCompletedAtOnLimit,
    };

    try {
      const historyRecovery = chat.state.harness?.historyRecovery;
      if (historyRecovery) {
        historyPromptContext = await this.historyExport.prepareForPrompt(
          chat,
          historyRecovery,
          {
            signal: startupOperation.controller.signal,
          },
        );
        chat = await this.state.getChat(chat.config.id) ?? chat;
      }

      const startupStage = isExecutionHostChat(chat)
        || (!options.syncBaseBranchBeforeFirstDraft && this.worktree.hasEstablishedWorkspaceContext(chat))
        ? "connecting_provider" as const
        : "preparing_workspace" as const;
      const deferQueuedMessage = !transcriptMessage && Boolean(options.clearQueuedMessageIds?.length);
      const deferInitialAppend = deferQueuedMessage || deferUntilAccepted;
      const startingHarness = answerInputId
        ? updateQuestionAnswerStatus(answerHarness, answerInputId, "submitting")
        : chat.state.harness;
      const startingAcceptedSubmissionIds = !deferInitialAppend
        ? retainAcceptedSubmissionIds(
            startingHarness?.acceptedSubmissionIds,
            mergedSubmissionIds,
          )
        : startingHarness?.acceptedSubmissionIds;
      const startingState: ChatState = {
        ...chat.state,
        status: "starting",
        startupStage,
        error: undefined,
        completedAt: undefined,
        activeMessageId: undefined,
        interruptRequested: false,
        harness: startingAcceptedSubmissionIds
          ? { ...startingHarness, acceptedSubmissionIds: startingAcceptedSubmissionIds }
          : startingHarness,
      };
      let current = await timer.measure("message_persistence", () => deferInitialAppend
        ? this.updateState(chat, startingState, { expectedStatus: chat.state.status })
        : this.appendMessage(chat, userMessage, startingState, chat.state.status));
      activeTurn.persistedInTranscript = !deferInitialAppend;
      if (options.clearQueuedMessageIds || (!deferInitialAppend && mergedSubmissionIds?.length)) {
        this.state.emitChatUpdated(current);
      }
      options.onStartupPersisted?.(current);

      let workingDirectory: ChatDirectoryResolution | undefined;
      if (isExecutionHostChat(current)) {
        throwIfChatStartupAborted(startupOperation.controller.signal);
        current = await this.state.updateStartupStage(current, "connecting_provider", {
          expectedStatus: current.state.status,
        });
      } else {
        if (options.syncBaseBranchBeforeFirstDraft) {
          current = await timer.measure("worktree_preparation", () =>
            this.worktree.syncBaseBranchBeforeFirstDraftMessage(current, {
              signal: startupOperation.controller.signal,
            })
          );
          throwIfChatStartupAborted(startupOperation.controller.signal);
        }
        workingDirectory = await timer.measure("worktree_preparation", () =>
          this.worktree.resolveWorkingDirectory(current, {
            prepareWorkspace: !this.worktree.hasEstablishedWorkspaceContext(current),
            signal: startupOperation.controller.signal,
          })
        );
        throwIfChatStartupAborted(startupOperation.controller.signal);
        const stagedWorking = {
          ...workingDirectory,
          chat: await this.state.updateStartupStage(workingDirectory.chat, "connecting_provider", {
            expectedStatus: workingDirectory.chat.state.status,
          }),
        };
        workingDirectory = stagedWorking;
        current = stagedWorking.chat;
      }

      const backend = await timer.measure("backend_connection", () =>
        this.session.ensureBackendConnected(
          current,
          { signal: startupOperation.controller.signal },
          workingDirectory,
        )
      );
      current = await timer.measure("session_creation", () =>
        this.session.ensureSession(current, backend, {
          workingDirectory,
          signal: startupOperation.controller.signal,
        })
      );
      throwIfChatStartupAborted(startupOperation.controller.signal);
      if (!current.state.session?.id) {
        throw new Error("Failed to establish chat session");
      }

      current = await this.state.updateStartupStage(current, "sending_prompt", {
        expectedStatus: current.state.status,
      });
      const controlBinding = current.state.session?.binding;
      const controlContext = controlBinding?.controlTools
        && controlBinding.controlChatId === current.config.id
        && isWorkspaceChat(current)
        ? {
            chatId: current.config.id,
            ...(input.clientId ? { clientId: input.clientId } : {}),
            turnId: crypto.randomUUID(),
            workspaceId: getChatWorkspaceId(current),
            defaultModel: current.config.model,
          }
        : undefined;
      const attachmentFiles = await this.attachments.prepare(current, userMessage, {
        signal: startupOperation.controller.signal,
      });
      throwIfChatStartupAborted(startupOperation.controller.signal);
      const kickoffCandidateId = options.clearQueuedMessageIds?.[0] ?? userMessage.id;
      if (
        current.config.startWithPlan
        && !current.config.planningKickoffMessageId
        && !answerInputId
        && !options.isProviderContinuation
      ) {
        await new ChatDirectoryService(this.state).preparePlanningKickoff(current.config.id);
        throwIfChatStartupAborted(startupOperation.controller.signal);
        // Bind before dispatch so a reconnect cannot apply guidance to a different input.
        const planningKickoff = await this.state.claimPlanningKickoff(current.config.id, kickoffCandidateId);
        if (planningKickoff) {
          current = { ...current, config: { ...current.config, planningKickoffMessageId: kickoffCandidateId } };
        }
      }
      const matchesPlanningKickoff = Boolean(
        current.config.planningKickoffMessageId
        && (
          current.config.planningKickoffMessageId === userMessage.id
          || options.clearQueuedMessageIds?.includes(current.config.planningKickoffMessageId)
        ),
      );
      if (matchesPlanningKickoff) {
        userMessage = { ...userMessage, content: `${INITIAL_PLANNING_GUIDANCE}\n\n${input.message}` };
        activeTurn.message = userMessage;
        if (current.state.messages.some((message) => message.id === userMessage.id)) {
          current = await this.appendMessage(current, userMessage, {});
        }
      }
      const resolvedAttachments = await attachmentUploadService.resolveInlineImageAttachments(input.attachments);
      const prompt: PromptInput = {
        parts: [
          ...(historyPromptContext
            ? [{ type: "text" as const, text: historyPromptContext.instruction }]
            : []),
          ...buildPromptParts(
            matchesPlanningKickoff ? userMessage.content : input.message,
            resolvedAttachments, attachmentFiles,
          ),
        ],
        model: current.config.model,
        ...(controlContext ? { controlContext } : {}),
      };
      let eligibleForAutogeneratedName = false;
      if (
        !deferInitialAppend
        && !deferUntilAccepted
        && namingMessage
        && isStandaloneChat(current)
        && isWorkspaceChat(current)
      ) {
        try {
          // Check while status is still "starting" so a follow-up steered right after
          // prompt admission cannot suppress first-turn naming.
          eligibleForAutogeneratedName = await this.state.hasSingleUserMessage(current.config.id);
        } catch (error) {
          log.warn("Failed to check chat name generation eligibility", {
            chatId: current.config.id,
            error: String(error),
          });
        }
      }
      const started = await timer.measure("prompt_start", () => {
        promptAttempted = true;
        return this.startActivePrompt({
          chat: current,
          backend,
          sessionId: current.state.session!.id,
          prompt,
          signal: startupOperation.controller.signal,
          answerInputId,
          historyPromptContext: historyPromptContext ?? undefined,
          inputIds: options.clearQueuedMessageIds?.length ? options.clearQueuedMessageIds : [userMessage.id],
          activeTurn,
          onAdmitted: async () => {
            const appendOnAdmission = deferQueuedMessage && !deferUntilAccepted;
            const admittedMessage: MessageData = mergedSubmissionIds?.length
              ? { ...userMessage, submissionIds: mergedSubmissionIds }
              : userMessage;
            activeTurn.message = admittedMessage;
            const updated = await this.state.mutateState(chat.config.id, (latest) => {
              if (appendOnAdmission && namingMessage && isStandaloneChat(latest) && isWorkspaceChat(latest)) {
                eligibleForAutogeneratedName = !latest.state.messages.some(
                  (message) => message.role === "user" && message.id !== admittedMessage.id,
                );
              }
              const remainingQueuedMessages = latest.state.queuedMessages?.filter(
                (entry) => !options.clearQueuedMessageIds?.includes(entry.id),
              );
              const acceptedSubmissionIds = retainAcceptedSubmissionIds(
                latest.state.harness?.acceptedSubmissionIds,
                mergedSubmissionIds,
              );
              return {
                ...latest.state,
                messages: appendOnAdmission
                  ? [...latest.state.messages.filter((message) => message.id !== admittedMessage.id), admittedMessage]
                  : latest.state.messages,
                queuedMessages: remainingQueuedMessages,
                harness: {
                  ...latest.state.harness,
                  ...(acceptedSubmissionIds ? { acceptedSubmissionIds } : {}),
                  ...(deferUntilAccepted && latest.state.session?.binding?.nativeId ? {
                    deferredTurn: {
                      nativeId: latest.state.session.binding.nativeId,
                      message: {
                        id: admittedMessage.id,
                        role: "user" as const,
                        content: admittedMessage.content,
                        ...(admittedMessage.attachments ? { attachments: admittedMessage.attachments } : {}),
                        timestamp: admittedMessage.timestamp,
                        ...(admittedMessage.submissionIds?.length ? { submissionIds: admittedMessage.submissionIds } : {}),
                      },
                      ...(activeTurn.requeueOnLimit?.length ? {
                        requeueOnLimit: activeTurn.requeueOnLimit.map((entry) => ({
                          id: entry.id,
                          content: entry.content,
                          ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
                          createdAt: entry.createdAt,
                          ...(entry.clientId ? { clientId: entry.clientId } : {}),
                          ...(entry.submissionId ? { submissionId: entry.submissionId } : {}),
                        })),
                      } : {}),
                      ...(activeTurn.restoreStatusOnLimit ? { restoreStatusOnLimit: activeTurn.restoreStatusOnLimit } : {}),
                      ...(activeTurn.restoreCompletedAtOnLimit ? { restoreCompletedAtOnLimit: activeTurn.restoreCompletedAtOnLimit } : {}),
                    },
                  } : {}),
                  inputs: clearAdmittedAndOrphanedUnknownReceipts(latest.state.harness?.inputs, {
                    admittedInputIds: [admittedMessage.id, ...(options.clearQueuedMessageIds ?? [])],
                    queuedMessages: remainingQueuedMessages,
                    questions: latest.state.harness?.questions,
                  }),
                },
              };
            });
            if (appendOnAdmission) {
              activeTurn.persistedInTranscript = true;
              this.emitMessage(updated, admittedMessage);
            }
            this.state.emitChatUpdated(updated);
          },
        });
      });
      historyPromptTransferred = historyPromptContext !== null;
      if (!deferUntilAccepted && eligibleForAutogeneratedName) {
        void this.generateAutogeneratedChatName(started, backend, namingMessage);
      }
      return started;
    } catch (error) {
      if (!historyPromptTransferred) {
        historyPromptContext?.close();
      }
      let latest = await this.loadChatIfAvailable(chat.config.id);
      if (isDomainError(error) && error.code === "harness_session_busy") {
        const entry = this.activeStreams.get(chat.config.id);
        if (entry?.native) entry.native.executing = true;
        if (latest) {
          await this.state.mutateState(chat.config.id, (current) => ({
            ...current.state, status: "streaming", startupStage: undefined, error: undefined,
          }));
        }
        if (!options.clearQueuedMessageIds?.length) input.transcriptMessage ??= userMessage;
        throw new ChatBusyError();
      }
      if (latest && answerInputId && !(error instanceof ChatBusyError)) {
        latest = await this.state.mutateState(chat.config.id, (current) => {
          const answered = current.state.harness?.questions?.some(
            (request) => request.transcript?.answerMessageId === answerInputId && request.status === "answered",
          );
          return answered ? undefined : {
            ...current.state,
            harness: updateQuestionAnswerStatus(current.state.harness, answerInputId,
              promptAttempted && !isHarnessInputValidationError(error) ? "unconfirmed" : "pending"),
          };
        });
        this.state.emitChatUpdated(latest);
      }
      if (startupOperation.interrupted) {
        if (this.startupOperations.get(chat.config.id) === startupOperation && latest) {
          if (this.shuttingDown) return await this.persistDisconnectedChat(chat.config.id, !hasRemoteChatContinuity(latest));
          return await this.completeInterruptedChat(latest);
        }
        return latest ?? chat;
      }
      if (error instanceof ChatBusyError) {
        throw error;
      }
      const isLimitError = isDomainError(error) && Boolean(readProviderLimit(error.code, error.details));
      let errorOptions: MarkChatErrorOptions | undefined;
      if (isLimitError && !activeTurn.accepted) {
        if (activeTurn.persistedInTranscript) {
          this.activeStreams.get(chat.config.id)?.streamState?.transcriptMemory.messages.delete(userMessage.id);
        }
        errorOptions = {
          ...(activeTurn.persistedInTranscript ? { rollbackMessageId: userMessage.id } : {}),
          ...(activeTurn.requeueOnLimit?.length ? { requeueMessages: activeTurn.requeueOnLimit } : {}),
          ...(activeTurn.restoreStatusOnLimit ? { blockedStatus: activeTurn.restoreStatusOnLimit } : {}),
          ...(activeTurn.restoreCompletedAtOnLimit ? { blockedCompletedAt: activeTurn.restoreCompletedAtOnLimit } : {}),
        };
      } else if (
        !isLimitError
        && !activeTurn.accepted
        && !activeTurn.persistedInTranscript
        && activeTurn.requeueOnLimit?.length
        && !options.clearQueuedMessageIds?.length
      ) {
        errorOptions = { commitMessage: userMessage };
      }
      await this.emitChatError(latest ?? chat, error, undefined, undefined, errorOptions);
      throw error;
    } finally {
      if (this.startupOperations.get(chat.config.id) === startupOperation) {
        this.startupOperations.delete(chat.config.id);
      }
      startupOperation.resolveSettled();
      const timing = timer.complete();
      log.info("Chat first-message timing", {
        chatId: chat.config.id,
        totalMs: timing.totalMs,
        stages: timing.stages,
      });
    }
  }

  async waitForChatIdle(chatId: string, timeoutMs = DEFAULT_CHAT_IDLE_WAIT_TIMEOUT_MS, signal?: AbortSignal): Promise<Chat> {
    let changed = Promise.withResolvers<void>();
    const wake = () => changed.resolve();
    const unsubscribe = this.emitter.subscribe(event => {
      if (event.chatId === chatId && (event.type === "chat.status" || event.type === "chat.updated"
        || event.type === "chat.deleted" || event.type === "chat.interrupted" || event.type === "chat.error")) wake();
    });
    let expired = false;
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => { expired = true; wake(); }, timeoutMs) : undefined;
    signal?.addEventListener("abort", wake);
    try {
      while (true) {
        signal?.throwIfAborted();
        if (expired) throw new Error(`Timed out waiting for chat to become idle: ${chatId}`);
        const summary = await this.state.getChatSummary(chatId);
        if (!summary) throw new Error(`Chat not found: ${chatId}`);
        const reconnecting = hasRemoteChatContinuity(summary) && summary.state.connectionStatus !== "connected"
          && !["done", "stopped", "blocked", "failed"].includes(summary.state.status);
        if (!this.hasActiveStream(chatId) && !isChatBusyStatus(summary.state.status) && !reconnecting) {
          return await this.state.getChat(chatId) ?? summary;
        }
        // The terminal event can commit chat status before the native stream releases the turn.
        const native = this.activeStreams.get(chatId)?.native;
        const terminal = native?.executing ? this.waitForNativePrincipalTerminal(native) : undefined;
        if (terminal) void terminal.promise.then(wake, wake);
        await changed.promise;
        terminal?.cancel();
        changed = Promise.withResolvers<void>();
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      unsubscribe();
    }
  }

  async interruptChat(chatId: string, reason?: string, signal?: AbortSignal): Promise<Chat | null> {
    signal?.throwIfAborted();
    let chat = await this.state.getChat(chatId);
    if (!chat) {
      await this.session.cancelPrewarm(chatId, { disconnectIfUnused: true });
      return null;
    }

    const startupOperation = this.startupOperations.get(chatId);
    const sideChatBootstrapActive = this.hasSideChatBootstrap(chatId);
    const activeStream = this.activeStreams.get(chatId);
    if (!chat.state.session?.id && !startupOperation && !sideChatBootstrapActive && !activeStream && !chat.state.harness?.providerLimit) {
      await this.session.cancelPrewarm(chatId, { disconnectIfUnused: true });
      return chat;
    }

    this.interruptingChats.add(chatId);
    try {
      chat = await this.state.getChat(chatId) ?? chat;
      startupOperation?.controller.abort();
      if (startupOperation) {
        startupOperation.interrupted = true;
      }
      const cancelSideChatPromise = sideChatBootstrapActive
        ? this.cancelSideChatBootstrap(chatId)
        : undefined;
      const markInterrupting = async (candidate: Chat): Promise<void> => {
        await this.updateState(candidate, {
          ...candidate.state,
          status: "interrupting",
          interruptRequested: true,
          harness: {
            ...candidate.state.harness,
            providerLimit: undefined,
            questions: closeOpenQuestions(candidate.state.harness?.questions, "cancelled"),
          },
          lastActivityAt: createTimestamp(),
        }, {
          expectedStatus: candidate.state.status,
        });
      };
      try {
        await markInterrupting(chat);
      } catch (error) {
        if (!(error instanceof ChatBusyError)) {
          throw error;
        }
        const latest = await this.state.getChat(chatId);
        if (!latest) {
          return null;
        }
        chat = latest;
        await markInterrupting(chat);
      }

      const backend = !startupOperation && chat.state.session?.id
        ? this.session.getInitializedChatBackend(chat.config.id)
        : undefined;
      const binding = chat.state.session?.binding;
      const canAttemptRetention = !this.shuttingDown
        && !startupOperation
        && Boolean(activeStream?.native)
        && !activeStream!.native!.observer.isClosed
        && Boolean(backend?.isConnected())
        && Boolean(chat.state.session?.id)
        && Boolean(binding);

      let retained = false;
      let abortAttempted = false;
      if (canAttemptRetention && backend && binding && activeStream?.native && chat.state.session?.id) {
        const sessionId = chat.state.session.id;
        const waitForTerminal = activeStream.native.executing || Boolean(activeStream.native.activeTurn)
          ? this.waitForNativePrincipalTerminal(activeStream.native)
          : null;
        try {
          abortAttempted = true;
          await withTimeout(
            backend.abortSession(sessionId),
            CHAT_INTERRUPT_ABORT_TIMEOUT_MS,
            "Chat session abort timed out",
          );
          const cleanup = await withTimeout(
            harnessActivityService.settle({ kind: "chat", id: chatId }, binding, backend),
            CHAT_INTERRUPT_ABORT_TIMEOUT_MS,
            "Chat session settle timed out",
          );
          if (cleanup.status !== "settled") {
            throw new HarnessError("harness_request_failed", "Native work did not settle after interrupt.");
          }
          if (backend.harness.capabilities.activity !== "unavailable") {
            const activity = await withTimeout(
              harnessActivityService.getActivity({ kind: "chat", id: chatId }, binding, backend),
              CHAT_INTERRUPT_ABORT_TIMEOUT_MS,
              "Chat activity check after interrupt timed out",
            );
            if (activity.observation !== "available" || hasActiveChatBackgroundWork({ harness: { activity } })) {
              throw new HarnessError("harness_request_failed", "Native activity remained active after interrupt.");
            }
          }
          if (waitForTerminal) {
            await withTimeout(
              waitForTerminal.promise,
              CHAT_INTERRUPT_TERMINAL_WAIT_TIMEOUT_MS,
              "Interrupted turn terminal event did not arrive before session reuse",
            );
          }
          if (
            !backend.isConnected()
            || this.activeStreams.get(chatId) !== activeStream
            || activeStream.native.observer.isClosed
          ) {
            throw new HarnessError("harness_transport_closed", "Native observation closed during interrupt.");
          }
          await activeStream.native.observer.serialize(async () => {
            if (this.activeStreams.get(chatId) !== activeStream || activeStream.native!.observer.isClosed) {
              throw new HarnessError("harness_transport_closed", "Native observation closed during interrupt.");
            }
            if (activeStream.native!.executing || activeStream.native!.activeTurn) {
              throw new HarnessError("harness_request_failed", "Native turn remained active after interrupt.");
            }
            await this.checkpointNativeMessages(chatId, activeStream);
            const streamState = activeStream.streamState;
            if (streamState) {
              const flushed = streamState.interpreter.flushActiveBlocks();
              if (flushed.length > 0) {
                await this.flushChatStreamBlocksAfterMetadataReload(chatId, streamState, flushed);
                streamState.interpreter.acknowledgeCheckpoint();
              }
            }
            activeStream.native!.executing = false;
            activeStream.native!.activeTurn = undefined;
            activeStream.native!.historyPromptContext?.close();
            activeStream.native!.historyPromptContext = undefined;
            activeStream.native!.pendingMessages.clear();
            activeStream.native!.currentMessageId = undefined;
            const reloaded = await this.state.getChat(chatId);
            if (reloaded && streamState) {
              activeStream.stopTranscriptSynchronization?.();
              activeStream.streamState = this.createChatStreamState(reloaded, 1000, streamState.transcriptMemory);
              activeStream.stopTranscriptSynchronization = this.synchronizePersistedMessages(chatId, activeStream.streamState);
            }
          });
          retained = true;
        } catch (error) {
          log.warn("Falling back to full disconnect after chat interrupt", {
            chatId,
            sessionId,
            error: String(error),
          });
        } finally {
          waitForTerminal?.cancel();
        }
      }

      if (!retained) {
        if (activeStream) await this.stopNativeObservation(chatId);

        if (!abortAttempted && backend?.isConnected() && chat.state.session?.id) {
          try {
            await withTimeout(
              backend.abortSession(chat.state.session.id),
              CHAT_INTERRUPT_ABORT_TIMEOUT_MS,
              "Chat session abort timed out",
            );
          } catch (error) {
            log.warn("Failed to abort chat session during interrupt", {
              chatId,
              sessionId: chat.state.session.id,
              error: String(error),
            });
          }
        }

        if (startupOperation || sideChatBootstrapActive || activeStream || backend || hasRemoteChatContinuity(chat)) {
          try {
            await this.session.disconnectChat(chatId, { signal });
          } catch (error) {
            if (hasRemoteChatContinuity(chat)) return await this.leaveRemoteInterruptPending(chatId, error);
            log.warn("Failed to disconnect chat backend during interrupt", {
              chatId,
              error: String(error),
            });
          }
        }
      }
      if (startupOperation) {
        if (activeStream) {
          await activeStream.completion;
        }
        await withTimeout(
          startupOperation.settled,
          CHAT_INTERRUPT_STARTUP_SETTLE_TIMEOUT_MS,
          "Chat startup cancellation timed out",
        ).catch((error) => {
          log.warn("Chat startup did not settle promptly after interrupt", {
            chatId,
            error: String(error),
          });
        });
      }
      if (cancelSideChatPromise) {
        await cancelSideChatPromise;
      }
      const latestChat = await this.state.getChat(chatId);
      if (!latestChat) {
        return null;
      }
      if (reason) {
        log.info("Chat interrupted by user request", { chatId, reason });
      }
      const currentStartupOperation = this.startupOperations.get(chatId);
      const preserveStartupFailure = startupOperation?.interrupted
        && latestChat.state.status === "failed";
      const shouldCompleteInterrupt = (
        startupOperation?.interrupted
        && (!currentStartupOperation || currentStartupOperation === startupOperation)
      ) || activeStream
        || latestChat.state.status === "interrupting"
        || latestChat.state.interruptRequested;
      const completed = !preserveStartupFailure && shouldCompleteInterrupt
        ? await this.completeInterruptedChat(latestChat)
        : latestChat;
      if (activeStream?.native?.measurement && shouldCompleteInterrupt) {
        await this.finishTurnMeasurement(activeStream, "interrupted");
      }
      this.interruptingChats.delete(chatId);
      this.scheduleQueuedMessageDrain(chatId);
      return completed;
    } finally {
      this.interruptingChats.delete(chatId);
    }
  }

  private async leaveRemoteInterruptPending(chatId: string, error: unknown): Promise<never> {
    if (isDomainError(error) && [
      "execution_host_unavailable", "mesh_execution_registration_inactive", "mesh_peer_not_trusted", "harness_session_not_owned",
    ].includes(error.code)) {
      const current = await this.state.getChat(chatId);
      if (current) await this.state.markChatError({
        ...current, state: { ...current.state, interruptRequested: false, connectionStatus: "disconnected" },
      }, `The remote stop could not be confirmed: ${error.message}`, error.code);
      throw error;
    }
    log.warn("Remote interruption is waiting for worker connectivity", { chatId, error: String(error) });
    const pending = await this.state.mutateMetadata(chatId, (current) => ({
      ...current.state, status: "interrupting", interruptRequested: true, connectionStatus: "disconnected",
    }));
    this.state.emitChatUpdated(pending);
    throw error;
  }

  closeActiveStream(chatId: string): void {
    const active = this.activeStreams.get(chatId);
    active?.native.observer.close();
    active?.stopTranscriptSynchronization?.();
    active?.native.historyPromptContext?.close();
    this.activeStreams.delete(chatId);
  }

  async stopNativeObservation(chatId: string): Promise<void> {
    const stream = this.activeStreams.get(chatId);
    if (!stream) return;
    if (stream.native.observer.isClosed) {
      await stream.completion;
      return;
    }
    await stream.native.observer.serialize(async () => {
      await this.checkpointNativeMessages(chatId, stream);
      this.closeActiveStream(chatId);
    });
    await stream.completion;
  }

  async checkpointForDeletion(
    chatId: string,
    markDeleted: (chatId: string, checkpoint?: TranscriptChangeSet) => Promise<Chat | null>,
  ): Promise<Chat | null> {
    const stream = this.activeStreams.get(chatId);
    if (stream?.native && !stream.native.observer.isClosed) {
      return stream.native.observer.serialize(() => this.checkpointAndMarkDeleted(chatId, markDeleted));
    }
    return this.checkpointAndMarkDeleted(chatId, markDeleted);
  }

  private async checkpointAndMarkDeleted(
    chatId: string,
    markDeleted: (chatId: string, checkpoint?: TranscriptChangeSet) => Promise<Chat | null>,
  ): Promise<Chat | null> {
    const stream = this.activeStreams.get(chatId);
    const streamState = stream?.streamState;
    const upserts: TranscriptChangeSet["upserts"] = [];
    if (stream && streamState) {
      for (const interpreter of this.getStreamInterpreters(stream)) {
        if (!interpreter.getPendingCheckpointBytes()) continue;
        for (const block of interpreter.snapshotActiveBlocks()) {
          const message = block.kind === "response" && block.messageId
            ? streamState.transcriptMemory.messages.get(block.messageId) : undefined;
          const reasoning = block.kind === "reasoning"
            ? streamState.transcriptMemory.logs.get(block.logId) : undefined;
          if (message) upserts.push({ id: message.id, kind: "message", timestamp: message.timestamp, payload: message });
          if (reasoning) upserts.push({ id: reasoning.id, kind: "log", timestamp: reasoning.timestamp, payload: reasoning });
        }
      }
    }
    // Install the deletion fence with the displayed transcript checkpoint.
    const deleted = await markDeleted(chatId, streamState
      ? createTranscriptChangeSet(streamState.chat.state, upserts) : undefined);
    if (deleted && streamState) streamState.deletionCheckpointed = true;
    if (deleted && stream?.native?.measurement) await this.finishTurnMeasurement(stream, "interrupted");
    return deleted;
  }

  async stopForDeletion(chatId: string): Promise<void> {
    const startup = this.startupOperations.get(chatId);
    const stream = this.activeStreams.get(chatId);
    startup?.controller.abort();
    this.closeActiveStream(chatId);
    await withTimeout(
      Promise.all([startup?.settled, stream?.completion]),
      CHAT_INTERRUPT_STARTUP_SETTLE_TIMEOUT_MS,
      "Chat cancellation did not finish before deletion",
    );
  }

  hasActiveStream(chatId: string): boolean {
    const stream = this.activeStreams.get(chatId);
    return stream !== undefined && (stream.native.executing
      || stream.native.backend.isObservationRecovering?.(stream.native.binding.nativeId) === true);
  }

  hasPendingStartup(chatId: string): boolean {
    return this.startupOperations.has(chatId) || this.interruptingChats.has(chatId);
  }

  isLiveObservedSession(chatId: string, backend: Backend, binding: HarnessConversationBinding): boolean {
    const stream = this.activeStreams.get(chatId);
    if (!stream?.native || stream.native.observer.isClosed || stream.native.backend !== backend) {
      return false;
    }
    try {
      requireMatchingHarnessBindings(stream.native.binding, binding);
      return true;
    } catch {
      return false;
    }
  }

  async observeNativeSession({ chat, backend, binding, recover, signal }: {
    chat: Chat;
    backend: Backend;
    binding: HarnessConversationBinding;
    recover: boolean | "live";
    signal?: AbortSignal;
  }): Promise<void> {
    this.assertRunning();
    const chatId = chat.config.id;
    const previous = this.activeStreams.get(chatId);
    if (previous?.native?.binding.nativeId === binding.nativeId && previous.native.backend === backend
      && !previous.native.observer.isClosed) {
      requireMatchingHarnessBindings(previous.native.binding, binding);
      return;
    }
    await this.stopNativeObservation(chatId);
    this.closeActiveStream(chatId);
    const observer = new NativeChatObserver();
    const persistedDeferredTurn = chat.state.harness?.deferredTurn?.nativeId === binding.nativeId
      ? chat.state.harness.deferredTurn
      : undefined;
    const entry: ActiveChatStream = {
      owner: requireExecutionOwnerUser(),
      execution: chat.config.workspaceId ? captureWorkspaceExecutionContext(chat.config.workspaceId) : undefined,
      completion: Promise.resolve(),
      streamState: this.createChatStreamState(chat, 1000),
      native: {
        observer, backend, binding, executing: false, freshSession: recover === false,
        activeTurn: persistedDeferredTurn ? {
          message: persistedDeferredTurn.message,
          persistedInTranscript: false,
          accepted: false,
          requeueOnLimit: persistedDeferredTurn.requeueOnLimit,
          restoreStatusOnLimit: persistedDeferredTurn.restoreStatusOnLimit,
          restoreCompletedAtOnLimit: persistedDeferredTurn.restoreCompletedAtOnLimit,
        } : undefined,
        completedMessages: new Set(), completedTools: new Set(), pendingMessages: new Map(),
        retainedMessages: new Map(chat.state.harness?.unfinishedMessages?.nativeId === binding.nativeId
          ? (chat.state.harness.unfinishedMessages.completedTurnMessageIds ?? []).map((id) => [id, undefined] as const) : []),
        unfinishedMessageIds: new Set(chat.state.harness?.unfinishedMessages?.nativeId === binding.nativeId
          ? chat.state.harness.unfinishedMessages.messageIds : []),
      },
    };
    this.activeStreams.set(chatId, entry);
    entry.stopTranscriptSynchronization = this.synchronizePersistedMessages(chatId, entry.streamState);
    try {
      await this.runStreamExecution(entry, () => observer.start({
        backend, sessionId: binding.nativeId,
        recover: () => this.runStreamExecution(entry, async () => {
          const incomplete = chat.state.harness?.nativeHistoryRecovery;
          if (incomplete?.nativeId === binding.nativeId) requireMatchingHarnessBindings(incomplete, binding);
          if (recover === true || incomplete?.nativeId === binding.nativeId) {
            await this.recoverNativeSession(chatId, entry, signal);
          }
          if (recover === "live") {
            const activity = await backend.harness.getActivity(binding.nativeId, { principalOnly: true });
            if (activity.observation !== "available") {
              throw new HarnessError(activity.reason === "disconnected" ? "harness_transport_closed" : "harness_event_gap",
                "The retained native execution state is unavailable.");
            }
            entry.native!.executing = activity.principalProcessing;
          }
        }),
        onEvent: (event) => this.runStreamExecution(entry, async () => {
          if (this.activeStreams.get(chatId) !== entry) return;
          const latest = await this.state.getChatStreamControlState(chatId);
          if (!latest || latest.binding?.nativeId !== binding.nativeId) {
            observer.close();
            return;
          }
          if (latest.status === "done") {
            await this.checkpointNativeMessages(chatId, entry);
            observer.close();
            return;
          }
          requireMatchingHarnessBindings(latest.binding, binding);
          if (event.scope.kind === "principal"
            || event.type === "question.asked" || event.type === "question.resolved"
            || event.type === "permission.asked") {
            await this.consumeNativeEvent(chatId, entry, event);
            if (event.delivery) await this.checkpointNativeMessages(chatId, entry);
          }
          await backend.acknowledgeEvent?.(binding.nativeId, event, "conversation");
        }),
        onFailure: (error) => this.runStreamExecution(entry, async () => {
          this.settleNativePrincipalTerminalWaiters(
            entry.native!,
            error instanceof Error ? error : new HarnessError("harness_transport_closed", "Native observation failed."),
          );
          try { await this.handleNativeObservationFailure(chatId, entry, error); }
          finally {
            if (backend.harness.capabilities.remoteContinuity === 1) {
              backend.abortAllSubscriptions(error instanceof Error ? error : new HarnessError("harness_event_gap", "Native recovery failed.", { cause: error }));
            }
          }
        }),
        onClosed: () => this.runStreamExecution(entry, () => {
          this.settleNativePrincipalTerminalWaiters(
            entry.native!,
            new HarnessError("harness_transport_closed", "Native observation closed."),
          );
          if (this.activeStreams.get(chatId) === entry) this.closeActiveStream(chatId);
        }),
      }));
      entry.completion = observer.completion;
    } catch (error) {
      try {
        await this.cancelUnobservedNativeExecution(chatId, entry);
      } finally {
        if (this.activeStreams.get(chatId) === entry) this.closeActiveStream(chatId);
      }
      throw error;
    }
  }

  private async handleNativeObservationFailure(chatId: string, entry: ActiveChatStream, error: unknown): Promise<void> {
    if (this.activeStreams.get(chatId) !== entry) return;
    let failure = error;
    try {
      await this.checkpointNativeMessages(chatId, entry);
    } catch (checkpointError) {
      logHarnessFailure(checkpointError, {
        adapter: entry.native!.binding.adapter, operation: "checkpoint", chatId,
        conversationId: entry.native!.binding.nativeId,
      });
      failure = new HarnessError("harness_request_failed", "Unable to checkpoint the native conversation.", {
        cause: new AggregateError([error, checkpointError], "Native observation and checkpoint failed."),
        details: { diagnostic: isDomainError(error) ? readHarnessDiagnostic(error.details) : undefined },
      });
    }
    const latest = await this.state.getChatSummary(chatId);
    if (!latest || this.activeStreams.get(chatId) !== entry
      || latest.state.session?.binding?.nativeId !== entry.native!.binding.nativeId) return;
    const diagnostic = logHarnessFailure(failure, {
      adapter: entry.native!.binding.adapter, operation: "observe", chatId,
      conversationId: entry.native!.binding.nativeId,
    });
    const transportLost = isDomainError(failure) && failure.code === "harness_transport_closed";
    if (transportLost && entry.native!.backend.harness.capabilities.remoteContinuity === 1) {
      const updated = await this.state.mutateState(chatId, (current) => ({
        ...current.state,
        status: current.state.status === "blocked" || isChatProviderLimitBlocked(current.state)
          ? current.state.status
          : "reconnecting",
        connectionStatus: "disconnected",
        harness: { ...current.state.harness, lastFailure: diagnostic, activity: { observation: "unavailable", reason: "disconnected" } },
      }), { statusChangedAt: null });
      this.state.emitChatUpdated(updated);
      return;
    }
    const interrupted = entry.native!.executing || isChatBusyStatus(latest.state.status)
      || entry.native!.pendingMessages.size > 0;
    const isLimitFailure = isDomainError(failure) && Boolean(readProviderLimit(failure.code, failure.details));
    if (entry.native?.measurement && (!isLimitFailure || entry.native.activeTurn?.accepted)) {
      await this.finishTurnMeasurement(entry, transportLost ? "interrupted" : "failed");
    }
    if (!transportLost || interrupted) await this.cancelUnobservedNativeExecution(chatId, entry);
    if (!transportLost) {
      const turn = entry.native?.activeTurn;
      let errorOptions: MarkChatErrorOptions | undefined;
      if (isLimitFailure && turn && !turn.accepted) {
        errorOptions = {
          ...(turn.persistedInTranscript ? { rollbackMessageId: turn.message.id } : {}),
          ...(turn.requeueOnLimit?.length ? { requeueMessages: turn.requeueOnLimit } : {}),
          ...(turn.restoreStatusOnLimit ? { blockedStatus: turn.restoreStatusOnLimit } : {}),
          ...(turn.restoreCompletedAtOnLimit ? { blockedCompletedAt: turn.restoreCompletedAtOnLimit } : {}),
        };
      } else if (
        !isLimitFailure
        && turn
        && !turn.accepted
        && !turn.persistedInTranscript
        && turn.requeueOnLimit?.length
      ) {
        errorOptions = { commitMessage: turn.message };
      }
      await this.emitChatError(latest, failure, undefined, {
        ...(isDomainError(failure) ? failure.details : {}), diagnostic,
      }, errorOptions);
      return;
    }
    await this.persistDisconnectedChat(chatId, interrupted, diagnostic);
  }

  private async persistDisconnectedChat(chatId: string, interrupted: boolean, diagnostic?: HarnessDiagnostic): Promise<Chat> {
    // Idle describes the principal, not whether background work survived.
    // Preserve its result while making the loss of observation explicit.
    const updated = await this.state.mutateState(chatId, (current) => ({
      ...current.state,
      ...(interrupted && current.state.status !== "failed" && current.state.status !== "done" ? {
        status: "stopped" as const,
        startupStage: undefined,
        activeMessageId: undefined,
        interruptRequested: false,
        pendingPermissionRequests: [],
        error: { message: "The connection was lost. Reconnect to recover the conversation.", code: "harness_transport_closed", timestamp: createTimestamp() },
        harness: {
          ...current.state.harness,
          lastFailure: diagnostic ?? current.state.harness?.lastFailure,
          questions: closeOpenQuestions(current.state.harness?.questions, "expired"),
          activity: { observation: "unavailable" as const, reason: "disconnected" as const },
        },
      } : {
        harness: { ...current.state.harness, lastFailure: diagnostic ?? current.state.harness?.lastFailure, activity: { observation: "unavailable" as const, reason: "disconnected" as const } },
      }),
      connectionStatus: "disconnected",
    }));
    this.state.emitChatUpdated(updated);
    return updated;
  }

  beginShutdown(): void {
    this.shuttingDown = true;
    for (const startup of this.startupOperations.values()) {
      startup.interrupted = true;
      startup.controller.abort();
    }
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    const startups = [...this.startupOperations.values()];
    const errors: unknown[] = [];
    try {
      await withTimeout(Promise.all(startups.map((startup) => startup.settled)), CHAT_INTERRUPT_STARTUP_SETTLE_TIMEOUT_MS, "Chat startup shutdown timed out");
    } catch (error) {
      errors.push(error);
    }
    const streams = [...this.activeStreams];
    const results = await Promise.allSettled(streams.map(([chatId, stream]) =>
      this.runStreamExecution(stream, async () => {
        try {
          await withTimeout((async () => {
            await this.stopNativeObservation(chatId);
            if (stream.native.measurement && stream.native.backend.harness.capabilities.remoteContinuity !== 1) {
              await this.finishTurnMeasurement(stream, "interrupted");
            }
          })(), CHAT_INTERRUPT_STARTUP_SETTLE_TIMEOUT_MS, "Chat checkpoint shutdown timed out");
        } finally {
          this.closeActiveStream(chatId);
        }
      }),
    ));
    const disconnected = await Promise.allSettled(streams.map(([chatId, stream]) =>
      this.runStreamExecution(stream, () => withTimeout(
        this.session.disconnectChat(chatId, { preserveRemote: true }), CHAT_INTERRUPT_ABORT_TIMEOUT_MS, "Chat session shutdown timed out",
      )),
    ));
    errors.push(...results.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    errors.push(...disconnected.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    if (errors.length) throw new AggregateError(errors, "Failed to checkpoint chat conversations during shutdown.");
  }

  private assertRunning(): void {
    if (this.shuttingDown) throw new HarnessError("harness_transport_closed", "Chat conversations are shutting down.");
  }

  private async cancelUnobservedNativeExecution(chatId: string, entry: ActiveChatStream): Promise<void> {
    const native = entry.native!;
    if (this.activeStreams.get(chatId) !== entry || !native.backend.isConnected()) return;
    try {
      await withTimeout(native.backend.abortSession(native.binding.nativeId), CHAT_INTERRUPT_ABORT_TIMEOUT_MS, "Unobserved native execution abort timed out");
    } catch (error) {
      log.error("Failed to abort unobserved native execution; disconnecting its runtime", { chatId, error: String(error) });
      try {
        await withTimeout((async () => {
          await harnessActivityService.close({ kind: "chat", id: chatId });
          await native.backend.disconnect();
        })(), CHAT_INTERRUPT_ABORT_TIMEOUT_MS, "Unobserved native runtime disconnect timed out");
      } catch (disconnectError) {
        log.error("Failed to disconnect unobserved native runtime", { chatId, error: String(disconnectError) });
      }
    }
  }

  private async finishTurnMeasurement(
    entry: ActiveChatStream, outcome: "completed" | "interrupted" | "failed", checkpoint = false,
  ): Promise<void> {
    const { binding, backend, measurement: turn } = entry.native!;
    entry.native!.measurement = undefined;
    const finishedAt = createTimestamp();
    const observer = checkpoint ? harnessActivityService.usageFor(binding, backend) : undefined;
    // A replay or a resumed turn without a baseline has no measurable token delta.
    // Keep cumulative usage current without holding up the terminal acknowledgement.
    const measured = (turn?.freshSession || turn?.baseline) && !backend.isObservationRecovering?.(binding.nativeId);
    if (measured) await observer?.refresh();
    else void observer?.refresh();
    if (!turn) return;
    try {
      await saveChatTurnStats(entry.streamState!.chat, binding, turn, outcome, finishedAt, measured ? observer?.snapshot : undefined);
      this.state.emit({ type: "chat.stats.changed", chatId: binding.contextId, timestamp: finishedAt });
    } catch (error) {
      // An accounting failure must not turn a completed prompt into a provider failure.
      log.error("Could not record finalized turn", { chatId: binding.contextId, turnId: turn.id, error: String(error) });
    }
  }

  private async consumeNativeEvent(chatId: string, entry: ActiveChatStream, event: AgentEvent, recovered = false): Promise<void> {
    const native = entry.native!;
    const streamState = entry.streamState!;
    const messageEvent = event.type === "message.start" || event.type === "message.delta" || event.type === "message.complete";
    if (event.type === "message.start" || event.type === "message.delta" || event.type === "message.complete") {
      if (!event.messageId) throw new HarnessError("harness_event_gap", "A native message has no observed identity.");
      if (native.completedMessages.has(event.messageId)) return;
      if (!recovered && native.retainedMessages.has(event.messageId)) {
        await this.consumeRetainedNativeMessage(chatId, entry, { ...event, messageId: event.messageId });
        return;
      }
      log.trace("Observing native message", {
        chatId, type: event.type, messageId: event.messageId, sourceEventId: event.sourceEventId,
        pendingMessages: native.pendingMessages.size,
      });
      await this.selectNativeMessage(chatId, entry, { ...event, messageId: event.messageId }, recovered);
      if (event.type === "message.delta" && event.delivery) {
        const currentLength = streamState.interpreter.state.responseContent.length;
        const content = reconcileHarnessDelta(event.content, streamState.interpreter.state.responseContent, event.delivery.offset);
        const currentCompletion = event.complete
          && (event.delivery.offset === undefined || event.delivery.offset + event.content.length >= currentLength);
        if (!content && !currentCompletion) return;
        event = { ...event, content };
      }
    }
    if (event.type === "reasoning.delta" && event.delivery && event.reasoningId) {
      const state = streamState.interpreter.state;
      const id = `mesh-reasoning:${event.delivery.executionId}:${event.reasoningId}`;
      if (state.activeBlockKind !== "reasoning" || state.currentReasoningLogId !== id) {
        await this.flushChatStreamBlocksAfterMetadataReload(
          chatId,
          streamState,
          streamState.interpreter.flushActiveBlocks(),
          { refreshPullRequests: !recovered },
        );
        streamState.pullRequestRefreshRequestedAt = undefined;
        const previous = streamState.transcriptMemory.logs.get(id)
          ?? (await this.state.getChat(chatId))?.state.logs.find((entry) => entry.id === id);
        const content = previous?.details?.["responseContent"];
        Object.assign(state, {
          activeBlockKind: "reasoning", currentReasoningLogId: id,
          activeReasoningContent: typeof content === "string" ? content : "",
        });
      }
      const content = reconcileHarnessDelta(event.content, state.activeReasoningContent, event.delivery.offset);
      if (!content) return;
      event = { ...event, content };
    }
    if ((event.type === "tool.start" || event.type === "tool.complete")
      && event.toolCallId && native.completedTools.has(event.toolCallId)) return;
    if (!recovered && event.scope.kind === "principal"
      && (event.type === "session.status" && event.status !== "idle"
        || event.type === "message.start" || messageEvent && !native.executing)) {
      // A background child can trigger another principal turn without a new user prompt.
      const turnId = event.scope.native?.turnId ?? ("messageId" in event ? event.messageId : event.sourceEventId);
      if (!native.executing && !native.activeTurn && turnId
        && (messageEvent || event.type === "session.status" && event.status === "busy")) {
        native.measurement = {
          id: `native:${native.binding.nativeId}:${turnId}`,
          startedAt: createTimestamp(), model: streamState.chat.config.model, tools: new Map(),
          baseline: harnessActivityService.usageFor(native.binding, native.backend)?.snapshot,
          freshSession: false,
        };
      }
      native.executing = true;
      if (!await this.reloadChatStreamMetadata(chatId, streamState)) return;
      if (!streamState.chat.state.interruptRequested && !this.interruptingChats.has(chatId)) {
        streamState.chat = await this.updateState(streamState.chat, {
          ...streamState.chat.state, status: "streaming", startupStage: undefined,
          error: undefined, completedAt: undefined, lastActivityAt: createTimestamp(),
        }, {
          statusChangedAt: native.backend.isObservationRecovering?.(native.binding.nativeId)
            ? event.timestamp ?? createTimestamp() : undefined,
        });
      }
    }
    if (event.scope.kind === "principal" && event.type === "prompt.complete" && event.outcome === "completed") {
      await this.checkpointNativeMessages(chatId, entry);
      if (native.pendingMessages.size > 0) {
        log.warn("Native execution completed with unfinished messages; preserving received content", {
          chatId, adapter: native.binding.adapter, nativeId: native.binding.nativeId,
          unfinishedMessageCount: native.pendingMessages.size,
        });
        for (const [id, interpreter] of native.pendingMessages) native.retainedMessages.set(id, interpreter);
        await this.recordNativeMessageCheckpoint(chatId, entry);
      }
    }
    const isStaleRecoveredReasoning = recovered
      && event.type === "reasoning.delta"
      && Boolean(event.timestamp && native.activeTurn?.message.timestamp && event.timestamp < native.activeTurn.message.timestamp);
    if (native.activeTurn && !native.activeTurn.accepted && !isStaleRecoveredReasoning && isTurnProgressEvent(event)) {
      if (!await this.acceptActiveTurn(chatId, entry, streamState)) return;
    }
    if (event.type !== "message.start") {
      await this.handleChatStreamEvent(chatId, native.backend, entry, streamState, event, recovered);
    }
    if (event.type === "message.complete") {
      await this.completeNativeMessage(chatId, entry, event, recovered);
    }
    if (event.type === "request.error") {
      await this.flushChatStreamBlocksAfterMetadataReload(chatId, streamState, streamState.interpreter.flushActiveBlocks());
      streamState.pullRequestRefreshRequestedAt = undefined;
      streamState.interpreter.acknowledgeCheckpoint();
      native.pendingMessages.clear();
      native.currentMessageId = undefined;
    }
    if (event.type === "tool.complete" && event.toolCallId) {
      this.rememberNativeCompletion(native.completedTools, event.toolCallId);
    }
    const tools = streamState.interpreter.state.toolCalls;
    for (const [id, tool] of tools) {
      if (tools.size <= 1000) break;
      if (tool.status !== "running") tools.delete(id);
    }
    if (tools.size > 1000) throw new HarnessError("harness_event_gap", "Native conversation has too many active tools.");
    if (event.scope.kind === "principal" && (event.type === "prompt.complete" || event.type === "error")) {
      native.executing = false;
      native.activeTurn = undefined;
      if (event.type === "prompt.complete" && event.outcome === "completed") {
        try {
          await native.historyPromptContext?.complete();
        } catch (error) {
          log.warn("Failed to clean up completed native chat history export", { chatId, error: String(error) });
        }
      }
      native.historyPromptContext?.close();
      native.historyPromptContext = undefined;
      native.pendingMessages.clear();
      native.currentMessageId = undefined;
      const completedResponse = streamState.completedResponse;
      entry.stopTranscriptSynchronization?.();
      entry.streamState = this.createChatStreamState(streamState.chat, 1000, streamState.transcriptMemory);
      entry.streamState.completedResponse = completedResponse;
      entry.stopTranscriptSynchronization = this.synchronizePersistedMessages(chatId, entry.streamState);
      this.settleNativePrincipalTerminalWaiters(native);
      if (!this.interruptingChats.has(chatId)) {
        this.scheduleQueuedMessageDrain(chatId);
      }
    }
  }

  private waitForNativePrincipalTerminal(
    native: NonNullable<ActiveChatStream["native"]>,
  ): { promise: Promise<void>; cancel: () => void } {
    let waiter!: { resolve: () => void; reject: (error: Error) => void };
    const promise = new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
      if (!native.terminalWaiters) {
        native.terminalWaiters = new Set();
      }
      native.terminalWaiters.add(waiter);
    });
    promise.catch(() => {});
    return {
      promise,
      cancel: () => {
        native.terminalWaiters?.delete(waiter);
      },
    };
  }

  private settleNativePrincipalTerminalWaiters(
    native: NonNullable<ActiveChatStream["native"]>,
    error?: Error,
  ): void {
    const waiters = native.terminalWaiters;
    if (!waiters || waiters.size === 0) return;
    native.terminalWaiters = undefined;
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private async acceptActiveTurn(
    chatId: string,
    entry: ActiveChatStream,
    streamState: ChatStreamConsumptionState,
  ): Promise<boolean> {
    const native = entry.native;
    const turn = native?.activeTurn;
    if (!turn || turn.accepted) return true;
    turn.accepted = true;
    if (!await this.reloadChatStreamMetadata(chatId, streamState)) {
      return false;
    }
    const clearDeferredTurn = Boolean(streamState.chat.state.harness?.deferredTurn);
    const nextHarness = clearDeferredTurn
      ? {
          ...streamState.chat.state.harness,
          deferredTurn: undefined,
        }
      : streamState.chat.state.harness;
    if (!turn.persistedInTranscript) {
      streamState.chat = await this.appendMessage(streamState.chat, turn.message, {
        ...(nextHarness !== streamState.chat.state.harness ? { harness: nextHarness } : {}),
      });
      turn.persistedInTranscript = true;
      streamState.transcriptMemory.messages.upsert(turn.message);
      if (turn.deferredNamingMessage) {
        await this.scheduleAutogeneratedChatName(streamState.chat, native.backend, turn.deferredNamingMessage);
      }
    } else if (nextHarness !== streamState.chat.state.harness) {
      streamState.chat = await this.updateState(streamState.chat, {
        ...streamState.chat.state,
        harness: nextHarness,
      });
    }
    return true;
  }

  private getStreamInterpreters(entry: ActiveChatStream): Set<AgentEventTranscriptInterpreter> {
    const interpreters = new Set<AgentEventTranscriptInterpreter>();
    if (entry.streamState) interpreters.add(entry.streamState.interpreter);
    for (const interpreter of entry.native?.pendingMessages.values() ?? []) interpreters.add(interpreter);
    for (const interpreter of entry.native?.retainedMessages.values() ?? []) {
      if (interpreter) interpreters.add(interpreter);
    }
    return interpreters;
  }

  private async checkpointNativeMessages(chatId: string, entry: ActiveChatStream): Promise<void> {
    const streamState: ChatStreamConsumptionState = { ...entry.streamState!, passiveMessage: true };
    for (const interpreter of this.getStreamInterpreters(entry)) {
      if (!interpreter.getPendingCheckpointBytes()) continue;
      await this.flushChatStreamBlocksAfterMetadataReload(chatId, streamState, interpreter.snapshotActiveBlocks());
      interpreter.acknowledgeCheckpoint();
    }
    entry.streamState!.chat = streamState.chat;
  }

  private async consumeRetainedNativeMessage(
    chatId: string,
    entry: ActiveChatStream,
    event: Extract<AgentEvent, { type: "message.start" | "message.delta" | "message.complete" }> & { messageId: string },
  ): Promise<void> {
    const native = entry.native!;
    let interpreter = native.retainedMessages.get(event.messageId);
    if (!interpreter) {
      interpreter = this.createChatTranscriptInterpreter(entry.streamState!.transcriptMemory.toolCalls.values);
      interpreter.handle({ ...event, type: "message.start", messageId: event.messageId });
      const segments = await this.getNativeMessageSegments(chatId, event.messageId);
      const last = segments.at(-1);
      interpreter.state.responseContent = segments.map((segment) => segment.content).join("");
      interpreter.state.totalResponseLength = interpreter.state.responseContent.length;
      interpreter.state.responseSegmentCount = segments.length;
      if (last) {
        Object.assign(interpreter.state, {
          activeBlockKind: "response",
          activeResponseContent: last.content,
          currentResponseMessageId: last.id,
          currentResponseTimestamp: last.timestamp,
        });
      }
      native.retainedMessages.set(event.messageId, interpreter);
    }
    if (event.type === "message.start") return;
    if (event.type === "message.delta" && event.delivery) {
      const currentLength = interpreter.state.responseContent.length;
      const content = reconcileHarnessDelta(event.content, interpreter.state.responseContent, event.delivery.offset);
      const currentCompletion = event.complete
        && (event.delivery.offset === undefined || event.delivery.offset + event.content.length >= currentLength);
      if (!content && !currentCompletion) return;
      event = { ...event, content };
    }
    const streamState: ChatStreamConsumptionState = { ...entry.streamState!, interpreter, passiveMessage: true };
    await this.handleChatStreamEvent(chatId, native.backend, entry, streamState, event);
    if (event.type === "message.complete") {
      await this.completeNativeMessage(chatId, { ...entry, streamState }, event, false);
    }
    entry.streamState!.chat = streamState.chat;
  }

  private async selectNativeMessage(
    chatId: string,
    entry: ActiveChatStream,
    event: AgentEvent & { messageId: string },
    recovered: boolean,
  ): Promise<void> {
    const native = entry.native!;
    if (native.currentMessageId === event.messageId && native.pendingMessages.has(event.messageId)) return;
    const streamState = entry.streamState!;
    const previous = streamState.interpreter;
    await this.flushChatStreamBlocksAfterMetadataReload(chatId, streamState, previous.snapshotActiveBlocks());
    previous.acknowledgeCheckpoint();
    let interpreter = native.pendingMessages.get(event.messageId);
    const started = interpreter === undefined;
    if (!interpreter) {
      if (!native.unfinishedMessageIds.has(event.messageId) && native.unfinishedMessageIds.size >= 1000) {
        throw new HarnessError("harness_event_gap", "Native conversation has too many unfinished messages.");
      }
      interpreter = this.createChatTranscriptInterpreter(streamState.transcriptMemory.toolCalls.values);
      interpreter.state.toolCalls = previous.state.toolCalls;
      interpreter.state.runningToolIdsByName = previous.state.runningToolIdsByName;
      native.pendingMessages.set(event.messageId, interpreter);
    }
    streamState.interpreter = interpreter;
    streamState.completedResponse = undefined;
    native.currentMessageId = event.messageId;
    if (!started) return;
    const start: AgentEvent = { ...event, type: "message.start", messageId: event.messageId };
    const segments = event.delivery || native.unfinishedMessageIds.has(event.messageId)
      ? await this.getNativeMessageSegments(chatId, event.messageId) : [];
    if (event.delivery && segments.length > 0) interpreter.handle(start);
    else await this.handleChatStreamEvent(chatId, native.backend, entry, streamState, start, recovered);
    if (segments.length > 0) {
      interpreter.state.responseContent = segments.map((message) => message.content).join("");
      interpreter.state.totalResponseLength = interpreter.state.responseContent.length;
      interpreter.state.responseSegmentCount = segments.length;
      streamState.restoredPendingRefresh ??= new Set();
      streamState.restoredPendingRefresh.add(event.messageId);
    }
    native.unfinishedMessageIds.add(event.messageId);
    if (!recovered) await this.recordNativeMessageCheckpoint(chatId, entry);
  }

  private async completeNativeMessage(
    chatId: string,
    entry: ActiveChatStream,
    event: Extract<AgentEvent, { type: "message.complete" }>,
    recovered: boolean,
  ): Promise<void> {
    const native = entry.native!;
    const messageId = event.messageId!;
    const persisted = await this.state.getChatMessage(chatId, messageId);
    if (persisted) await this.reconcileNativeMessage({ chatId, entry, persisted, final: event });
    native.pendingMessages.delete(messageId);
    native.retainedMessages.delete(messageId);
    native.unfinishedMessageIds.delete(messageId);
    this.rememberNativeCompletion(native.completedMessages, messageId);
    if (!recovered) await this.recordNativeMessageCheckpoint(chatId, entry);
  }

  private async recoverNativeSession(chatId: string, entry: ActiveChatStream, signal?: AbortSignal): Promise<void> {
    const native = entry.native!;
    if (!native.backend.readSessionHistory) throw new HarnessError("harness_event_gap", "This execution host cannot recover native conversation history.");
    if (native.backend.harness.capabilities.remoteContinuity === 1) {
      const updated = await this.state.mutateMetadata(chatId, (current) => {
        if (!current.state.session?.binding) throw new HarnessError("harness_session_not_found", "The native conversation is unavailable.");
        requireMatchingHarnessBindings(native.binding, current.state.session.binding);
        return { ...current.state, harness: { ...current.state.harness, nativeHistoryRecovery: native.binding } };
      });
      const streamState = entry.streamState!;
      streamState.chat = { ...streamState.chat, state: { ...streamState.chat.state, harness: updated.state.harness } };
    }
    let cursor: string | undefined;
    do {
      signal?.throwIfAborted();
      const history = await native.backend.readSessionHistory(native.binding.nativeId, cursor);
      const finalMessages = new Map<string, Extract<AgentEvent, { type: "message.complete" }>>();
      let messageId: string | undefined;
      for (const event of history.events) {
        if (event.scope.kind !== "principal") continue;
        if (event.type === "message.start") messageId = event.messageId;
        const currentId = ("messageId" in event ? event.messageId : undefined) ?? messageId;
        if (event.type === "message.complete" && currentId) finalMessages.set(currentId, event);
      }
      for (const [index, event] of history.events.entries()) {
        // Resolved persistence promises alone do not let socket I/O progress.
        if (index % 16 === 0) await setImmediate(undefined, { signal });
        signal?.throwIfAborted();
        if (event.scope.kind !== "principal") continue;
        if (event.type === "message.start") {
          const persisted = await this.state.getChatMessage(chatId, event.messageId);
          const final = finalMessages.get(event.messageId);
          const completedEmptyTurn = final !== undefined
            && final.content.length === 0
            && (final.attachments?.length ?? 0) === 0
            && !native.unfinishedMessageIds.has(event.messageId);
          if (final && (persisted || completedEmptyTurn)) {
            if (persisted) await this.reconcileNativeMessage({ chatId, entry, persisted, final });
            native.unfinishedMessageIds.delete(event.messageId);
            native.retainedMessages.delete(event.messageId);
            this.rememberNativeCompletion(native.completedMessages, event.messageId);
          }
        }
        if ((event.type === "tool.start" || event.type === "tool.complete") && event.toolCallId) {
          const tool = await this.state.getChatToolCall(chatId, event.toolCallId);
          if (tool && tool.status !== "running") this.rememberNativeCompletion(native.completedTools, event.toolCallId);
        }
        await this.consumeNativeEvent(chatId, entry, event, true);
      }
      native.executing = history.principalProcessing;
      cursor = history.nextCursor;
    } while (cursor);
    native.currentMessageId = undefined;
    await this.recordNativeMessageCheckpoint(chatId, entry);
    if (native.unfinishedMessageIds.size > 0) {
      log.warn("Preserving unfinished native responses during history recovery", {
        chatId, messages: native.unfinishedMessageIds.size,
      });
    }
    const streamState = entry.streamState!;
    if (!await this.reloadChatStreamMetadata(chatId, streamState)) return;
    const clearAbandonedDeferredTurn = !native.executing && !native.activeTurn?.accepted;
    if (clearAbandonedDeferredTurn) native.activeTurn = undefined;
    streamState.chat = await this.updateState(streamState.chat, {
      ...streamState.chat.state,
      status: streamState.chat.state.status === "starting" || streamState.chat.state.status === "reconnecting"
        ? streamState.chat.state.status
        : native.executing
          ? "streaming"
          : isChatProviderLimitBlocked(streamState.chat.state)
            ? streamState.chat.state.status
            : "idle",
      startupStage: undefined,
      error: streamState.chat.state.harness?.providerLimit ? streamState.chat.state.error : undefined,
      interruptRequested: false,
      harness: {
        ...streamState.chat.state.harness,
        nativeHistoryRecovery: undefined,
        ...(clearAbandonedDeferredTurn ? { deferredTurn: undefined } : {}),
      },
    }, {
      statusChangedAt: native.backend.harness.capabilities.remoteContinuity === 1 ? null : undefined,
    });
  }

  private rememberNativeCompletion(ids: Set<string>, id: string): void {
    ids.add(id);
    if (ids.size > 1000) ids.delete(ids.values().next().value!);
  }

  private async recordNativeMessageCheckpoint(chatId: string, entry: ActiveChatStream): Promise<void> {
    const native = entry.native!;
    const updated = await this.state.mutateMetadata(chatId, (current) => {
      if (!current.state.session?.binding) throw new HarnessError("harness_session_not_found", "The native conversation is unavailable.");
      requireMatchingHarnessBindings(native.binding, current.state.session.binding);
      const unfinishedMessages = native.unfinishedMessageIds.size > 0
        ? {
          nativeId: native.binding.nativeId,
          messageIds: [...native.unfinishedMessageIds],
          ...(native.retainedMessages.size > 0 ? { completedTurnMessageIds: [...native.retainedMessages.keys()] } : {}),
        } : undefined;
      if (JSON.stringify(unfinishedMessages) === JSON.stringify(current.state.harness?.unfinishedMessages)) return undefined;
      return {
        ...current.state,
        harness: {
          ...current.state.harness,
          unfinishedMessages,
        },
      };
    });
    const streamState = entry.streamState!;
    streamState.chat = { ...streamState.chat, state: { ...streamState.chat.state, harness: updated.state.harness } };
  }

  private async getNativeMessageSegments(chatId: string, messageId: string): Promise<MessageData[]> {
    const persisted = await this.state.getChatMessage(chatId, messageId);
    if (!persisted) return [];
    const segments: MessageData[] = [persisted];
    for (let index = 2; index <= 257; index++) {
      const segment = await this.state.getChatMessage(chatId, this.createResponseSegmentMessageId(messageId, index));
      if (!segment) break;
      if (index === 257) throw new HarnessError("harness_event_gap", "A native message has too many transcript segments.");
      segments.push(segment);
    }
    return segments;
  }

  private async reconcileNativeMessage({
    chatId,
    entry,
    persisted,
    final,
  }: {
    chatId: string;
    entry: ActiveChatStream;
    persisted: MessageData;
    final: Extract<AgentEvent, { type: "message.complete" }>;
  }): Promise<void> {
    const segments = await this.getNativeMessageSegments(chatId, persisted.id);
    if (final.messageId !== persisted.id) {
      throw new HarnessError("harness_event_gap", "A native completion does not match its message identity.");
    }
    const content = final.content || segments.map((segment) => segment.content).join("");
    if (segments.length === 1 && persisted.content === content
      && (!final.attachments || JSON.stringify(persisted.attachments) === JSON.stringify(final.attachments))) return;
    const streamState = entry.streamState!;
    if (!await this.reloadChatStreamMetadata(chatId, streamState)) return;
    const removedMessageIds = segments.slice(1).map((segment) => segment.id);
    const segmentIds = new Set(removedMessageIds);
    const message: MessageData = { ...persisted, content, attachments: final.attachments ?? persisted.attachments };
    const messages = streamState.transcriptMemory.messages.values
      .filter((value) => !segmentIds.has(value.id))
      .map((value) => value.id === message.id ? message : value);
    if (!streamState.transcriptMemory.messages.has(message.id)) messages.push(message);
    const nextState = {
      ...streamState.chat.state,
      messages,
    };
    const updated = await this.updateState(streamState.chat, nextState, {
      transcriptChanges: createTranscriptChangeSet(nextState, [{
        id: message.id, kind: "message", timestamp: message.timestamp, payload: message,
      }], removedMessageIds.map((id) => ({ id, kind: "message" as const }))),
    });
    streamState.transcriptMemory.unpersisted.messages.delete(message.id);
    for (const id of segmentIds) streamState.transcriptMemory.unpersisted.messages.delete(id);
    streamState.transcriptMemory.messages = new TranscriptMemoryIndex(
      nextState.messages,
      1000,
      () => streamState.transcriptMemory.version.advance(),
      streamState.transcriptMemory.messages.truncated,
    );
    streamState.chat = { ...updated, state: { ...updated.state, messages: streamState.transcriptMemory.messages.values } };
    this.emitMessage(updated, message, removedMessageIds);
  }

  async getAssistantMessage(
    chatId: string,
    messageId: string,
  ): Promise<MessageData | null> {
    const message = await this.getMessage(chatId, messageId);
    return message?.role === "assistant" ? message : null;
  }

  async getMessage(chatId: string, messageId: string): Promise<MessageData | null> {
    const chat = await this.state.getChatSummary(chatId);
    if (!chat) {
      return null;
    }

    const activeMessage = this.activeStreams.get(chatId)?.streamState?.chat.state.messages.find(
      (message) => message.id === messageId,
    );
    return activeMessage ?? await this.state.getChatMessage(chatId, messageId);
  }

  private async startNativePrompt(options: ChatPromptStartOptions): Promise<Chat> {
    const { chat, backend, sessionId, prompt, signal, answerInputId, historyPromptContext, onAdmitted, inputIds = [], activeTurn } = options;
    const entry = this.activeStreams.get(chat.config.id);
    if (!entry?.native) throw new HarnessError("harness_transport_closed", "Native conversation observation is unavailable.");
    return entry.native.observer.serialize(async () => {
      throwIfChatStartupAborted(signal);
      if (entry.native!.executing) throw new HarnessError("harness_session_busy", "The native principal is already executing.");
      const admission = { chatId: chat.config.id, binding: entry.native!.binding, inputIds };
      // Persist write-ahead unknown admission before the RPC without broadcasting it during healthy dispatch.
      const reserved = await this.recordNativePromptAdmission({ ...admission, status: "unknown" });
      let admissionSettled = false;
      const measurement = activeTurn ? {
        id: activeTurn.message.id, model: chat.config.model, startedAt: createTimestamp(), tools: new Map<string, number>(),
        baseline: harnessActivityService.usageFor(admission.binding, backend)?.snapshot,
        freshSession: entry.native!.freshSession,
      } : undefined;
      try {
        try {
          await runHarnessOperation({
            adapter: backend.harness.capabilities.adapter, operation: "prompt", conversationId: sessionId,
          }, () => backend.sendPromptAsync(sessionId, prompt));
        } catch (error) {
          const isLimitError = isDomainError(error) && Boolean(readProviderLimit(error.code, error.details));
          if (isHarnessInputValidationError(error) || isLimitError || (isDomainError(error) && (
            error.code === "harness_session_busy" || error.code === "harness_session_not_found"
          ))) {
            await this.recordNativePromptAdmission({ ...admission, status: null });
            admissionSettled = true;
          }
          throw error;
        }
        throwIfChatStartupAborted(signal);
        if (this.activeStreams.get(chat.config.id) !== entry) {
          throw new HarnessError("harness_transport_closed", "The native conversation changed during admission.");
        }
        await onAdmitted?.();
        admissionSettled = true;
      } catch (error) {
        if (!admissionSettled && reserved) {
          const current = await this.state.getChatSummary(chat.config.id).catch(() => undefined);
          this.state.emitChatUpdated(current ?? reserved);
        }
        throw error;
      }
      entry.native!.historyPromptContext = historyPromptContext;
      entry.native!.activeTurn = activeTurn;
      entry.native!.measurement = measurement;
      entry.native!.freshSession = false;
      entry.native!.executing = true;
      const latest = await this.state.getChatSummary(chat.config.id);
      if (!latest) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      return this.updateState(latest, {
        ...latest.state, status: "streaming", startupStage: undefined, error: undefined,
        interruptRequested: false, completedAt: undefined, lastActivityAt: createTimestamp(),
        harness: answerInputId
          ? updateQuestionAnswerStatus(latest.state.harness, answerInputId, "answered")
          : latest.state.harness,
      });
    });
  }

  private async recordNativePromptAdmission({ chatId, binding, inputIds, status }: {
    chatId: string;
    binding: HarnessConversationBinding;
    inputIds: readonly string[];
    status: "unknown" | null;
  }): Promise<ChatMetadata | undefined> {
    if (inputIds.length === 0) return undefined;
    const updated = await this.state.mutateMetadata(chatId, (current) => {
      if (!current.state.session?.binding) throw new HarnessError("harness_session_not_found", "The native conversation is unavailable.");
      requireMatchingHarnessBindings(binding, current.state.session.binding);
      let receipts = current.state.harness?.inputs ?? [];
      for (const inputId of inputIds) {
        const previous = receipts.find((receipt) => receipt.admission.inputId === inputId);
        if (status === "unknown" && previous && previous.admission.status !== "rejected") {
          throw new HarnessError("harness_input_unresolved", "This input may already have been delivered.");
        }
        receipts = status === null
          ? receipts.filter((receipt) => receipt.admission.inputId !== inputId)
          : retainHarnessInputReceipt(receipts, {
            conversation: binding, admission: { status, inputId }, submittedAt: previous?.submittedAt ?? createTimestamp(),
          });
      }
      return { ...current.state, harness: { ...current.state.harness, inputs: receipts } };
    });
    if (status === null) {
      this.state.emitChatUpdated(updated);
    }
    return updated;
  }

  private runStreamExecution<T>(stream: ActiveChatStream, callback: () => T): T {
    return stream.execution
      ? runWithWorkspaceExecutionContext(stream.execution, callback)
      : runWithExecutionOwner(stream.owner, callback);
  }

  private async startActivePrompt(options: ChatPromptStartOptions): Promise<Chat> {
    this.assertRunning();
    throwIfChatStartupAborted(options.signal);
    return this.startNativePrompt(options);
  }

  private createChatStreamState(
    initialChat: Chat,
    maxEntries = Number.POSITIVE_INFINITY,
    previousMemory?: ChatTranscriptMemory,
  ): ChatStreamConsumptionState {
    const transcriptMemory = createChatTranscriptMemory(initialChat.state, maxEntries, previousMemory);
    return {
      chat: {
        ...initialChat,
        state: {
          ...initialChat.state,
          messages: transcriptMemory.messages.values,
          logs: transcriptMemory.logs.values,
          toolCalls: transcriptMemory.toolCalls.values,
        },
      },
      transcriptMemory,
      interpreter: this.createChatTranscriptInterpreter(transcriptMemory.toolCalls.values),
      lastStatusReloadAt: 0,
    };
  }

  private createChatTranscriptInterpreter(toolCalls: readonly PersistedToolCall[]): AgentEventTranscriptInterpreter {
    return new AgentEventTranscriptInterpreter({
      initialToolCalls: toolCalls,
      idFactories: {
        createResponseMessageId: (state) =>
          this.createResponseSegmentMessageId(state.currentMessageId, state.responseSegmentCount),
        createReasoningLogId: () => `chat-log-${crypto.randomUUID()}`,
        createToolCallId: (event) => event.toolCallId ?? `chat-tool-${crypto.randomUUID()}`,
      },
    });
  }

  private synchronizePersistedMessages(
    chatId: string,
    streamState: ChatStreamConsumptionState,
  ): () => void {
    return this.emitter.subscribe((event) => {
      if (event.type !== "chat.message" || event.chatId !== chatId || event.streamPosition) return;
      // Questions and steered inputs are persisted outside the provider's streaming loop.
      streamState.transcriptMemory.messages.upsert(event.message);
      const state = streamState.chat.state;
      streamState.chat = {
        ...streamState.chat,
        state: {
          ...state,
          messages: streamState.transcriptMemory.messages.values,
          lastActivityAt: state.lastActivityAt && state.lastActivityAt > event.timestamp
            ? state.lastActivityAt : event.timestamp,
          lastUserMessageAt: event.message.role === "user" && event.message.timestamp > (state.lastUserMessageAt ?? "")
            ? event.message.timestamp : state.lastUserMessageAt,
        },
      };
    });
  }

  private async reloadChatStreamState(
    chatId: string,
    streamState: ChatStreamConsumptionState,
    force = false,
  ): Promise<boolean> {
    const nowMs = Date.now();
    if (
      !force
      && nowMs - streamState.lastStatusReloadAt < CHAT_STREAM_STATUS_RELOAD_INTERVAL_MS
    ) {
      return true;
    }
    if (force) {
      const reloaded = await this.reloadChatStreamMetadata(chatId, streamState);
      streamState.lastStatusReloadAt = nowMs;
      return reloaded;
    }
    const latestControlState = await this.state.getChatStreamControlState(chatId);
    streamState.lastStatusReloadAt = nowMs;
    if (!latestControlState) {
      return false;
    }
    streamState.chat = {
      ...streamState.chat,
      state: {
        ...streamState.chat.state,
        status: latestControlState.status,
        interruptRequested: latestControlState.interruptRequested ? true : undefined,
      },
    };
    return true;
  }

  private async reloadChatStreamMetadata(
    chatId: string,
    streamState: ChatStreamConsumptionState,
  ): Promise<boolean> {
    const latestChat = await this.state.getChatSummary(chatId);
    if (!latestChat) {
      return false;
    }
    for (const message of await projectChatQuestionMessages({
      messages: streamState.transcriptMemory.messages.values,
      requests: latestChat.state.harness?.questions,
      getMessage: (id) => this.state.getChatMessage(chatId, id),
    })) {
      streamState.transcriptMemory.messages.upsert(message);
    }
    streamState.chat = {
      ...latestChat,
      state: {
        ...latestChat.state,
        messages: streamState.transcriptMemory.messages.values,
        logs: streamState.chat.state.logs,
        toolCalls: streamState.chat.state.toolCalls,
        activeMessageId: streamState.chat.state.activeMessageId,
        lastActivityAt: streamState.chat.state.lastActivityAt ?? latestChat.state.lastActivityAt,
      },
    };
    return true;
  }

  private async flushChatStreamBlocksAfterMetadataReload(
    chatId: string,
    streamState: ChatStreamConsumptionState,
    blocks: AgentEventTranscriptBlock[],
    options: { refreshPullRequests?: boolean } = {},
  ): Promise<void> {
    if (blocks.length === 0 || streamState.deletionCheckpointed) {
      return;
    }
    if (!await this.reloadChatStreamMetadata(chatId, streamState)) {
      throw new Error(`Chat not found while flushing stream blocks: ${chatId}`);
    }
    await this.flushChatStreamBlocks(streamState, blocks, undefined, options);
  }

  private async handleChatStreamEvent(
    chatId: string,
    backend: Backend,
    owner: ActiveChatStream,
    streamState: ChatStreamConsumptionState,
    event: AgentEvent,
    recovered = false,
  ): Promise<AgentStreamEventResult | void> {
    const forceMetadataReload =
      event.type !== "message.delta"
      && event.type !== "reasoning.delta"
      && event.type !== "tool.start"
      && event.type !== "tool.complete";
    if (!await this.reloadChatStreamState(
      chatId,
      streamState,
      forceMetadataReload,
    )) {
      return { stop: true };
    }
    if (streamState.deletionCheckpointed) return { stop: true };

    const now = createTimestamp();
    const isInterrupted = !streamState.passiveMessage
      && (streamState.chat.state.status === "interrupting" || streamState.chat.state.interruptRequested);
    if (!recovered && event.scope.kind === "principal" && (event.type === "prompt.complete" || event.type === "error")) {
      const entry = this.activeStreams.get(chatId);
      if (entry?.native) {
        const turn = entry.native.activeTurn;
        if (event.type === "error" && turn && !turn.accepted && readProviderLimit(event.code, event.details)) {
          entry.native.measurement = undefined;
        }
        const outcome = this.interruptingChats.has(chatId) || isInterrupted
          ? "interrupted" : event.type === "error" ? "failed" : event.outcome;
        await this.finishTurnMeasurement(entry, outcome, true);
      }
    }

    if (event.type === "message.start") {
      const transcriptResult = streamState.interpreter.handle(event);
      if (isInterrupted) {
        return;
      }
      if (!recovered || streamState.chat.state.activeMessageId !== undefined) {
        streamState.chat = await this.updateState(streamState.chat, {
          ...streamState.chat.state,
          activeMessageId: undefined,
          ...(recovered ? {} : { lastActivityAt: now }),
        });
      }
      if (transcriptResult.checkpointRequested) {
        streamState.interpreter.acknowledgeCheckpoint();
      }
      return;
    }

    if (
      isInterrupted
      && (
        event.type === "message.delta"
        || event.type === "reasoning.delta"
        || event.type === "tool.start"
        || event.type === "tool.complete"
        || event.type === "message.complete"
        || event.type === "prompt.complete"
        || event.type === "permission.asked"
      )
    ) {
      return;
    }

    const transcriptResult = streamState.interpreter.handle(event);
    if (
      !forceMetadataReload
      && (transcriptResult.flushedBlocks.length > 0 || transcriptResult.checkpointRequested)
      && !await this.reloadChatStreamMetadata(chatId, streamState)
    ) {
      return { stop: true };
    }
    const flushBlocks = () => this.flushChatStreamBlocks(
      streamState,
      transcriptResult.flushedBlocks,
      now,
      { refreshPullRequests: !recovered },
    );
    switch (event.type) {
      case "user.message":
        streamState.pullRequestRefreshRequestedAt = undefined;
        break;

      case "activity.changed":
        streamState.pullRequestRefreshRequestedAt = undefined;
        break;

      case "message.delta": {
        if (transcriptResult.flushedBlocks.length > 0) await flushBlocks();
        else if (!recovered && event.complete) {
          const messageId = event.messageId ?? streamState.interpreter.state.currentMessageId ?? undefined;
          if (messageId && streamState.restoredPendingRefresh?.delete(messageId)
            && streamState.interpreter.state.responseContent.trim().length > 0) {
            const requestedAt = Date.now();
            this.state.schedulePullRequestRefresh(streamState.chat, { immediate: true, requestedAt });
            streamState.pullRequestRefreshRequestedAt = requestedAt;
          }
        }
        const delta = transcriptResult.responseDelta;
        if (delta) {
          streamState.pullRequestRefreshRequestedAt = undefined;
          if (delta.isFirstInBlock && !streamState.passiveMessage && !recovered) {
            const turn = this.activeStreams.get(chatId)?.native?.measurement;
            if (turn) turn.firstResponseAt ??= now;
          }
          streamState.chat = await this.updateStreamingAssistantProgress(streamState.chat, {
            messageId: delta.messageId ?? null,
            content: delta.content,
            timestamp: delta.timestamp,
            activityTimestamp: now,
            delta: delta.delta,
            persist: transcriptResult.checkpointRequested,
            emitDelta: true,
            emitFullMessage: false,
            preserveActiveMessageId: streamState.passiveMessage,
          }, streamState.transcriptMemory);
        }
        break;
      }

      case "reasoning.delta": {
        if (transcriptResult.flushedBlocks.length > 0) await flushBlocks();
        streamState.pullRequestRefreshRequestedAt = undefined;
        const delta = transcriptResult.reasoningDelta;
        if (delta) {
          streamState.chat = await this.emitChatLog(streamState.chat, "agent", "AI reasoning...", {
            logKind: "reasoning",
            responseContent: delta.content,
          }, delta.logId, now, {
            delta: delta.delta,
            persist: transcriptResult.checkpointRequested,
            emitFull: delta.isFirstInBlock,
            memory: streamState.transcriptMemory,
          });
        }
        break;
      }

      case "tool.start":
      case "tool.complete":
        if (transcriptResult.flushedBlocks.length > 0) await flushBlocks();
        streamState.pullRequestRefreshRequestedAt = undefined;
        if (transcriptResult.tool) {
          if (transcriptResult.tool.isNew && !recovered && event.scope.kind === "principal") {
            const counts = this.activeStreams.get(chatId)?.native?.measurement?.tools;
            if (counts) counts.set(event.toolName, (counts.get(event.toolName) ?? 0) + 1);
          }
          const activityTimestamp = event.timestamp ?? now;
          if (transcriptResult.tool.phase === "start") {
            streamState.chat = await this.appendToolCall(
              streamState.chat,
              transcriptResult.tool.tool,
              activityTimestamp,
              streamState.transcriptMemory,
            );
          } else {
            streamState.chat = await this.upsertToolCall(
              streamState.chat,
              transcriptResult.tool.tool,
              activityTimestamp,
              streamState.transcriptMemory,
            );
            this.scheduleToolImagePreview(streamState.chat, transcriptResult.tool.tool);
          }
        }
        break;

      case "session.status":
        if (
          event.status === "idle"
          && !this.interruptingChats.has(chatId)
          && (streamState.chat.state.status === "interrupting" || streamState.chat.state.interruptRequested)
        ) {
          streamState.chat = await this.completeInterruptedChat(
            streamState.chat,
            streamState.transcriptMemory,
            streamState.interpreter,
          );
          streamState.interpreter.acknowledgeCheckpoint();
          if (!this.activeStreams.has(chatId)) {
            return { stop: true };
          }
          break;
        }
        break;

      case "message.complete": {
        if (!streamState.passiveMessage && !recovered && (event.content.length || event.attachments?.length)) {
          const turn = this.activeStreams.get(chatId)?.native?.measurement;
          if (turn) turn.firstResponseAt ??= now;
        }
        const messageId = event.messageId ?? streamState.interpreter.state.currentMessageId ?? undefined;
        if (transcriptResult.flushedBlocks.length > 0) await flushBlocks();
        const restoredPending = messageId
          ? (streamState.restoredPendingRefresh?.delete(messageId) ?? false)
          : false;
        const completedMessage = transcriptResult.completedMessage;
        const shouldRefreshRestored = !recovered
          && restoredPending
          && Boolean(completedMessage && completedMessage.message.content.trim().length > 0);
        const restoredRefreshRequestedAt = shouldRefreshRestored ? Date.now() : undefined;
        if (completedMessage?.message.attachments?.length) {
          streamState.chat = await this.updateStreamingAssistantProgress(streamState.chat, {
            messageId: completedMessage.message.id,
            content: completedMessage.message.content,
            timestamp: completedMessage.message.timestamp,
            activityTimestamp: now,
            attachments: completedMessage.message.attachments,
            persist: true,
            emitDelta: false,
            emitFullMessage: true,
            preserveActiveMessageId: streamState.passiveMessage,
            refreshPullRequests: restoredRefreshRequestedAt !== undefined
              ? { immediate: true, requestedAt: restoredRefreshRequestedAt }
              : false,
          }, streamState.transcriptMemory);
        } else if (restoredRefreshRequestedAt !== undefined) {
          this.state.schedulePullRequestRefresh(streamState.chat, {
            immediate: true,
            requestedAt: restoredRefreshRequestedAt,
          });
        }
        if (restoredRefreshRequestedAt !== undefined) {
          streamState.pullRequestRefreshRequestedAt = restoredRefreshRequestedAt;
        }
        streamState.completedResponse = completedMessage && completedMessage.responseLength > 0 ? {
          nativeMessageId: streamState.interpreter.state.currentMessageId,
          transcriptMessageId: completedMessage.message.id,
        } : undefined;
        break;
      }

      case "prompt.complete": {
        const retained = event.outcome === "completed"
          && this.activeStreams.get(chatId)?.native?.retainedMessages.get(
            streamState.interpreter.state.currentMessageId ?? "",
          ) === streamState.interpreter;
        if (!retained) {
          const flushedBlocks = streamState.interpreter.flushActiveBlocks(now);
          if (flushedBlocks.some((block) => block.kind === "response" && block.content.trim().length > 0)) {
            streamState.pullRequestRefreshRequestedAt = undefined;
          }
          await this.flushChatStreamBlocks(
            streamState,
            flushedBlocks,
            now,
          );
        }
        if (this.interruptingChats.has(chatId)) {
          break;
        }
        if (
          event.outcome === "interrupted"
          || streamState.chat.state.interruptRequested
          || streamState.chat.state.status === "interrupting"
        ) {
          streamState.chat = await this.completeInterruptedChat(
            streamState.chat,
            streamState.transcriptMemory,
            streamState.interpreter,
          );
        } else {
          streamState.chat = await this.updateState(streamState.chat, {
            ...streamState.chat.state,
            status: "idle",
            error: undefined,
            startupStage: undefined,
            activeMessageId: undefined,
            interruptRequested: false,
            harness: {
              ...streamState.chat.state.harness,
              deferredTurn: undefined,
              providerLimit: undefined,
              activeTurnAttachmentBytes: 0,
            },
            lastActivityAt: createTimestamp(),
          }, {
            completedTurn: true,
            refreshPullRequests: streamState.pullRequestRefreshRequestedAt !== undefined
              ? { ifUnresolvedSince: streamState.pullRequestRefreshRequestedAt }
              : true,
            statusChangedAt: backend.harness.capabilities.remoteContinuity === 1 ? event.timestamp ?? now : undefined,
          });
        }
        streamState.pullRequestRefreshRequestedAt = undefined;
        streamState.restoredPendingRefresh?.clear();
        streamState.interpreter.acknowledgeCheckpoint();
        if (!this.activeStreams.has(chatId)) {
          return { stop: true };
        }
        break;
      }

      case "request.error": {
        streamState.pullRequestRefreshRequestedAt = undefined;
        const diagnostic = logHarnessFailure(new DomainError(event.code, event.message, { details: event.details }), {
          adapter: event.scope.native?.adapter, operation: "observe", chatId,
          conversationId: event.scope.native?.conversationId,
        }, "warn");
        streamState.chat = await this.updateState(streamState.chat, {
          ...streamState.chat.state,
          error: { message: event.message, code: event.code, timestamp: now },
          harness: { ...streamState.chat.state.harness, lastFailure: diagnostic },
          lastActivityAt: now,
        });
        break;
      }

      case "error":
        streamState.pullRequestRefreshRequestedAt = undefined;
        if (this.interruptingChats.has(chatId)) {
          await this.flushChatStreamBlocks(
            streamState,
            transcriptResult.flushedBlocks,
            now,
          );
          break;
        }
        if (this.activeStreams.get(chatId) !== owner) {
          await this.flushChatStreamBlocks(
            streamState,
            transcriptResult.flushedBlocks,
            now,
          );
          const latestChat = await this.state.getChat(chatId);
          if (latestChat) {
            streamState.chat = {
              ...latestChat,
              state: {
                ...latestChat.state,
                messages: streamState.chat.state.messages,
                logs: streamState.chat.state.logs,
                toolCalls: streamState.chat.state.toolCalls,
              },
            };
          }
          if (streamState.chat.state.status === "interrupting" || streamState.chat.state.interruptRequested) {
            streamState.chat = await this.completeInterruptedChat(
              streamState.chat,
              streamState.transcriptMemory,
              streamState.interpreter,
            );
          }
          streamState.interpreter.acknowledgeCheckpoint();
          if (!this.activeStreams.has(chatId)) {
            return { stop: true };
          }
          break;
        }
        await this.flushChatStreamBlocks(
          streamState,
          transcriptResult.flushedBlocks,
          now,
        );
        const turn = this.activeStreams.get(chatId)?.native?.activeTurn;
        const isLimitStreamError = Boolean(readProviderLimit(event.code, event.details));
        let errorOptions: MarkChatErrorOptions | undefined;
        if (isLimitStreamError && turn && !turn.accepted) {
          if (turn.persistedInTranscript) {
            streamState.transcriptMemory.messages.delete(turn.message.id);
          }
          errorOptions = {
            ...(turn.persistedInTranscript ? { rollbackMessageId: turn.message.id } : {}),
            ...(turn.requeueOnLimit?.length ? { requeueMessages: turn.requeueOnLimit } : {}),
            ...(turn.restoreStatusOnLimit ? { blockedStatus: turn.restoreStatusOnLimit } : {}),
            ...(turn.restoreCompletedAtOnLimit ? { blockedCompletedAt: turn.restoreCompletedAtOnLimit } : {}),
          };
        } else if (
          !isLimitStreamError
          && turn
          && !turn.accepted
          && !turn.persistedInTranscript
          && turn.requeueOnLimit?.length
        ) {
          streamState.transcriptMemory.messages.upsert(turn.message);
          errorOptions = { commitMessage: turn.message };
        }
        streamState.chat = await this.emitChatError(
          streamState.chat,
          event.message,
          event.code,
          event.details,
          errorOptions,
        );
        streamState.interpreter.acknowledgeCheckpoint();
        if (!this.activeStreams.has(chatId)) {
          return { stop: true };
        }
        break;

      case "permission.asked":
        streamState.pullRequestRefreshRequestedAt = undefined;
        if (!this.permissionHandler) {
          streamState.chat = await this.emitChatError(
            streamState.chat,
            "Chat permission handler is not configured",
          );
          streamState.interpreter.acknowledgeCheckpoint();
          return { stop: true };
        }
        streamState.chat = await this.permissionHandler(streamState.chat, backend, {
          requestId: event.requestId,
          sessionId: event.sessionId,
          permission: event.permission,
          patterns: event.patterns,
          status: "pending",
          createdAt: now,
        });
        break;

      case "question.asked":
      case "question.resolved": {
        if (transcriptResult.flushedBlocks.length > 0) await flushBlocks();
        streamState.pullRequestRefreshRequestedAt = undefined;
        if (!this.questionHandler) throw new HarnessError("harness_unsupported_feature", "Chat question handling is unavailable.");
        const previous = streamState.completedResponse;
        const reuseMessage = previous && event.type === "question.asked" && (
          event.responseMode === "message" && previous.nativeMessageId === event.scope.native?.messageId
          || event.responseMode === "callback" && event.scope.kind === "principal" && event.scope.native?.adapter === "codex"
            && streamState.transcriptMemory.messages.get(previous.transcriptMessageId)?.content.trim()
              === formatHarnessQuestions(event.questions).trim()
        );
        await this.questionHandler(streamState.chat, event, reuseMessage ? previous.transcriptMessageId : undefined);
        streamState.completedResponse = undefined;
        await this.reloadChatStreamMetadata(chatId, streamState);
        break;
      }
    }

    if (transcriptResult.checkpointRequested) {
      streamState.interpreter.acknowledgeCheckpoint();
    }
  }

  private async flushChatStreamBlocks(
    streamState: ChatStreamConsumptionState,
    blocks: AgentEventTranscriptBlock[],
    activityTimestamp = createTimestamp(),
    options: { refreshPullRequests?: boolean } = {},
  ): Promise<void> {
    for (const block of blocks) {
      if (block.kind === "response" && block.messageId) {
        const refreshPullRequests = Boolean(options.refreshPullRequests && block.content.trim().length > 0);
        const requestedAt = refreshPullRequests ? Date.now() : undefined;
        streamState.chat = await this.updateStreamingAssistantProgress(streamState.chat, {
          messageId: block.messageId,
          content: block.content,
          timestamp: block.timestamp,
          activityTimestamp,
          persist: true,
          emitDelta: false,
          emitFullMessage: true,
          preserveActiveMessageId: streamState.passiveMessage,
          refreshPullRequests: requestedAt !== undefined ? { immediate: true, requestedAt } : false,
        }, streamState.transcriptMemory);
        if (requestedAt !== undefined) {
          streamState.pullRequestRefreshRequestedAt = requestedAt;
          const currentMessageId = streamState.interpreter.state.currentMessageId;
          if (currentMessageId) streamState.restoredPendingRefresh?.delete(currentMessageId);
        }
      } else if (block.kind === "reasoning") {
        streamState.chat = await this.emitChatLog(streamState.chat, "agent", "AI reasoning...", {
          logKind: "reasoning",
          responseContent: block.content,
        }, block.logId, activityTimestamp, {
          persist: true,
          emitFull: true,
          memory: streamState.transcriptMemory,
        });
      }
    }
  }

  async recordSteeredMessage(chat: Chat, message: QueuedChatMessage, admission: HarnessInputAdmission): Promise<Chat> {
    const binding = chat.state.session?.binding;
    if (!binding) throw new Error("Steered input requires an owned conversation.");
    const transcriptMessage = message.transcriptMessage;
    const acceptedSubmissionIds = retainAcceptedSubmissionIds(
      chat.state.harness?.acceptedSubmissionIds,
      message.submissionId ? [message.submissionId] : undefined,
    );
    return this.appendMessage(chat, (transcriptMessage && chat.state.messages.find(
      (entry) => entry.id === transcriptMessage.id,
    )) ?? transcriptMessage ?? {
      id: message.id, role: "user", content: message.content,
      attachments: message.attachments, timestamp: createTimestamp(),
      ...(message.submissionId ? { submissionIds: [message.submissionId] } : {}),
    }, {
      queuedMessages: chat.state.queuedMessages?.filter((entry) => entry.id !== message.id),
      harness: {
        ...chat.state.harness,
        ...(acceptedSubmissionIds ? { acceptedSubmissionIds } : {}),
        inputs: retainHarnessInputReceipt(chat.state.harness?.inputs ?? [], {
          conversation: binding, admission, submittedAt: message.createdAt,
        }),
      },
    });
  }

  private async appendMessage(
    chat: Chat,
    message: MessageData,
    updates: Partial<Chat["state"]> = { queuedMessages: chat.state.queuedMessages },
    expectedStatus?: ChatStatus,
  ): Promise<Chat> {
    const nextMessages = chat.state.messages.some((existing) => existing.id === message.id)
      ? chat.state.messages.map((existing) => existing.id === message.id ? message : existing)
      : [...chat.state.messages, message];
    const nextState = {
      ...chat.state,
      ...updates,
      messages: nextMessages,
      lastActivityAt: message.timestamp,
    };
    const updated = await this.updateState(chat, nextState, {
      transcriptChanges: createTranscriptChangeSet(nextState, [{
        id: message.id,
        kind: "message",
        timestamp: message.timestamp,
        payload: message,
      }]),
      expectedStatus,
    });
    this.emitMessage(updated, message);
    return updated;
  }

  private emitMessage(chat: Chat, message: MessageData, removedMessageIds?: string[]): void {
    this.emitter.emit({
      type: "chat.message",
      chatId: chat.config.id,
      scope: chat.config.scope,
      message: chat.state.messages.find((entry) => entry.id === message.id) ?? message,
      removedMessageIds,
      timestamp: message.timestamp,
    });
  }

  private createResponseSegmentMessageId(turnMessageId: string | null, segmentCount: number): string {
    if (!turnMessageId) {
      return `chat-assistant-${crypto.randomUUID()}`;
    }
    return segmentCount === 1 ? turnMessageId : `${turnMessageId}-segment-${segmentCount}`;
  }

  private getAssistantMessageTimestamp(chat: Chat, timestamp: string): string {
    const latestAnswer = (chat.state.harness?.questions ?? []).reduce(
      (latest, request) => Math.max(latest, request.transcript?.answerTimestamp
        ? Date.parse(request.transcript.answerTimestamp) : 0),
      0,
    );
    return Date.parse(timestamp) <= latestAnswer
      ? new Date(latestAnswer + 1).toISOString() : timestamp;
  }

  private async updateStreamingAssistantProgress(
    chat: Chat,
    {
      messageId,
      content,
      timestamp,
      activityTimestamp,
      attachments,
      delta,
      persist,
      emitDelta,
      emitFullMessage,
      preserveActiveMessageId = false,
      refreshPullRequests = false,
    }: {
      messageId: string | null;
      content: string;
      timestamp: string;
      activityTimestamp: string;
      attachments?: MessageData["attachments"];
      delta?: string;
      persist?: boolean;
      emitDelta?: boolean;
      emitFullMessage?: boolean;
      preserveActiveMessageId?: boolean;
      refreshPullRequests?: ChatPullRequestRefreshTrigger;
    },
    memory: ChatTranscriptMemory,
  ): Promise<Chat> {
    const shouldPersist = persist ?? true;
    const shouldEmitDelta = emitDelta ?? false;
    const shouldEmitFullMessage = emitFullMessage ?? true;
    const existingMessage = messageId ? memory.messages.get(messageId) : undefined;
    const nextMessageId = existingMessage?.id
      ?? messageId
      ?? `chat-assistant-${crypto.randomUUID()}`;
    const assistantMessage: MessageData = {
      id: nextMessageId,
      role: "assistant",
      content,
      timestamp: existingMessage?.timestamp ?? this.getAssistantMessageTimestamp(chat, timestamp),
      question: existingMessage?.question,
      ...(attachments ?? existingMessage?.attachments
        ? { attachments: attachments ?? existingMessage?.attachments }
        : {}),
    };
    if (!shouldPersist || !memory.messages.has(assistantMessage.id)) {
      memory.unpersisted.messages.add(assistantMessage.id);
    }
    memory.messages.upsert(assistantMessage);
    const nextState = {
      ...chat.state,
      activeMessageId: preserveActiveMessageId ? chat.state.activeMessageId : nextMessageId,
      messages: memory.messages.values,
      lastActivityAt: activityTimestamp,
    };
    const transcriptUpserts: TranscriptChangeSet["upserts"] = [{
      id: assistantMessage.id,
      kind: "message" as const,
      timestamp: assistantMessage.timestamp,
      payload: assistantMessage,
    }];
    const streamPosition = memory.version.change;
    const updated = shouldPersist
      ? await this.updateState(chat, nextState, {
        transcriptChanges: createTranscriptChangeSet(nextState, transcriptUpserts),
        ...(refreshPullRequests ? { refreshPullRequests } : {}),
      })
      : { config: chat.config, state: nextState };
    if (shouldPersist) {
      memory.unpersisted.messages.delete(assistantMessage.id);
    }
    if (shouldEmitDelta && delta !== undefined) {
      this.emitter.emit({
        type: "chat.message.delta",
        streamPosition,
        chatId: chat.config.id,
        scope: chat.config.scope,
        messageId: nextMessageId,
        role: "assistant",
        delta,
        baseLength: Math.max(0, content.length - delta.length),
        contentLength: content.length,
        messageTimestamp: assistantMessage.timestamp,
        timestamp: activityTimestamp,
      });
    }
    if (shouldEmitFullMessage) {
      this.emitter.emit({
        type: "chat.message",
        streamPosition,
        chatId: chat.config.id,
        scope: chat.config.scope,
        message: assistantMessage,
        timestamp: activityTimestamp,
      });
    }
    return updated;
  }

  emitPublishedHtmlRender(chatId: string, scope: Chat["config"]["scope"], log: ConversationLogEntry): void {
    const stream = this.activeStreams.get(chatId)?.streamState;
    if (stream) {
      stream.transcriptMemory.logs.upsert(log);
      stream.chat = { ...stream.chat, state: { ...stream.chat.state, logs: stream.transcriptMemory.logs.values } };
    }
    this.emitter.emit({
      type: "chat.log", chatId, scope, log, timestamp: log.timestamp,
      ...(stream ? { streamPosition: stream.transcriptMemory.version.change } : {}),
    });
  }

  async emitChatLog(
    chat: Chat,
    level: ConversationLogEntry["level"],
    message: string,
    details?: Record<string, unknown>,
    id?: string,
    timestamp?: string,
    options: {
      delta?: string;
      persist?: boolean;
      emitFull?: boolean;
      memory?: ChatTranscriptMemory;
    } = {},
  ): Promise<Chat> {
    const shouldPersist = options.persist ?? true;
    const shouldEmitFull = options.emitFull ?? true;
    const existing = id
      ? options.memory
        ? options.memory.logs.get(id)
        : chat.state.logs.find((logEntry) => logEntry.id === id)
      : undefined;
    const activityTimestamp = timestamp ?? createTimestamp();
    const entry: ConversationLogEntry = {
      id: id ?? `chat-log-${crypto.randomUUID()}`,
      level,
      message,
      details,
      timestamp: existing?.timestamp ?? activityTimestamp,
    };
    if (options.memory && (!shouldPersist || !options.memory.logs.has(entry.id))) {
      options.memory.unpersisted.logs.add(entry.id);
    }
    const logs = options.memory
      ? (options.memory.logs.upsert(entry), options.memory.logs.values)
      : chat.state.logs.findIndex((logEntry) => logEntry.id === entry.id) >= 0
        ? chat.state.logs.map((logEntry) => logEntry.id === entry.id ? entry : logEntry)
        : [...chat.state.logs, entry];
    const nextState = {
      ...chat.state,
      logs,
      lastActivityAt: activityTimestamp,
    };
    const streamPosition = options.memory?.version.change;
    const updated = shouldPersist
      ? await this.updateState(chat, nextState, {
        transcriptChanges: createTranscriptChangeSet(nextState, [{
          id: entry.id,
          kind: "log",
          timestamp: entry.timestamp,
          payload: entry,
        }]),
      })
      : { config: chat.config, state: nextState };
    if (shouldPersist) {
      options.memory?.unpersisted.logs.delete(entry.id);
    }
    if (options.delta !== undefined && id) {
      const responseContent = details?.["responseContent"];
      if (typeof responseContent === "string") {
        this.emitter.emit({
          type: "chat.log.delta",
          streamPosition,
          chatId: chat.config.id,
          scope: chat.config.scope,
          logId: id,
          level,
          message,
          logKind: typeof details?.["logKind"] === "string" ? details["logKind"] : "response",
          delta: options.delta,
          baseLength: Math.max(0, responseContent.length - options.delta.length),
          contentLength: responseContent.length,
          logTimestamp: entry.timestamp,
          timestamp: activityTimestamp,
        });
      }
    }
    if (shouldEmitFull) {
      this.emitter.emit({
        type: "chat.log",
        streamPosition,
        chatId: chat.config.id,
        scope: chat.config.scope,
        log: entry,
        timestamp: activityTimestamp,
      });
    }
    return updated;
  }

  private appendToolCall(
    chat: Chat,
    tool: PersistedToolCall,
    activityTimestamp: string,
    memory: ChatTranscriptMemory,
  ): Promise<Chat> {
    return this.upsertToolCall(chat, tool, activityTimestamp, memory);
  }

  private upsertToolCall(
    chat: Chat,
    tool: PersistedToolCall,
    activityTimestamp: string,
    memory: ChatTranscriptMemory,
  ): Promise<Chat> {
    const existing = memory.toolCalls.get(tool.id);
    const persistedTool = existing
      ? mergeToolCallRecord(existing, tool)
      : tool;
    if (!existing) {
      memory.unpersisted.toolCalls.add(persistedTool.id);
    }
    memory.toolCalls.upsert(persistedTool);
    return this.persistToolCall(chat, persistedTool, memory.toolCalls.values, activityTimestamp, memory, "stream");
  }

  private async persistToolCall(
    chat: Chat,
    tool: PersistedToolCall,
    toolCalls: PersistedToolCall[],
    timestamp: string,
    memory: ChatTranscriptMemory | undefined,
    source: "stream" | "preview",
  ): Promise<Chat> {
    const nextState = {
      ...chat.state,
      toolCalls,
      lastActivityAt: timestamp,
    };
    const streamPosition = memory?.version.change;
    const updated = await this.updateState(chat, nextState, {
      transcriptChanges: createTranscriptChangeSet(nextState, [{
        id: tool.id,
        kind: "tool",
        timestamp: tool.timestamp,
        payload: tool,
      }]),
      streaming: true,
    });
    if (source === "stream") memory?.unpersisted.toolCalls.delete(tool.id);
    this.emitter.emit({
      type: "chat.tool_call",
      streamPosition,
      chatId: chat.config.id,
      scope: chat.config.scope,
      tool,
      timestamp,
    });
    return updated;
  }

  private async appendToolCallExtra(
    chat: Chat,
    toolId: string,
    extra: ToolCallExtra,
  ): Promise<Chat> {
    const timestamp = createTimestamp();
    const memory = this.activeStreams.get(chat.config.id)?.streamState?.transcriptMemory;
    const existingTool = memory
      ? memory.toolCalls.get(toolId)
      : chat.state.toolCalls.find((toolCall) => toolCall.id === toolId);
    if (!existingTool) {
      return chat;
    }
    const updatedTool = {
      ...existingTool,
      extras: upsertToolCallExtra(existingTool.extras, extra),
    };
    const toolCalls = memory
      ? (memory.toolCalls.upsert(updatedTool), memory.toolCalls.values)
      : chat.state.toolCalls.map((toolCall) => toolCall.id === toolId ? updatedTool : toolCall);
    return this.persistToolCall(chat, updatedTool, toolCalls, timestamp, memory, "preview");
  }

  private scheduleToolImagePreview(chat: Chat, tool: PersistedToolCall): void {
    if (hasToolCallImagePreview(tool)) {
      return;
    }
    const path = getImageViewToolPath(tool.name, tool.input);
    if (!path || !isWorkspaceChat(chat)) {
      return;
    }

    // Resolve previews in the background so the main chat stream is not blocked.
    void (async () => {
      try {
        const directory = chat.state.worktree?.worktreePath ?? chat.config.directory;
        const extra = await resolveToolCallImagePreview({
          workspaceId: getChatWorkspaceId(chat),
          directory,
          path,
          toolCallId: tool.id,
        });
        if (!extra) {
          return;
        }
        const latestChat = await this.loadChatIfAvailable(chat.config.id);
        if (!latestChat || !latestChat.state.toolCalls.some((toolCall) => toolCall.id === tool.id)) {
          return;
        }
        await this.appendToolCallExtra(latestChat, tool.id, extra);
      } catch (error) {
        log.debug("Skipping chat tool image preview generation", {
          chatId: chat.config.id,
          toolId: tool.id,
          error: String(error),
        });
      }
    })();
  }

  private async emitChatError(
    chat: Chat,
    error: unknown,
    code?: string,
    details?: Readonly<Record<string, unknown>>,
    options?: MarkChatErrorOptions,
  ): Promise<Chat> {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = code ?? (isDomainError(error) ? error.code : undefined);
    const errorDetails = details ?? (isDomainError(error) ? error.details : undefined);
    const isProviderLimit = Boolean(readProviderLimit(errorCode, errorDetails));
    const diagnostic = logHarnessFailure(error, {
      adapter: chat.state.session?.binding?.adapter, operation: chat.state.startupStage ?? "prompt",
      chatId: chat.config.id, details: errorDetails,
    }, isProviderLimit ? "warn" : "error");
    if (errorCode === "harness_transport_closed" && chat.state.session?.binding) {
      const entry = this.activeStreams.get(chat.config.id);
      if (entry?.native) {
        await this.handleNativeObservationFailure(chat.config.id, entry, new HarnessError("harness_transport_closed", message, {
          cause: error, details: { ...errorDetails, diagnostic },
        }));
        entry.native.observer.close();
        return await this.state.getChat(chat.config.id) ?? chat;
      }
      log.warn("Native conversation disconnected during admission", { chatId: chat.config.id });
      return this.persistDisconnectedChat(chat.config.id, isChatBusyStatus(chat.state.status), diagnostic);
    }
    let nextOptions = options;
    if (isProviderLimit && !options?.subscriptionLimits) {
      const subscriptionLimits = await this.session.refreshUsage(chat.config.id, { forceRefreshLimits: true });
      if (subscriptionLimits) {
        nextOptions = { ...options, subscriptionLimits };
      }
    }
    return this.state.markChatError(chat, message, errorCode, { ...errorDetails, diagnostic }, nextOptions);
  }

  private async completeInterruptedChat(
    chat: Chat,
    memory?: ChatTranscriptMemory,
    interpreter?: AgentEventTranscriptInterpreter,
  ): Promise<Chat> {
    const now = createTimestamp();
    const cancelledToolCalls: PersistedToolCall[] = [];
    interpreter?.cancelRunningTools(now);
    const toolCalls = this.cancelInFlightToolCalls(chat.state.toolCalls, now, cancelledToolCalls, memory);
    const hasLiveObservation = harnessActivityService.hasActiveObservation(
      { kind: "chat", id: chat.config.id },
      requireExecutionOwnerUser().id,
    );
    const disconnectedActivity = !hasLiveObservation && chat.state.harness?.activity?.observation === "available"
      ? { observation: "unavailable" as const, reason: "disconnected" as const }
      : chat.state.harness?.activity;
    const nextState = {
      ...chat.state,
      status: "idle" as const,
      startupStage: undefined,
      error: undefined,
      interruptRequested: false,
      completedAt: undefined,
      activeMessageId: undefined,
      pendingPermissionRequests: this.resolvePendingPermissionRequests(chat.state.pendingPermissionRequests ?? [], {
        status: "cancelled",
        resolvedAt: now,
      }),
      harness: {
        ...chat.state.harness,
        deferredTurn: undefined,
        providerLimit: undefined,
        activeTurnAttachmentBytes: 0,
        questions: closeOpenQuestions(chat.state.harness?.questions, "cancelled"),
        ...(disconnectedActivity !== chat.state.harness?.activity ? { activity: disconnectedActivity } : {}),
      },
      toolCalls,
      lastActivityAt: now,
    };
    const updated = await this.updateState(chat, nextState, {
      transcriptChanges: createTranscriptChangeSet(nextState, cancelledToolCalls.map((toolCall) => ({
        id: toolCall.id,
        kind: "tool",
        timestamp: toolCall.timestamp,
        payload: toolCall,
      }))),
    });
    this.emitter.emit({
      type: "chat.interrupted",
      chatId: chat.config.id,
      scope: chat.config.scope,
      timestamp: now,
    });
    return updated;
  }

  private resolvePendingPermissionRequests(
    requests: ChatPermissionRequest[],
    updates: Pick<ChatPermissionRequest, "status" | "resolvedAt" | "decision" | "error">,
  ): ChatPermissionRequest[] {
    return requests.map((request) =>
      request.status === "pending" ? { ...request, ...updates } : request
    );
  }

  private cancelInFlightToolCalls(
    toolCalls: PersistedToolCall[],
    completedAt: string,
    cancelledToolCalls: PersistedToolCall[],
    memory?: ChatTranscriptMemory,
  ): PersistedToolCall[] {
    const cancel = (toolCall: PersistedToolCall): PersistedToolCall => {
      if (toolCall.status !== "pending" && toolCall.status !== "running") {
        return toolCall;
      }

      const updatedTool: PersistedToolCall = {
        ...toolCall,
        status: "failed",
        output: toolCall.output ?? "Cancelled by user.",
        completedAt,
      };
      memory?.toolCalls.upsert(updatedTool);
      cancelledToolCalls.push(updatedTool);
      return updatedTool;
    };
    if (!memory) return toolCalls.map(cancel);
    for (const toolCall of memory.toolCalls.values) cancel(toolCall);
    return memory.toolCalls.values;
  }

  private async updateState(
    chat: Chat,
    state: ChatState,
    options?: {
      transcriptChanges?: TranscriptChangeSet;
      expectedStatus?: ChatStatus;
      streaming?: boolean;
      completedTurn?: boolean;
      refreshPullRequests?: ChatPullRequestRefreshTrigger;
      statusChangedAt?: string | null;
    },
  ): Promise<Chat> {
    const native = this.activeStreams.get(chat.config.id)?.native;
    if (chat.state.connectionStatus === "connecting" && native?.backend.isObservationRecovering?.(native.binding.nativeId)
      && !["done", "stopped", "blocked", "failed", "interrupting"].includes(state.status)) {
      state = { ...state, status: "reconnecting" };
    }
    return this.state.updateState(chat, state, options);
  }

  private assertChatIsAvailable(chat: Chat): void {
    if (isChatBusyStatus(chat.state.status)) {
      throw new ChatBusyError();
    }
  }

  private async scheduleAutogeneratedChatName(
    chat: Chat,
    backend: Backend,
    message: string,
  ): Promise<void> {
    if (!message || !isStandaloneChat(chat) || !isWorkspaceChat(chat)) {
      return;
    }

    try {
      if (!await this.state.hasSingleUserMessage(chat.config.id)) return;
    } catch (error) {
      log.warn("Failed to check chat name generation eligibility", {
        chatId: chat.config.id,
        error: String(error),
      });
      return;
    }

    // Naming starts only after the real prompt has been handed to the backend. It has
    // its own cleanup and error boundary so it cannot delay the chat turn.
    void this.generateAutogeneratedChatName(chat, backend, message);
  }

  scheduleAutogeneratedChatNameForDraft(chat: Chat, message: string): void {
    const trimmed = message.trim();
    if (
      !trimmed
      || !isStandaloneChat(chat)
      || !isWorkspaceChat(chat)
      || chat.state.messages.length > 0
      || chat.state.session?.id
    ) {
      return;
    }
    void this.generateAutogeneratedChatName(chat, null, trimmed);
  }

  private readonly pendingNameGenerations = new Set<string>();

  private async generateAutogeneratedChatName(
    chat: Chat,
    backend: Backend | null,
    message: string,
  ): Promise<void> {
    if (this.pendingNameGenerations.has(chat.config.id)) {
      return;
    }
    this.pendingNameGenerations.add(chat.config.id);
    const timer = createChatLatencyTimer();
    const directory = chat.state.worktree?.worktreePath
      ?? backend?.getDirectory()
      ?? chat.config.directory;

    try {
      const current = await this.state.getChatSummary(chat.config.id);
      if (!current) {
        return;
      }

      const workspaceId = getChatWorkspaceId(current);
      const workspace = await this.state.getWorkspace(workspaceId);
      if (!workspace) {
        throw new Error(`Workspace not found: ${chat.config.workspaceId}`);
      }

      const currentName = current.config.name.trim();
      if (currentName && !isGeneratedChatName(currentName, workspace.name)) {
        return;
      }

      const generate = async (nameBackend: Backend): Promise<string> => {
        const nameSession = await createTransientHarnessSession(nameBackend, {
          title: "Chat Name Generation", directory,
        });
        const cleanup = createIdempotentAsyncOperation(() => cleanupTransientHarnessSession(nameBackend, nameSession.id));
        try {
          return await timer.measure("name_generation", () => generateChatName({
            message, backend: nameBackend, sessionId: nameSession.id,
            model: chat.config.model, timeoutMs: DEFAULT_CHAT_NAME_TIMEOUT_MS,
            cancelSession: cleanup,
          }));
        } finally {
          try { await cleanup(); }
          catch (cleanupError) {
            log.warn("Failed to clean up temporary chat name generation session", {
              chatId: chat.config.id, sessionId: nameSession.id, error: String(cleanupError),
            });
          }
        }
      };
      const chatAdapter = resolveChatAdapter(current, workspace) ?? undefined;
      const name = !backend || backend.harness.capabilities.remoteContinuity === 1
        ? await backendManager.withWorkspaceBackend({
          workspaceId,
          directory,
          expectedBinding: chat.config.executionHostBinding,
          adapter: chatAdapter,
        }, generate)
        : await generate(backend);

      const latest = await this.state.getChatSummary(chat.config.id);
      if (!latest) {
        return;
      }
      const latestWorkspace = isWorkspaceChat(latest)
        ? await this.state.getWorkspace(getChatWorkspaceId(latest))
        : null;
      if (
        !latestWorkspace
        || (latest.config.name.trim() && !isGeneratedChatName(latest.config.name, latestWorkspace.name))
      ) {
        return;
      }

      log.info("Generated chat name", {
        chatId: chat.config.id,
        name,
      });
      const updatedConfig: ChatConfig = {
        ...latest.config,
        name,
        updatedAt: createTimestamp(),
      };
      const updated = await this.state.updateConfig(latest.config.id, updatedConfig, {
        expectedName: latest.config.name,
      });
      if (updated) {
        this.state.emitChatUpdated(updated, updated.config.updatedAt);
        try {
          if (updated.config.useWorktree && !updated.state.worktree?.worktreePath) {
            await this.worktree.waitForPreparation(updated.config.id);
          }
          await this.worktree.renameAutogeneratedWorktreeBranch(updated, latest.config.name);
        } catch (branchRenameError) {
          log.warn("Failed to rename autogenerated worktree branch", {
            chatId: updated.config.id,
            name: updated.config.name,
            error: String(branchRenameError),
          });
        }
      }
    } catch (error) {
      log.warn("Failed to generate chat name", {
        chatId: chat.config.id,
        error: String(error),
      });
    } finally {
      this.pendingNameGenerations.delete(chat.config.id);
      const timing = timer.complete();
      log.info("Chat name generation timing", {
        chatId: chat.config.id,
        totalMs: timing.totalMs,
        stages: timing.stages,
      });
    }
  }

  private async loadChatIfAvailable(chatId: string): Promise<Chat | null> {
    try {
      return await this.state.getChat(chatId);
    } catch (error) {
      if (isPersistenceError(error) && error.code === "database_not_initialized") {
        return null;
      }
      throw error;
    }
  }
}

function createStartupOperation(): StartupOperation {
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    controller: new AbortController(),
    settled,
    resolveSettled,
    interrupted: false,
  };
}

function throwIfChatStartupAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Chat startup was aborted");
  }
}
