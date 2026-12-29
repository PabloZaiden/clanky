import { useMemo } from "react";
import { isQuestionOpen } from "@/shared/harness-questions";
import { hasVisibleChatProviderLimit } from "@/shared/provider-limit";
import { ConversationTranscript } from "../conversation-transcript";
import type { ChatTranscriptProps } from "./types";
import { ChatQuestions } from "./chat-questions";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { ChatProviderLimitPanel } from "./chat-provider-limit-panel";
import { useChatPreviewLinks } from "./chat-preview-links";

export function ChatTranscript({
  chat,
  previewScope,
  transcript,
  lifecycleError,
  hideAuthError = false,
  isActive,
  toolPathDisplayRoot,
  fileLinkContext,
  onLoadToolDetails,
  onLoadMoreTranscript,
  onLoadFullTranscript,
  loadingTranscript,
  isResyncing = false,
  resyncVersion = 0,
  onChatSnapshot,
  onQuestionAnswerFocusChange,
  transcriptionAvailable,
  onReadAloud,
  readAloudAvailable,
  playingReadAloudKey,
  readAloudStatus,
  transcriptMessageIds,
  queuedFillCommand,
  linkedQuestionTargets,
  externalSubmittingRequestId,
  onDirectSubmitQueuedAnswer,
  onFillQueuedAnswer,
  onLinkedQueuedMessagesChange,
}: ChatTranscriptProps) {
  const readOnly = useWorkspaceReadOnly();
  const previewLinks = useChatPreviewLinks(previewScope);

  const activity = chat.state.harness?.activity;
  const questions = chat.state.harness?.questions;
  const { visibleTranscript, questionMessages } = useMemo(() => {
    const pendingIds = new Set(questions?.flatMap((request) =>
      isQuestionOpen(request) && request.transcript ? [request.transcript.questionMessageId] : []));
    const questionMessages = new Map(transcript.openQuestionMessages?.map((message) => [message.id, message]));
    if (!pendingIds.size) return { visibleTranscript: transcript, questionMessages };
    const messages = transcript.messages.filter((message) => {
      if (!pendingIds.has(message.id)) return true;
      questionMessages.set(message.id, message);
      return false;
    });
    return { visibleTranscript: { ...transcript, messages }, questionMessages };
  }, [questions, transcript]);
  const blockingQuestions = (questions ?? [])
    .filter((request) => request.blocking && isQuestionOpen(request));
  const blocksPrincipal = blockingQuestions.some((request) => request.scope.kind !== "child");
  const hasConfirmedHarnessWork = activity?.observation === "available"
    && (
      (activity.principalProcessing && !blocksPrincipal)
      || activity.activities.some((item) => item.status === "stopping"
        || item.status === "running" && !blockingQuestions.some(
          (request) => request.scope.kind === "child" && request.scope.activityId === item.id,
        ))
    );
  // The call that raised a blocking question can remain marked in progress while suspended.
  const hasActiveTranscriptWork = transcript.toolCalls.some(
    (toolCall) => toolCall.status === "pending" || toolCall.status === "running",
  ) && blockingQuestions.length === 0;
  const isWorking = isActive && (
    chat.state.status !== "waiting" || hasConfirmedHarnessWork || hasActiveTranscriptWork
  );
  const githubReferenceScope = useMemo(
    () => ({ chatId: chat.config.id, workspaceId: chat.config.workspaceId }),
    [chat.config.id, chat.config.workspaceId],
  );
  const baseSyncWarnings = chat.state.worktree?.group?.repositories.filter((repository) => repository.baseSyncWarning) ?? [];

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onClick={previewLinks.onClick}
    >
      {lifecycleError && (
        <div className="mx-4 mt-3 rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
          {lifecycleError}
        </div>
      )}
      <ChatProviderLimitPanel chat={chat} onChatSnapshot={onChatSnapshot} />
      {baseSyncWarnings.length > 0 ? (
        <details className="mx-4 mt-3 min-w-0 shrink-0 rounded-md bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950/40 dark:text-amber-200">
          <summary className="cursor-pointer">Original base branches not updated ({baseSyncWarnings.length})</summary>
          <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto break-words">
            {baseSyncWarnings.map(({ name, baseSyncWarning }) => (
              <li key={name}><strong>{name}:</strong> {baseSyncWarning}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {chat.state.error
        && (readOnly || !hideAuthError || chat.state.error.code !== "harness_authentication_required")
        && !hasVisibleChatProviderLimit(chat.state) && (
        <div className="mx-4 mt-3 rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
          {chat.state.error.message}
        </div>
      )}
      <ConversationTranscript
        id="chat-transcript"
        chatId={chat.config.id}
        transcript={visibleTranscript}
        onLoadToolDetails={onLoadToolDetails}
        isActive={isActive}
        isWorking={isWorking}
        toolPathDisplayRoot={toolPathDisplayRoot}
        fileLinkContext={fileLinkContext}
        githubReferenceScope={githubReferenceScope}
        onLoadMoreTranscript={onLoadMoreTranscript}
        onLoadFullTranscript={onLoadFullTranscript}
        loadingTranscript={loadingTranscript}
        isResyncing={isResyncing}
        resyncVersion={resyncVersion}
        onReadAloud={readAloudAvailable ? onReadAloud : undefined}
        playingReadAloudKey={playingReadAloudKey}
        readAloudStatus={readAloudStatus}
        scrollContentFooter={(renderMessage) => (
          <ChatQuestions
            chatId={chat.config.id}
            requests={questions ?? []}
            queuedMessages={chat.state.queuedMessages}
            harness={chat.state.harness}
            transcriptMessageIds={transcriptMessageIds}
            planningKickoffMessageId={chat.config.planningKickoffMessageId}
            questionMessages={questionMessages}
            renderMessage={renderMessage}
            readOnly={readOnly}
            transcriptionAvailable={transcriptionAvailable}
            queuedFillCommand={queuedFillCommand}
            linkedQuestionTargets={linkedQuestionTargets}
            externalSubmittingRequestId={externalSubmittingRequestId}
            onDirectSubmitQueuedAnswer={onDirectSubmitQueuedAnswer}
            onFillQueuedAnswer={onFillQueuedAnswer}
            onLinkedQueuedMessagesChange={onLinkedQueuedMessagesChange}
            onChatSnapshot={onChatSnapshot}
            onAnswerInputFocusChange={onQuestionAnswerFocusChange}
          />
        )}
      />
      {previewLinks.dialog}
    </div>
  );
}
