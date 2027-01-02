import { startTransition, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { type TranscriptFileLinkContext, type TranscriptFileLinkTarget } from "./log-viewer";
import {
  getChatWorkspaceId,
  getExecutionHostSourceId,
  isDraftQueuedMessage,
  isSideChat,
  isWorkspaceChat,
  resolveChatProvider,
  type Chat,
  type ExecutionHostDescriptor,
  type QueuedChatMessage,
  type Workspace,
} from "@/shared";
import { apiRequest } from "../lib/api-client";
import { SNAPSHOT_REQUEST_TIMEOUT_MS } from "../lib/request-lifecycle";
import { saveStoredConversationComposerDraft } from "../lib/conversation-composer-drafts";
import {
  createRestoredComposerAttachments,
  revokeComposerAttachments,
  uploadComposerAttachments,
} from "../lib/image-attachments";
import { appAbsoluteUrl } from "../lib/public-path";
import { ConfirmDialog, LoadingState, Modal, Tabs, replaceWebAppRoute, routeToHash, useHeaderActions, useLiveQuery, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import { getChatErrorMessage, useChatLifecycle } from "./chat-details/chat-lifecycle";
import {
  ConversationComposer,
  useConversationVoice,
  type ConversationComposerHandle,
  type ConversationComposerSubmission,
} from "./conversation-composer";
import { SideChatDirectory } from "./chat-details/side-chat-directory";
import { SideChatSurface, type SideChatPanelView } from "./chat-details/side-chat-surface";
import { useChatComposerAdapter } from "./chat-details/chat-composer-adapter";
import {
  ChatPermissionPanel,
  ChatQueuedMessagesPanel,
} from "./chat-details/chat-support-panels";
import { ChatMcpAuthBanner } from "./chat-details/chat-mcp-auth-banner";
import { ProviderAuthBanner } from "./provider-auth";
import { executionHostRefsEqual } from "@/shared/execution-host";
import { ChatTranscript } from "./chat-details/chat-transcript";
import { getChatPreviewScope } from "./chat-details/chat-preview-links";
import { ChatHistoryRecoveryAction } from "./chat-details/chat-history-recovery-action";
import { BackBar } from "./common";
import { HarnessActivityPage, HarnessEntityView } from "./harness-activity";
import { harnessActivityActions } from "./app-shell/harness-actions";
import { useSavedSubagents } from "./use-saved-subagents";
import { ChatDiffView, ChatPlanView } from "./chat-details/chat-inspection";
import { ChatInfo } from "./chat-details/chat-info";
import {
  chatInfoAction,
  chatInspectionViewActions,
  chatWorkspaceNavigationActions,
  getChatInspectionWorkspaceId,
  type ChatInspectionView,
} from "./chat-details/chat-inspection-actions";
import {
  canDirectSubmitQueuedMessageForQuestion,
  getEligibleQueuedQuestionTargets,
  type QueuedQuestionAnswerTarget,
} from "@/shared/harness-questions";
import { submitQueuedMessageAsQuestionAnswer } from "./chat-details/queued-question-answers";
import type {
  ChatSendMessageHandler,
  LinkedQueuedQuestionTarget,
  QueuedQuestionFillCommand,
} from "./chat-details/types";
import { VoicePlaybackOverlay } from "./chat-details/voice-playback-overlay";
import { notePerformanceChatOpenPaint } from "@/platform/web/performance-stats";
import { usePerformanceContent } from "@/platform/web/use-performance-content";
import type { StreamPosition } from "@/shared/stream-position";
import { useLiveVoiceBusy } from "../lib/voice-audio-ownership";
import { useWorkspaceReadOnly } from "../context/workspace-access-context";
import {
  useVoicePlayback,
} from "../hooks";

function transcriptPositionRevision(position: StreamPosition): string {
  return `${position.epoch}:${position.revision}`;
}

export function ChatLoadingState({ routePending }: { routePending: boolean }) {
  return (
    <div className="@container">
      <div className="px-2.5 pt-1 @min-[600px]:px-3.5">
        <LoadingState title="Loading chat" routePending={routePending} />
      </div>
    </div>
  );
}

function ChatHeaderActionsBridge({
  actions,
}: {
  actions: Parameters<typeof useHeaderActions>[0];
}) {
  useHeaderActions(actions);
  return null;
}

export function ChatDetails({
  chatId,
  initialSideChatId,
  inspectionView,
  onOpenInspection,
  onCloseInspection,
  embedded: isEmbedded = false,
  suppressHeaderActions = false,
  isExternallyBusy = false,
  onSendMessage,
  isDeleting = false,
  onMissingEntity,
  previewWorkspace,
  workspaces,
  executionHosts = [],
}: {
  chatId: string;
  initialSideChatId?: string;
  inspectionView?: ChatInspectionView;
  onOpenInspection?: (view: ChatInspectionView, sideChatId?: string) => void;
  onCloseInspection?: () => void;
  embedded?: boolean;
  suppressHeaderActions?: boolean;
  isExternallyBusy?: boolean;
  onSendMessage?: ChatSendMessageHandler;
  isDeleting?: boolean;
  onMissingEntity?: () => void;
  previewWorkspace?: Workspace;
  workspaces?: readonly Workspace[];
  executionHosts?: readonly ExecutionHostDescriptor[];
}) {
  const { error: notifyError, info: notifyInfo } = useToast();
  const readOnly = useWorkspaceReadOnly();
  const sheetPanelIdPrefix = useId();
  const [embeddedInspectionView, setEmbeddedInspectionView] = useState<ChatInspectionView>();
  const inspection = isEmbedded ? embeddedInspectionView : inspectionView;
  const contentView = inspection === "plan" || inspection === "diff" ? inspection : "conversation";
  const activityVisible = inspection === "activity";
  const [sideChatView, setSideChatView] = useState<SideChatPanelView>(() => (
    !isEmbedded && initialSideChatId
      ? { mode: "chat", sideChatId: initialSideChatId }
      : { mode: "list" }
  ));
  const handledInitialSideChatIdRef = useRef<string | undefined>(undefined);
  const [creatingSideChat, setCreatingSideChat] = useState(false);
  const [movingToSideChatId, setMovingToSideChatId] = useState<string | null>(null);
  const [retryingSideChatBootstrap, setRetryingSideChatBootstrap] = useState(false);
  const [deletingSideChatId, setDeletingSideChatId] = useState<string | null>(null);
  const [pendingDeleteSideChat, setPendingDeleteSideChat] = useState<Chat | null>(null);
  const [visitedViews, setVisitedViews] = useState({ plan: false, diff: false });
  useEffect(() => {
    if (contentView !== "conversation") {
      setVisitedViews((current) => current[contentView] ? current : { ...current, [contentView]: true });
    }
  }, [contentView]);
  const [questionAnswerInputFocused, setQuestionAnswerInputFocused] = useState(false);
  const composerRef = useRef<ConversationComposerHandle>(null);
  const editingQueuedMessageRef = useRef<{ chatId: string; queuedMessageId: string } | null>(null);
  const [editingQueuedMessageId, setEditingQueuedMessageId] = useState<string | null>(null);
  const [pendingEditQueuedMessageId, setPendingEditQueuedMessageId] = useState<string | null>(null);
  const submittingQueuedAnswerRef = useRef<{ chatId: string; queuedMessageId: string; requestId: string } | null>(null);
  const [submittingQueuedAnswer, setSubmittingQueuedAnswer] = useState<{ queuedMessageId: string; requestId: string } | null>(null);
  const queuedFillSeqRef = useRef(0);
  const [queuedFillCommand, setQueuedFillCommand] = useState<QueuedQuestionFillCommand | null>(null);
  const [linkedQueuedByRequest, setLinkedQueuedByRequest] = useState<Record<string, Record<number, string>>>({});
  useEffect(() => {
    submittingQueuedAnswerRef.current = null;
    setSubmittingQueuedAnswer(null);
    setQueuedFillCommand(null);
    setLinkedQueuedByRequest({});
  }, [chatId]);
  const {
    chat: liveChat,
    transcript: liveTranscript,
    loading,
    loadingTranscript,
    isResyncing,
    resyncVersion,
    error,
    notFound,
    isActive,
    refreshChat,
    loadMoreTranscript,
    loadFullTranscript,
    loadToolCallDetails,
    applyChatSnapshot,
    markChatStarting,
    handleContinueFromHistory,
    isContinuingFromHistory,
  } = useChatLifecycle(chatId, !isEmbedded);
  const preservedSnapshotRef = useRef<{ chatId: string; chat: Chat; transcript: typeof liveTranscript } | null>(null);
  if (liveChat) {
    preservedSnapshotRef.current = { chatId, chat: liveChat, transcript: liveTranscript };
  } else if (preservedSnapshotRef.current && preservedSnapshotRef.current.chatId !== chatId) {
    preservedSnapshotRef.current = null;
  }
  const preservedSnapshot = isDeleting && !liveChat && preservedSnapshotRef.current?.chatId === chatId
    ? preservedSnapshotRef.current
    : null;
  const chat = preservedSnapshot ? preservedSnapshot.chat : liveChat;
  const transcript = preservedSnapshot ? preservedSnapshot.transcript : liveTranscript;
  const [readyChatId, setReadyChatId] = useState<string | null>(null);
  const contentReady = readyChatId === chatId;
  const hasChatContent = Boolean(chat && (!loading || transcript.revision));
  useEffect(() => {
    if (!hasChatContent || contentReady) {
      return;
    }
    if (
      typeof window === "undefined"
      || typeof window.requestAnimationFrame !== "function"
      || (typeof document !== "undefined" && document.visibilityState === "hidden")
    ) {
      startTransition(() => {
        setReadyChatId(chatId);
      });
      return;
    }
    // Let the route transition and header paint before mounting the full transcript.
    let frameId: number | null = window.requestAnimationFrame(() => {
      frameId = null;
      startTransition(() => {
        setReadyChatId(chatId);
      });
    });
    return () => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [chatId, contentReady, hasChatContent]);
  const noteChatPaint = useCallback(() => notePerformanceChatOpenPaint(chatId), [chatId]);
  usePerformanceContent("chat", !isEmbedded && contentView === "conversation"
    && Boolean(chat && transcript.revision) && contentReady && !activityVisible, transcript.position, transcriptPositionRevision, { onPaint: noteChatPaint });
  useEffect(() => {
    if (!isEmbedded && notFound && !isDeleting) {
      onMissingEntity?.();
    }
  }, [isDeleting, isEmbedded, notFound, onMissingEntity]);
  const openInspection = useCallback((view: ChatInspectionView, sideChatId?: string) => {
    if (isEmbedded) setEmbeddedInspectionView(view);
    else onOpenInspection?.(view, sideChatId);
  }, [isEmbedded, onOpenInspection]);
  const closeInspection = useCallback(() => {
    if (isEmbedded) setEmbeddedInspectionView(undefined);
    else onCloseInspection?.();
  }, [isEmbedded, onCloseInspection]);
  const handleCloseSheet = useCallback(() => {
    setSideChatView({ mode: "list" });
    closeInspection();
  }, [closeInspection]);
  useEffect(() => {
    if (isEmbedded || !initialSideChatId || handledInitialSideChatIdRef.current === initialSideChatId) {
      return;
    }
    handledInitialSideChatIdRef.current = initialSideChatId;
    setSideChatView({ mode: "chat", sideChatId: initialSideChatId });
    openInspection("side_chat", initialSideChatId);
  }, [initialSideChatId, isEmbedded, openInspection]);
  const embeddedWorkspaceId = isEmbedded ? getChatInspectionWorkspaceId(chat) : undefined;
  const chatCapabilities = chat?.state.harness?.capabilities;
  const nativeActivityAvailable = Boolean(chatCapabilities && chatCapabilities.activity !== "unavailable");
  const conversationVisible = contentView === "conversation" && !activityVisible;
  const saved = useSavedSubagents("chat", chatId, {
    enabled: Boolean(chat && (!nativeActivityAvailable || activityVisible)),
  });
  const sideChatsEnabled = !isEmbedded && Boolean(chat && !isSideChat(chat));
  const canCreateSideChat = Boolean(sideChatsEnabled && !readOnly && chat?.state.session?.id);
  const sideChatsQuery = useLiveQuery<Chat[]>({
    enabled: sideChatsEnabled,
    load: async (signal) => (await apiRequest<{ sideChats: Chat[] }>(`/api/chats/${encodeURIComponent(chatId)}/side-chats`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
      action: "Fetch side chats",
      fallbackMessage: "Failed to load side chats",
    })).sideChats,
    deps: [chatId],
    realtime: { resources: ["chats"] },
  });
  const sideChats = sideChatsQuery.data ?? [];
  const sheetOpen = inspection === "info"
    || inspection === "activity"
    || (sideChatsEnabled && inspection === "side_chat");
  const sheetTab: "info" | "activity" | "side_chat" = inspection === "activity"
    ? "activity"
    : sideChatsEnabled && inspection === "side_chat"
      ? "side_chat"
      : "info";
  const hasSubagentChats = saved.childChats.length > 0 || saved.items.length > 0;
  const showSheetTabs = sideChatsEnabled || nativeActivityAvailable || hasSubagentChats || sheetTab === "activity";
  const sheetTitle = sheetTab === "activity"
    ? "Activity"
    : sheetTab === "side_chat"
      ? "Side chat"
      : "Info";
  const headerActions = useMemo(() => {
    const activity = harnessActivityActions({
      capabilities: chatCapabilities,
      hasSubagentChats,
      onOpenActivity: () => openInspection("activity"),
      embeddedChat: isEmbedded,
    });
    if (!isEmbedded) {
      return {
        primary: [chatInfoAction(() => openInspection("info"), { quick: true })],
        ...(hasSubagentChats && !nativeActivityAvailable ? { overflow: activity } : {}),
      };
    }
    return {
      overflow: [
        ...chatInspectionViewActions(openInspection),
        ...activity,
        ...chatWorkspaceNavigationActions(
          embeddedWorkspaceId,
          (workspaceId) => replaceWebAppRoute({ view: "workspace", workspaceId }),
        ),
      ],
    };
  }, [
    isEmbedded,
    embeddedWorkspaceId,
    chatCapabilities,
    hasSubagentChats,
    nativeActivityAvailable,
    openInspection,
  ]);
  const voice = useConversationVoice();
  const liveVoiceBusy = useLiveVoiceBusy();
  const voicePlayback = useVoicePlayback();
  const playReadAloud = voicePlayback.play;
  const handleReadAloud = useCallback((messageId: string): void => {
    if (liveVoiceBusy) {
      notifyError("End Live voice before using read aloud.");
      return;
    }
    if (!voice.capabilities.text.validated) {
      notifyError("The text provider must be configured and validated for summaries.");
      return;
    }
    if (!voice.speechAvailable) {
      notifyError("Local speech is not supported on this server.");
      return;
    }
    void playReadAloud(chatId, messageId);
  }, [
    chatId,
    notifyError,
    playReadAloud,
    voice.capabilities.text.validated,
    voice.speechAvailable,
    liveVoiceBusy,
  ]);
  const chatWorkspace = useMemo(() => {
    if (previewWorkspace) return previewWorkspace;
    if (!chat || !isWorkspaceChat(chat)) return undefined;
    const wsId = getChatWorkspaceId(chat);
    return workspaces?.find((entry) => entry.id === wsId);
  }, [chat, previewWorkspace, workspaces]);
  const composerProps = useChatComposerAdapter({
    chat,
    chatId,
    workspace: chatWorkspace,
    transcriptMessages: transcript.messages,
    isEmbedded,
    isActive,
    isExternallyBusy,
    onChatSnapshot: applyChatSnapshot,
    markChatStarting,
    refreshChat,
    onSendMessage,
    voice: voice.composer,
  });

  useEffect(() => {
    if (
      pendingEditQueuedMessageId
      && !chat?.state.queuedMessages?.some((entry) => entry.id === pendingEditQueuedMessageId)
    ) {
      setPendingEditQueuedMessageId(null);
    }
  }, [chat?.state.queuedMessages, pendingEditQueuedMessageId]);

  const transcriptMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of transcript.messages) {
      ids.add(message.id);
    }
    for (const message of chat?.state.messages ?? []) {
      ids.add(message.id);
    }
    return ids;
  }, [chat?.state.messages, transcript.messages]);

  const questionTargets = useMemo(
    () => getEligibleQueuedQuestionTargets(chat?.state.harness?.questions),
    [chat?.state.harness?.questions],
  );

  const linkedQuestionTargets = useMemo(() => {
    const map = new Map<string, LinkedQueuedQuestionTarget>();
    const targetByKey = new Map(
      questionTargets.map((target) => [`${target.requestId}:${target.questionIndex}`, target]),
    );
    for (const [requestId, byQuestion] of Object.entries(linkedQueuedByRequest)) {
      for (const [rawIndex, queuedMessageId] of Object.entries(byQuestion)) {
        const target = targetByKey.get(`${requestId}:${rawIndex}`);
        if (!target) {
          continue;
        }
        map.set(queuedMessageId, {
          requestId,
          questionIndex: target.questionIndex,
          shortLabel: target.shortLabel,
        });
      }
    }
    return map;
  }, [linkedQueuedByRequest, questionTargets]);

  const handleLinkedQueuedMessagesChange = useCallback(
    (
      requestId: string,
      links: ReadonlyArray<{ questionIndex: number; queuedMessageId: string }>,
    ): void => {
      setLinkedQueuedByRequest((current) => {
        const existing = current[requestId];
        if (links.length === 0) {
          if (!existing) {
            return current;
          }
          const { [requestId]: _removed, ...rest } = current;
          return rest;
        }
        if (
          existing
          && Object.keys(existing).length === links.length
          && links.every((entry) => existing[entry.questionIndex] === entry.queuedMessageId)
        ) {
          return current;
        }
        const nextByQuestion: Record<number, string> = {};
        for (const entry of links) {
          nextByQuestion[entry.questionIndex] = entry.queuedMessageId;
        }
        return {
          ...current,
          [requestId]: nextByQuestion,
        };
      });
    },
    [],
  );

  const handleDirectSubmitQueuedAnswer = useCallback(async (
    requestId: string,
    queuedMessage: QueuedChatMessage,
  ): Promise<void> => {
    if (readOnly || submittingQueuedAnswerRef.current || editingQueuedMessageRef.current) {
      return;
    }

    const submitChatId = chatId;
    const token = { chatId: submitChatId, queuedMessageId: queuedMessage.id, requestId };
    submittingQueuedAnswerRef.current = token;
    setSubmittingQueuedAnswer({ queuedMessageId: queuedMessage.id, requestId });
    try {
      const nextChat = await submitQueuedMessageAsQuestionAnswer({
        chatId: submitChatId,
        requestId,
        queuedMessage,
      });
      if (submittingQueuedAnswerRef.current === token) {
        applyChatSnapshot(nextChat);
      }
    } catch (submitError) {
      notifyError(getChatErrorMessage(submitError));
      void refreshChat();
    } finally {
      if (submittingQueuedAnswerRef.current === token) {
        submittingQueuedAnswerRef.current = null;
        setSubmittingQueuedAnswer(null);
      }
    }
  }, [applyChatSnapshot, chatId, notifyError, readOnly, refreshChat]);

  const handleFillQueuedAnswer = useCallback((
    requestId: string,
    questionIndex: number,
    queuedMessage: QueuedChatMessage,
  ): void => {
    if (readOnly || submittingQueuedAnswerRef.current || editingQueuedMessageRef.current) {
      return;
    }
    queuedFillSeqRef.current += 1;
    setQueuedFillCommand({
      nonce: queuedFillSeqRef.current,
      requestId,
      questionIndex,
      queuedMessage,
    });
  }, [readOnly]);

  const handleUseQueuedMessageAsAnswer = useCallback((
    queuedMessage: QueuedChatMessage,
    target: QueuedQuestionAnswerTarget,
  ): void => {
    if (readOnly || submittingQueuedAnswerRef.current || editingQueuedMessageRef.current) {
      return;
    }
    if (target.directSubmit && canDirectSubmitQueuedMessageForQuestion(queuedMessage, target.question)) {
      void handleDirectSubmitQueuedAnswer(target.requestId, queuedMessage);
      return;
    }
    handleFillQueuedAnswer(target.requestId, target.questionIndex, queuedMessage);
  }, [handleDirectSubmitQueuedAnswer, handleFillQueuedAnswer, readOnly]);

  const performEditQueuedMessage = useCallback(async (queuedMessageId: string): Promise<void> => {
    if (
      readOnly
      || editingQueuedMessageRef.current
      || submittingQueuedAnswerRef.current
      || composerRef.current?.isBusy()
    ) {
      return;
    }

    const editChatId = chatId;
    const editToken = { chatId: editChatId, queuedMessageId };
    editingQueuedMessageRef.current = editToken;
    setEditingQueuedMessageId(queuedMessageId);
    try {
      const response = await apiRequest<{ queuedMessage: QueuedChatMessage; chat: Chat }>(
        `/api/chats/${encodeURIComponent(editChatId)}/queued-messages/${encodeURIComponent(queuedMessageId)}/edit`,
        {
          method: "POST",
          action: "Edit queued chat message",
          fallbackMessage: "Failed to edit queued message",
        },
      );
      const restoredMessage = response.queuedMessage.transcriptMessage?.content
        ?? response.queuedMessage.content;
      const restoredRawAttachments = response.queuedMessage.attachments ?? [];

      // Persist immediately so switching chats or closing the view before the response arrives never loses the edited draft.
      saveStoredConversationComposerDraft(`chat:${editChatId}`, {
        message: restoredMessage,
        attachments: restoredRawAttachments,
      });

      applyChatSnapshot(response.chat);
      const restoredAttachments = createRestoredComposerAttachments(restoredRawAttachments);
      if (!composerRef.current) {
        revokeComposerAttachments(restoredAttachments);
        return;
      }
      composerRef.current.restoreDraft({
        message: restoredMessage,
        attachments: restoredAttachments,
      });
    } catch (editError) {
      notifyError(getChatErrorMessage(editError));
      void refreshChat();
    } finally {
      if (editingQueuedMessageRef.current === editToken) {
        editingQueuedMessageRef.current = null;
      }
      setEditingQueuedMessageId((current) => (current === queuedMessageId ? null : current));
    }
  }, [applyChatSnapshot, chatId, notifyError, readOnly, refreshChat]);

  const handleRequestEditQueuedMessage = useCallback((queuedMessageId: string): void => {
    if (
      readOnly
      || editingQueuedMessageRef.current
      || submittingQueuedAnswerRef.current
      || composerRef.current?.isBusy()
    ) {
      return;
    }
    if (composerRef.current?.hasDraft()) {
      setPendingEditQueuedMessageId(queuedMessageId);
      return;
    }
    void performEditQueuedMessage(queuedMessageId);
  }, [performEditQueuedMessage, readOnly]);

  const createSideChatRequest = useCallback(async (
    submission: ConversationComposerSubmission,
  ): Promise<Chat> => {
    const uploadedAttachments = submission.attachments.length > 0
      ? await uploadComposerAttachments(
          `/api/chats/${encodeURIComponent(chatId)}`,
          submission.attachments,
        )
      : [];
    const { sideChat: created } = await apiRequest<{ sideChat: Chat }>(`/api/chats/${encodeURIComponent(chatId)}/side-chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(submission.message ? { message: submission.message } : {}),
        ...(submission.model ? { model: submission.model } : {}),
        ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
        ...(submission.submissionId ? { submissionId: submission.submissionId } : {}),
      }),
      action: "Create side chat",
      fallbackMessage: "Failed to create side chat",
    });
    return created;
  }, [chatId]);

  const handleSendAsSideChatFromComposer = useCallback(async (
    submission: ConversationComposerSubmission,
  ): Promise<boolean> => {
    if (!canCreateSideChat) {
      return false;
    }
    try {
      await createSideChatRequest(submission);
      void sideChatsQuery.refresh();
      notifyInfo("Sent to side chat");
      return true;
    } catch (createError) {
      const errorMessage = getChatErrorMessage(createError);
      notifyError(errorMessage);
      throw new Error(errorMessage);
    }
  }, [canCreateSideChat, createSideChatRequest, notifyError, notifyInfo, sideChatsQuery]);

  const handleSubmitSideChatDraft = useCallback(async (
    submission: ConversationComposerSubmission,
  ): Promise<boolean> => {
    if (!canCreateSideChat || creatingSideChat) {
      return false;
    }
    setCreatingSideChat(true);
    try {
      const created = await createSideChatRequest(submission);
      void sideChatsQuery.refresh();
      setSideChatView({ mode: "chat", sideChatId: created.config.id });
      openInspection("side_chat");
      return true;
    } catch (createError) {
      notifyError(getChatErrorMessage(createError));
      return false;
    } finally {
      setCreatingSideChat(false);
    }
  }, [canCreateSideChat, createSideChatRequest, creatingSideChat, notifyError, openInspection, sideChatsQuery]);

  const handleMoveQueuedToSideChat = useCallback(async (queuedMessageId: string): Promise<void> => {
    if (!canCreateSideChat || movingToSideChatId !== null || editingQueuedMessageRef.current) {
      return;
    }
    setMovingToSideChatId(queuedMessageId);
    try {
      const response = await apiRequest<{ sideChat: Chat; parentChat: Chat }>(
        `/api/chats/${encodeURIComponent(chatId)}/queued-messages/${encodeURIComponent(queuedMessageId)}/move-to-side-chat`,
        {
          method: "POST",
          action: "Move queued message to side chat",
          fallbackMessage: "Failed to move queued message to side chat",
        },
      );
      applyChatSnapshot(response.parentChat);
      void sideChatsQuery.refresh();
      notifyInfo("Moved to side chat");
    } catch (moveError) {
      notifyError(getChatErrorMessage(moveError));
      void refreshChat();
    } finally {
      setMovingToSideChatId((current) => (current === queuedMessageId ? null : current));
    }
  }, [
    applyChatSnapshot,
    canCreateSideChat,
    chatId,
    movingToSideChatId,
    notifyError,
    notifyInfo,
    refreshChat,
    sideChatsQuery,
  ]);

  const canRetrySideChatQueued = Boolean(
    !readOnly
    && chat?.config.scope === "side_chat"
    && chat.config.parentChatId
    && (chat.state.status === "failed" || chat.state.status === "stopped")
    && (chat.state.queuedMessages ?? []).some((entry) => !isDraftQueuedMessage(entry)),
  );

  const handleRetrySideChatBootstrap = useCallback(async (): Promise<void> => {
    const parentId = chat?.config.parentChatId;
    if (!canRetrySideChatQueued || !parentId || retryingSideChatBootstrap) {
      return;
    }
    setRetryingSideChatBootstrap(true);
    try {
      const response = await apiRequest<{ sideChat: Chat }>(
        `/api/chats/${encodeURIComponent(parentId)}/side-chats/${encodeURIComponent(chatId)}/retry`,
        {
          method: "POST",
          action: "Retry side chat",
          fallbackMessage: "Failed to retry side chat",
        },
      );
      applyChatSnapshot(response.sideChat);
    } catch (retryError) {
      notifyError(getChatErrorMessage(retryError));
      void refreshChat();
    } finally {
      setRetryingSideChatBootstrap(false);
    }
  }, [applyChatSnapshot, canRetrySideChatQueued, chat?.config.parentChatId, chatId, notifyError, refreshChat, retryingSideChatBootstrap]);

  const handleConfirmDeleteSideChat = useCallback(async (): Promise<void> => {
    const target = pendingDeleteSideChat;
    if (!target || readOnly || deletingSideChatId !== null) {
      return;
    }
    const targetId = target.config.id;
    setDeletingSideChatId(targetId);
    try {
      await apiRequest(`/api/chats/${encodeURIComponent(chatId)}/side-chats/${encodeURIComponent(targetId)}`, {
        method: "DELETE",
        action: "Delete side chat",
        fallbackMessage: "Failed to delete side chat",
      });
      setPendingDeleteSideChat(null);
      setSideChatView((current) => (
        current.mode === "chat" && current.sideChatId === targetId
          ? { mode: "list" }
          : current
      ));
      await sideChatsQuery.refresh();
    } catch (deleteError) {
      notifyError(getChatErrorMessage(deleteError));
    } finally {
      setDeletingSideChatId((current) => (current === targetId ? null : current));
    }
  }, [chatId, deletingSideChatId, notifyError, pendingDeleteSideChat, readOnly, sideChatsQuery]);
  const chatWorkingDirectory = chat?.state.worktree?.worktreePath
    ?? (chat?.state.worktree?.group ? "" : chat?.config.directory ?? "");
  const linkedChatId = chat?.config.id;
  const executionHost = chat?.config.source?.kind === "execution_host"
    ? chat.config.source.executionHost.host
    : undefined;
  const executionHostKind = executionHost?.kind;
  const fileExplorerTargetId = chat
    ? executionHost
      ? getExecutionHostSourceId(executionHost)
      : getChatWorkspaceId(chat)
    : undefined;
  const fileLinkContext = useMemo<TranscriptFileLinkContext | undefined>(() => {
    if (!linkedChatId || !fileExplorerTargetId || !chatWorkingDirectory) {
      return undefined;
    }

    const getCodeExplorerRoute = ({
      path,
      startDirectory,
      kind,
    }: TranscriptFileLinkTarget): WebAppRoute => (
      {
        view: "code-explorer",
        contentType: "chat",
        chatId: linkedChatId,
        startDirectory,
        filePath: kind === "directory" ? undefined : path,
      }
    );
    const fileExplorerTarget = executionHostKind
      ? {
          type: "executionHost" as const,
          id: fileExplorerTargetId,
          kind: executionHostKind,
          startDirectory: chatWorkingDirectory,
        }
      : {
            type: "workspace" as const,
            id: fileExplorerTargetId,
            startDirectory: chatWorkingDirectory,
          };

    return {
      fileExplorerTarget,
      rootDirectory: chatWorkingDirectory,
      getFileHref: (target: TranscriptFileLinkTarget) => (
        appAbsoluteUrl(routeToHash(getCodeExplorerRoute(target)))
      ),
      openFile: (target: TranscriptFileLinkTarget) => {
        replaceWebAppRoute(getCodeExplorerRoute(target));
      },
      onFileOpenError: notifyError,
    };
  }, [linkedChatId, fileExplorerTargetId, executionHostKind, chatWorkingDirectory, notifyError]);

  if (loading && (!chat || !transcript.revision)) {
    return <ChatLoadingState routePending={!isEmbedded} />;
  }

  if (!chat) {
    if (notFound && onMissingEntity && !isEmbedded) {
      return null;
    }
    if (isEmbedded) {
      return (
        <div className="flex h-full min-h-0 flex-col">
          <div className="p-6 text-sm text-gray-500 dark:text-gray-400">
            {error ?? "Chat not found"}
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="p-6">
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-gray-900 dark:text-gray-100">Not found</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{error ?? "Chat not found"}</p>
          </div>
        </div>
      </div>
    );
  }

  if (!contentReady) {
    return <ChatLoadingState routePending={!isEmbedded} />;
  }

  const authBannerTarget = (() => {
    if (chat.state.error?.code !== "harness_authentication_required") {
      return null;
    }
    const hostRef = chat.config.source?.kind === "execution_host"
      ? chat.config.source.executionHost.host
      : (chat.config.executionHostBinding?.host ?? chatWorkspace?.executionHostBinding.host ?? null);
    const resolvedProvider = resolveChatProvider(chat, chatWorkspace);
    if (!hostRef || !resolvedProvider) {
      return null;
    }
    const matchedHost = executionHosts.find((entry) => executionHostRefsEqual(entry.ref, hostRef));
    return {
      host: hostRef,
      hostName: matchedHost?.name ?? chatWorkspace?.name,
      providerID: resolvedProvider,
    };
  })();

  return (
    <>
      {!suppressHeaderActions && <ChatHeaderActionsBridge actions={headerActions} />}
      <HarnessEntityView
        entityId={chatId}
        saved={saved}
        snapshot={chat.state.harness?.activity}
        inputs={chat.state.harness?.inputs}
        onInputUpdated={refreshChat}
        footer={<>
              <fieldset disabled={readOnly} className="min-w-0 shrink-0">
                {authBannerTarget ? (
                  <div className="px-4 py-2">
                    <div className="mx-auto max-w-4xl">
                      <ProviderAuthBanner
                        host={authBannerTarget.host}
                        hostName={authBannerTarget.hostName}
                        providerID={authBannerTarget.providerID}
                        forceVisible
                        readOnly={readOnly}
                        onAuthenticated={() => void refreshChat()}
                      />
                    </div>
                  </div>
                ) : null}
                <ChatMcpAuthBanner
                  workspaceId={isWorkspaceChat(chat) ? getChatWorkspaceId(chat) : null}
                  readOnly={readOnly}
                />
                <ChatPermissionPanel
                  chatId={chatId}
                  requests={chat.state.pendingPermissionRequests ?? []}
                  onChatSnapshot={applyChatSnapshot}
                />
              </fieldset>
              <ChatQueuedMessagesPanel
                chatId={chatId}
                chatStatus={chat.state.status}
                messages={chat.state.queuedMessages ?? []}
                harness={chat.state.harness}
                canSteer={!readOnly && chat.state.status === "streaming"}
                onEdit={!readOnly && composerProps ? handleRequestEditQueuedMessage : undefined}
                editingId={editingQueuedMessageId}
                editDisabled={voice.composer.status !== "idle"}
                onMoveToSideChat={canCreateSideChat ? (id) => void handleMoveQueuedToSideChat(id) : undefined}
                movingToSideChatId={movingToSideChatId}
                onRetryQueued={canRetrySideChatQueued ? () => void handleRetrySideChatBootstrap() : undefined}
                retryingQueued={retryingSideChatBootstrap}
                planningKickoffMessageId={chat.config.planningKickoffMessageId}
                transcriptMessageIds={transcriptMessageIds}
                questionTargets={questionTargets}
                linkedQuestionTargets={linkedQuestionTargets}
                submittingAnswerMessageId={submittingQueuedAnswer?.queuedMessageId ?? null}
                onUseAsQuestionAnswer={!readOnly ? handleUseQueuedMessageAsAnswer : undefined}
                onRefresh={refreshChat}
                onChatSnapshot={applyChatSnapshot}
                readOnly={readOnly}
              />
              {!readOnly && composerProps && (
                <ConversationComposer
                  ref={composerRef}
                  {...composerProps}
                  onSubmitAsSideChat={canCreateSideChat ? handleSendAsSideChatFromComposer : undefined}
                  disabled={Boolean(composerProps.disabled) || editingQueuedMessageId !== null}
                  questionAnswerInputFocused={conversationVisible && questionAnswerInputFocused}
                />
              )}
              <ConfirmDialog
                open={pendingEditQueuedMessageId !== null}
                title="Replace current draft?"
                message="Your current composer draft will be discarded."
                confirmLabel="Replace"
                loading={editingQueuedMessageId !== null}
                onCancel={() => setPendingEditQueuedMessageId(null)}
                onConfirm={() => {
                  const targetId = pendingEditQueuedMessageId;
                  setPendingEditQueuedMessageId(null);
                  if (targetId) {
                    void performEditQueuedMessage(targetId);
                  }
                }}
              />
              <ConfirmDialog
                open={pendingDeleteSideChat !== null}
                title="Delete side chat?"
                message={pendingDeleteSideChat ? `Delete "${pendingDeleteSideChat.config.name}"?` : ""}
                confirmLabel="Delete"
                danger
                loading={deletingSideChatId !== null}
                onCancel={() => setPendingDeleteSideChat(null)}
                onConfirm={() => void handleConfirmDeleteSideChat()}
              />
              <VoicePlaybackOverlay
                recovery={voicePlayback.playbackRecovery}
                onPlay={voicePlayback.retryPlayback}
                onCancel={voicePlayback.stop}
              />
            </>}
          >
            <Modal
              isOpen={sheetOpen}
              title={sheetTitle}
              titleContent={showSheetTabs ? (
                <Tabs
                  className="clanky-chat-sheet-tabs"
                  ariaLabel="Chat panel"
                  panelIdPrefix={sheetPanelIdPrefix}
                  value={sheetTab}
                  onChange={(nextTab) => {
                    if (nextTab === "info" || nextTab === "activity" || nextTab === "side_chat") {
                      openInspection(nextTab);
                    }
                  }}
                  tabs={[
                    { id: "info", label: "Info" },
                    ...(nativeActivityAvailable || hasSubagentChats || sheetTab === "activity"
                      ? [{ id: "activity", label: "Activity" }]
                      : []),
                    ...(sideChatsEnabled ? [{ id: "side_chat", label: "Side chat" }] : []),
                  ]}
                />
              ) : undefined}
              className="clanky-chat-sheet"
              onClose={handleCloseSheet}
            >
              <div
                id={showSheetTabs ? `${sheetPanelIdPrefix}-${sheetTab}` : undefined}
                role={showSheetTabs ? "tabpanel" : undefined}
                aria-label={showSheetTabs ? sheetTitle : undefined}
                className={sheetTab === "activity" || sheetTab === "side_chat" ? "h-full min-h-0" : undefined}
              >
                {sheetTab === "activity" ? (
                  <HarnessActivityPage
                    key={`chat:${chatId}`}
                    kind="chat"
                    entityId={chatId}
                    saved={saved}
                    workspaces={workspaces}
                    snapshot={chat.state.harness?.activity}
                    capabilities={chat.state.harness?.capabilities}
                    inputs={chat.state.harness?.inputs}
                    binding={chat.state.session?.binding}
                    fileLinkContext={fileLinkContext}
                    onInputUpdated={refreshChat}
                  />
                ) : sheetTab === "side_chat" ? (
                  sideChatView.mode === "list" ? (
                    <SideChatDirectory
                      sideChats={sideChats}
                      loading={sideChatsQuery.loading}
                      activeSideChatId={null}
                      canCreate={canCreateSideChat}
                      readOnly={readOnly}
                      deletingSideChatId={deletingSideChatId}
                      onSelectSideChat={(sideChatId) => {
                        setSideChatView({ mode: "chat", sideChatId });
                      }}
                      onStartNewSideChat={() => {
                        setSideChatView({ mode: "draft" });
                      }}
                      onRequestDeleteSideChat={(target) => setPendingDeleteSideChat(target)}
                    />
                  ) : (
                    <SideChatSurface
                      parentChat={chat}
                      sideChats={sideChats}
                      surfaceState={sideChatView}
                      canCreate={canCreateSideChat}
                      readOnly={readOnly}
                      creatingSideChat={creatingSideChat}
                      deletingSideChatId={deletingSideChatId}
                      modelWorkspaceId={composerProps?.modelWorkspaceId}
                      modelAdapter={composerProps?.modelAdapter}
                      modelCatalogKey={composerProps?.modelCatalogKey}
                      loadModels={composerProps?.loadModels}
                      onBackToList={() => {
                        setSideChatView({ mode: "list" });
                        openInspection("side_chat");
                      }}
                      onStartNewDraft={() => setSideChatView({ mode: "draft" })}
                      onSubmitDraft={handleSubmitSideChatDraft}
                      onRequestDeleteSideChat={(target) => setPendingDeleteSideChat(target)}
                      renderSideChat={(sideChatId) => (
                        <ChatDetails
                          key={`side-chat:${sideChatId}`}
                          chatId={sideChatId}
                          embedded
                          suppressHeaderActions
                          workspaces={workspaces}
                          previewWorkspace={previewWorkspace}
                          executionHosts={executionHosts}
                        />
                      )}
                    />
                  )
                ) : (
                  <ChatInfo
                    chat={chat}
                    workspace={previewWorkspace}
                    hostName={executionHosts.find((entry) => executionHost && executionHostRefsEqual(entry.ref, executionHost))?.name}
                    onChatSnapshot={applyChatSnapshot}
                  />
                )}
              </div>
            </Modal>
      {contentView !== "conversation" ? (
        <BackBar
          label="Back to chat"
          onBack={closeInspection}
        />
      ) : chat.config.agentProfile ? (
        <div className="flex items-center gap-2 border-b border-(--wapp-border) px-4 py-1.5 text-xs text-(--wapp-muted)">
          <span className="truncate font-medium text-(--wapp-fg)">{chat.config.agentProfile.name}</span>
          {chat.config.agentProfile.automationStep ? (
            <span className="truncate">· {chat.config.agentProfile.automationStep}</span>
          ) : null}
        </div>
      ) : null}
      {!readOnly && <ChatHistoryRecoveryAction
        chat={chat}
        isPending={isContinuingFromHistory}
        onContinue={handleContinueFromHistory}
      />}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          className={`absolute inset-0 flex min-h-0 min-w-0 flex-col ${contentView !== "conversation" ? "invisible" : ""}`}
          data-clanky-chat
          inert={contentView !== "conversation" || undefined}
          aria-hidden={contentView !== "conversation" || undefined}
        >
          <ChatTranscript
            chat={chat}
            previewScope={readOnly || isEmbedded ? undefined : getChatPreviewScope(chat, previewWorkspace, executionHosts)}
            transcript={transcript}
            lifecycleError={error}
            hideAuthError={Boolean(authBannerTarget)}
            isActive={isActive}
            toolPathDisplayRoot={chatWorkingDirectory}
            fileLinkContext={fileLinkContext}
            onLoadToolDetails={loadToolCallDetails}
            onLoadMoreTranscript={loadMoreTranscript}
            onLoadFullTranscript={loadFullTranscript}
            loadingTranscript={loadingTranscript}
            isResyncing={isResyncing}
            resyncVersion={resyncVersion}
            onChatSnapshot={applyChatSnapshot}
            onQuestionAnswerFocusChange={setQuestionAnswerInputFocused}
            transcriptionAvailable={voice.composer.available && conversationVisible}
            onReadAloud={handleReadAloud}
            readAloudAvailable={
              voice.speechAvailable && !liveVoiceBusy
              && voice.capabilities.text.validated
            }
            playingReadAloudKey={voicePlayback.playingKey}
            readAloudStatus={voicePlayback.status === "idle" ? null : voicePlayback.status}
            transcriptMessageIds={transcriptMessageIds}
            queuedFillCommand={queuedFillCommand}
            linkedQuestionTargets={linkedQuestionTargets}
            externalSubmittingRequestId={submittingQueuedAnswer?.requestId ?? null}
            onDirectSubmitQueuedAnswer={!readOnly ? handleDirectSubmitQueuedAnswer : undefined}
            onFillQueuedAnswer={!readOnly ? handleFillQueuedAnswer : undefined}
            onLinkedQueuedMessagesChange={handleLinkedQueuedMessagesChange}
          />
        </div>
        {visitedViews.plan || contentView === "plan" ? (
          <div
            className={`dark-scrollbar absolute inset-0 min-w-0 overflow-x-hidden overflow-y-auto ${contentView !== "plan" ? "invisible" : ""}`}
            inert={contentView !== "plan" || undefined}
            aria-hidden={contentView !== "plan" || undefined}
            data-testid="chat-plan-view"
          >
            <ChatPlanView chatId={chatId} visible={contentView === "plan"} active={isActive} />
          </div>
        ) : null}
        {visitedViews.diff || contentView === "diff" ? (
          <div
            className={`dark-scrollbar absolute inset-0 min-w-0 overflow-x-hidden overflow-y-auto ${contentView !== "diff" ? "invisible" : ""}`}
            inert={contentView !== "diff" || undefined}
            aria-hidden={contentView !== "diff" || undefined}
            data-testid="chat-diff-view"
          >
            <ChatDiffView chatId={chatId} visible={contentView === "diff"}
              active={isActive} group={chat?.state.worktree?.group} groupReady={Boolean(chat?.state.worktree?.worktreePath)} />
          </div>
        ) : null}
      </div>
          </HarnessEntityView>
    </>
  );
}
