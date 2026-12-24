import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type TranscriptFileLinkContext, type TranscriptFileLinkTarget } from "./log-viewer";
import {
  getChatWorkspaceId,
  getExecutionHostSourceId,
  isWorkspaceChat,
  type Chat,
  type ExecutionHostDescriptor,
  type QueuedChatMessage,
  type Workspace,
} from "@/shared";
import { apiRequest } from "../lib/api-client";
import { saveStoredConversationComposerDraft } from "../lib/conversation-composer-drafts";
import {
  createRestoredComposerAttachments,
  revokeComposerAttachments,
} from "../lib/image-attachments";
import { appAbsoluteUrl } from "../lib/public-path";
import { ConfirmDialog, LoadingState, Modal, replaceWebAppRoute, routeToHash, useHeaderActions, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import { getChatErrorMessage, useChatLifecycle } from "./chat-details/chat-lifecycle";
import {
  ConversationComposer,
  useConversationVoice,
  type ConversationComposerHandle,
} from "./conversation-composer";
import { useChatComposerAdapter } from "./chat-details/chat-composer-adapter";
import {
  ChatPermissionPanel,
  ChatQueuedMessagesPanel,
} from "./chat-details/chat-support-panels";
import { ChatMcpAuthBanner } from "./chat-details/chat-mcp-auth-banner";
import { ProviderAuthBanner } from "./provider-auth";
import { createAgentSettings, isAgentProvider, type AgentProvider } from "@/shared/settings";
import { executionHostRefsEqual } from "@/shared/execution-host";
import { ChatTranscript } from "./chat-details/chat-transcript";
import { getChatPreviewScope } from "./chat-details/chat-preview-links";
import { ChatHistoryRecoveryAction } from "./chat-details/chat-history-recovery-action";
import { BackBar } from "./common";
import { HarnessEntityView } from "./harness-activity";
import { harnessActivityActions } from "./app-shell/harness-actions";
import { useSavedSubagents } from "./use-saved-subagents";
import { ChatDiffView, ChatPlanView } from "./chat-details/chat-inspection";
import { ChatInfo } from "./chat-details/chat-info";
import {
  chatInspectionViewActions,
  chatWorkspaceNavigationActions,
  getChatInspectionWorkspaceId,
  type ChatInspectionView,
} from "./chat-details/chat-inspection-actions";
import type { ChatSendMessageHandler } from "./chat-details/types";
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

export function ChatDetails({
  chatId,
  inspectionView,
  onCloseInspection,
  embedded = false,
  isExternallyBusy = false,
  onSendMessage,
  showActivity = false,
  onCloseActivity,
  onOpenActivity,
  onMissingEntity,
  isVisible = true,
  previewWorkspace,
  workspaces,
  executionHosts = [],
}: {
  chatId: string;
  inspectionView?: ChatInspectionView;
  onCloseInspection?: () => void;
  embedded?: boolean;
  isExternallyBusy?: boolean;
  onSendMessage?: ChatSendMessageHandler;
  showActivity?: boolean;
  onCloseActivity?: () => void;
  onOpenActivity?: () => void;
  onMissingEntity?: () => void;
  isVisible?: boolean;
  previewWorkspace?: Workspace;
  workspaces?: readonly Workspace[];
  executionHosts?: readonly ExecutionHostDescriptor[];
}) {
  const { error: notifyError } = useToast();
  const readOnly = useWorkspaceReadOnly();
  const isEmbedded = embedded;
  const [embeddedActivity, setEmbeddedActivity] = useState(false);
  const [embeddedInspectionView, setEmbeddedInspectionView] = useState<ChatInspectionView>();
  const inspection = isEmbedded ? embeddedInspectionView : inspectionView;
  const contentView = inspection === "plan" || inspection === "diff" ? inspection : "conversation";
  const [visitedViews, setVisitedViews] = useState({ plan: false, diff: false });
  useEffect(() => {
    if (contentView !== "conversation") {
      setVisitedViews((current) => current[contentView] ? current : { ...current, [contentView]: true });
    }
  }, [contentView]);
  const [questionAnswerInputFocused, setQuestionAnswerInputFocused] = useState(false);
  const composerRef = useRef<ConversationComposerHandle>(null);
  const activeChatIdRef = useRef(chatId);
  activeChatIdRef.current = chatId;
  const editingQueuedMessageRef = useRef<{ chatId: string; queuedMessageId: string } | null>(null);
  const [editingQueuedMessageId, setEditingQueuedMessageId] = useState<string | null>(null);
  const [pendingEditQueuedMessageId, setPendingEditQueuedMessageId] = useState<string | null>(null);
  useEffect(() => {
    setQuestionAnswerInputFocused(false);
    setPendingEditQueuedMessageId(null);
    setEditingQueuedMessageId(null);
    editingQueuedMessageRef.current = null;
  }, [chatId]);
  const {
    chat,
    transcript,
    loading,
    loadingTranscript,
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
  const noteChatPaint = useCallback(() => notePerformanceChatOpenPaint(chatId), [chatId]);
  usePerformanceContent("chat", !isEmbedded && isVisible !== false && contentView === "conversation"
    && Boolean(chat && transcript.revision) && !showActivity, transcript.position, transcriptPositionRevision, { onPaint: noteChatPaint });
  useEffect(() => {
    if (!isEmbedded && notFound) {
      onMissingEntity?.();
    }
  }, [isEmbedded, notFound, onMissingEntity]);
  const openActivity = useCallback(() => {
    if (isEmbedded) setEmbeddedActivity(true);
    else onOpenActivity?.();
  }, [isEmbedded, onOpenActivity]);
  const showEmbeddedInspection = useCallback((view?: ChatInspectionView) => {
    setEmbeddedActivity(false);
    onCloseActivity?.();
    setEmbeddedInspectionView(view);
  }, [onCloseActivity]);
  const embeddedWorkspaceId = isEmbedded ? getChatInspectionWorkspaceId(chat) : undefined;
  const chatCapabilities = chat?.state.harness?.capabilities;
  const nativeActivityAvailable = Boolean(chatCapabilities && chatCapabilities.activity !== "unavailable");
  const activityVisible = isVisible && (showActivity || (isEmbedded && embeddedActivity));
  const conversationVisible = isVisible && contentView === "conversation" && !activityVisible;
  const saved = useSavedSubagents("chat", chatId, {
    enabled: Boolean(isVisible && chat && (!nativeActivityAvailable || activityVisible)),
  });
  const hasSubagentChats = saved.childChats.length > 0 || saved.items.length > 0;
  const headerActions = useMemo(() => {
    if (!isVisible) return {};
    const activity = harnessActivityActions({
      route: { view: "chat", chatId },
      capabilities: chatCapabilities,
      hasSubagentChats,
      onOpenActivity: openActivity,
      embeddedChat: isEmbedded,
    });
    if (!isEmbedded) return { primary: activity };
    return {
      overflow: [
        ...chatInspectionViewActions(showEmbeddedInspection),
        ...activity,
        ...chatWorkspaceNavigationActions(
          embeddedWorkspaceId,
          (workspaceId) => replaceWebAppRoute({ view: "workspace", workspaceId }),
        ),
      ],
    };
  }, [
    isVisible,
    isEmbedded,
    chatId,
    embeddedWorkspaceId,
    chatCapabilities,
    hasSubagentChats,
    openActivity,
    showEmbeddedInspection,
  ]);
  useHeaderActions(headerActions);
  const voice = useConversationVoice();
  const liveVoiceBusy = useLiveVoiceBusy();
  const refreshInput = useCallback(
    () => refreshChat(),
    [refreshChat],
  );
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
      notifyError("Local Piper speech is not supported on this server.");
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
  const composerProps = useChatComposerAdapter({
    chat,
    chatId,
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

  const performEditQueuedMessage = useCallback(async (queuedMessageId: string): Promise<void> => {
    if (readOnly || editingQueuedMessageRef.current || composerRef.current?.isBusy()) {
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

      if (activeChatIdRef.current !== editChatId) {
        return;
      }

      applyChatSnapshot(response.chat);
      setEditingQueuedMessageId((current) => (current === queuedMessageId ? null : current));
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
      if (activeChatIdRef.current === editChatId) {
        notifyError(getChatErrorMessage(editError));
        void refreshChat();
      }
    } finally {
      if (editingQueuedMessageRef.current === editToken) {
        editingQueuedMessageRef.current = null;
      }
      setEditingQueuedMessageId((current) => (current === queuedMessageId ? null : current));
    }
  }, [applyChatSnapshot, chatId, notifyError, readOnly, refreshChat]);

  const handleRequestEditQueuedMessage = useCallback((queuedMessageId: string): void => {
    if (readOnly || editingQueuedMessageRef.current || composerRef.current?.isBusy()) {
      return;
    }
    if (composerRef.current?.hasDraft()) {
      setPendingEditQueuedMessageId(queuedMessageId);
      return;
    }
    void performEditQueuedMessage(queuedMessageId);
  }, [performEditQueuedMessage, readOnly]);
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
      onFileOpenError: (message: string) => {
        notifyError(message);
      },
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

  const authBannerTarget = (() => {
    if (chat.state.error?.code !== "harness_authentication_required") {
      return null;
    }
    const hostRef = chat.config.source?.kind === "execution_host"
      ? chat.config.source.executionHost.host
      : (chat.config.executionHostBinding?.host ?? previewWorkspace?.executionHostBinding.host ?? null);
    const resolvedProvider: AgentProvider | null = chat.config.source?.kind === "execution_host" && chat.config.source.adapter
      ? createAgentSettings(chat.config.source.adapter).provider
      : previewWorkspace
        ? previewWorkspace.serverSettings.agent.provider
        : isAgentProvider(chat.config.model.providerID)
          ? chat.config.model.providerID
          : null;
    if (!hostRef || !resolvedProvider) {
      return null;
    }
    const matchedHost = executionHosts.find((entry) => executionHostRefsEqual(entry.ref, hostRef));
    return {
      host: hostRef,
      hostName: matchedHost?.name ?? previewWorkspace?.name,
      providerID: resolvedProvider,
    };
  })();

  return (
    <HarnessEntityView
      kind="chat"
      entityId={chatId}
      showActivity={activityVisible}
      saved={saved}
      workspaces={workspaces}
      snapshot={chat.state.harness?.activity}
      capabilities={chat.state.harness?.capabilities}
      inputs={chat.state.harness?.inputs}
      binding={chat.state.session?.binding}
      fileLinkContext={fileLinkContext}
      onInputUpdated={refreshInput}
      onBack={() => {
        setEmbeddedActivity(false);
        onCloseActivity?.();
      }}
      onOpenActivity={isEmbedded || onOpenActivity ? openActivity : undefined}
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
          messages={chat.state.queuedMessages ?? []}
          harness={chat.state.harness}
          canSteer={!readOnly && chat.state.status === "streaming"}
          onEdit={!readOnly && composerProps ? handleRequestEditQueuedMessage : undefined}
          editingId={editingQueuedMessageId}
          editDisabled={voice.composer.status !== "idle"}
          planningKickoffMessageId={chat.config.planningKickoffMessageId}
          transcriptMessageIds={transcriptMessageIds}
          onRefresh={refreshInput}
          onChatSnapshot={applyChatSnapshot}
          readOnly={readOnly}
        />
        {!readOnly && composerProps && (
          <ConversationComposer
            ref={composerRef}
            {...composerProps}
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
        <VoicePlaybackOverlay
          recovery={voicePlayback.playbackRecovery}
          onPlay={voicePlayback.retryPlayback}
          onCancel={voicePlayback.stop}
        />
      </>}
    >
      <Modal isOpen={isVisible && inspection === "info"} title="Chat info" className="clanky-chat-sheet"
        onClose={isEmbedded ? () => showEmbeddedInspection() : () => onCloseInspection?.()}>
        <ChatInfo
          chat={chat}
          workspace={previewWorkspace}
          hostName={executionHosts.find((entry) => executionHost && executionHostRefsEqual(entry.ref, executionHost))?.name}
        />
      </Modal>
      {contentView !== "conversation" ? (
        <BackBar
          label="Back to chat"
          onBack={isEmbedded ? () => showEmbeddedInspection() : onCloseInspection}
        />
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
          />
        </div>
        {visitedViews.plan || contentView === "plan" ? (
          <div
            className={`dark-scrollbar absolute inset-0 min-w-0 overflow-x-hidden overflow-y-auto ${contentView !== "plan" ? "invisible" : ""}`}
            inert={contentView !== "plan" || undefined}
            aria-hidden={contentView !== "plan" || undefined}
            data-testid="chat-plan-view"
          >
            <ChatPlanView chatId={chatId} visible={isVisible && contentView === "plan" && !showActivity && !embeddedActivity} active={isActive} />
          </div>
        ) : null}
        {visitedViews.diff || contentView === "diff" ? (
          <div
            className={`dark-scrollbar absolute inset-0 min-w-0 overflow-x-hidden overflow-y-auto ${contentView !== "diff" ? "invisible" : ""}`}
            inert={contentView !== "diff" || undefined}
            aria-hidden={contentView !== "diff" || undefined}
            data-testid="chat-diff-view"
          >
            <ChatDiffView chatId={chatId} visible={isVisible && contentView === "diff" && !showActivity && !embeddedActivity}
              active={isActive} group={chat?.state.worktree?.group} groupReady={Boolean(chat?.state.worktree?.worktreePath)} />
          </div>
        ) : null}
      </div>
    </HarnessEntityView>
  );
}
