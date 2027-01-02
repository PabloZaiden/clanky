import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getMessageAttachmentKind, isDraftQueuedMessage, type Chat, type QueuedChatMessage } from "@/shared";
import type { HarnessInputAdmission, HarnessInputReceipt } from "@/shared/harness-control";
import {
  isQueuedMessageEligibleForQuestionAnswer,
  type QueuedQuestionAnswerTarget,
} from "@/shared/harness-questions";
import { useToast } from "@pablozaiden/webapp/web";
import { apiRequest } from "../../lib/api-client";
import { Button, CloseIcon } from "../common";
import { HarnessInputActions } from "../harness-input-actions";
import { useHarnessInputReconciliationStatuses } from "../harness-input-reconciliation";
import { ActivitySpinner } from "../log-viewer/activity-spinner";
import { getChatErrorMessage } from "./chat-lifecycle";
import { getVisibleQueuedMessages } from "./queued-question-answers";
import type {
  ChatPermissionPanelProps,
  ChatQueuedMessagesPanelProps,
  LinkedQueuedQuestionTarget,
} from "./types";

export function ChatPermissionPanel({
  chatId,
  requests,
  onChatSnapshot,
}: ChatPermissionPanelProps) {
  const toast = useToast();
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const pendingIdsRef = useRef(new Set<string>());
  const pendingRequests = requests.filter((permissionRequest) => permissionRequest.status === "pending");

  async function handleReply(requestId: string, decision: "allow" | "deny"): Promise<void> {
    if (pendingIdsRef.current.has(requestId)) {
      return;
    }

    pendingIdsRef.current.add(requestId);
    setPendingIds((current) => [...current, requestId]);
    try {
      const nextChat = await apiRequest<Chat>(`/api/chats/${chatId}/permissions/${encodeURIComponent(requestId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
        action: "Reply to chat permission request",
        fallbackMessage: "Failed to reply to permission request",
      });
      onChatSnapshot(nextChat);
    } catch (permissionError) {
      toast.error(getChatErrorMessage(permissionError));
    } finally {
      pendingIdsRef.current.delete(requestId);
      setPendingIds((current) => current.filter((id) => id !== requestId));
    }
  }

  if (pendingRequests.length === 0) {
    return null;
  }

  return (
    <div className="border-t border-amber-200 bg-amber-50 px-4 py-3 text-sm dark:border-amber-900/60 dark:bg-amber-950/30">
      <div className="mx-auto max-w-4xl space-y-3">
        {pendingRequests.map((permissionRequest) => {
          const isReplying = pendingIds.includes(permissionRequest.requestId);
          return (
            <div
              key={permissionRequest.requestId}
              className="rounded-md border border-amber-200 bg-white p-3 shadow-sm dark:border-amber-900/70 dark:bg-neutral-900"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-amber-900 dark:text-amber-200">
                    Provider requests permission: {permissionRequest.permission}
                  </p>
                  {permissionRequest.patterns.length > 0 && (
                    <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-amber-100 p-2 font-mono text-xs text-amber-950 dark:bg-amber-950 dark:text-amber-100">
                      {permissionRequest.patterns.join("\n")}
                    </pre>
                  )}
                  {permissionRequest.error && (
                    <p className="mt-2 text-xs text-red-700 dark:text-red-300">
                      {permissionRequest.error}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleReply(permissionRequest.requestId, "deny")}
                    disabled={isReplying}
                  >
                    Deny
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleReply(permissionRequest.requestId, "allow")}
                    disabled={isReplying}
                    loading={isReplying}
                  >
                    Allow
                  </Button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const QUEUED_MESSAGE_COLLAPSED_LINES = 2;

function isElementOverflowingLines(element: HTMLElement, maxLines: number, expanded: boolean): boolean {
  if (!expanded) {
    return element.scrollHeight > element.clientHeight + 1;
  }

  const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    return true;
  }

  return element.getBoundingClientRect().height > lineHeight * maxLines + 2;
}

function QueuedMessageCard({
  chatId,
  queuedMessage,
  label,
  isDraft,
  isChatBusyForDraftSend,
  receipt,
  admission,
  canSteer,
  readOnly,
  isSending,
  hasSendingInFlight,
  isRemoving,
  isEditing,
  hasEditingInFlight,
  editDisabled,
  isMovingToSideChat,
  hasMoveToSideChatInFlight,
  isInTranscript,
  isPlanningKickoff,
  questionTargets,
  linkedQuestionTarget,
  isSubmittingAnswer,
  hasAnswerSubmitting,
  onSendDraft,
  onUseAsQuestionAnswer,
  onEdit,
  onMoveToSideChat,
  onRemove,
  onRefresh,
  onChatSnapshot,
}: {
  chatId: string;
  queuedMessage: QueuedChatMessage;
  label: string;
  isDraft: boolean;
  isChatBusyForDraftSend: boolean;
  receipt?: HarnessInputReceipt;
  admission?: HarnessInputAdmission;
  canSteer: boolean;
  readOnly: boolean;
  isSending: boolean;
  hasSendingInFlight: boolean;
  isRemoving: boolean;
  isEditing: boolean;
  hasEditingInFlight: boolean;
  editDisabled: boolean;
  isMovingToSideChat: boolean;
  hasMoveToSideChatInFlight: boolean;
  isInTranscript: boolean;
  isPlanningKickoff: boolean;
  questionTargets: readonly QueuedQuestionAnswerTarget[];
  linkedQuestionTarget?: LinkedQueuedQuestionTarget;
  isSubmittingAnswer: boolean;
  hasAnswerSubmitting: boolean;
  onSendDraft?: (queuedMessageId: string) => void;
  onUseAsQuestionAnswer?: (queuedMessage: QueuedChatMessage, target: QueuedQuestionAnswerTarget) => void;
  onEdit?: (queuedMessageId: string) => void;
  onMoveToSideChat?: (queuedMessageId: string) => void;
  onRemove: (queuedMessageId: string) => void;
  onRefresh: () => Promise<void>;
  onChatSnapshot: (nextChat: Chat) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [isCollapsible, setIsCollapsible] = useState(false);
  const [choosingTarget, setChoosingTarget] = useState(false);
  const contentRef = useRef<HTMLParagraphElement>(null);
  const contentId = useId();
  const hasText = queuedMessage.content.trim().length > 0;
  const attachments = queuedMessage.attachments ?? [];
  const attachmentCount = attachments.length;
  const allImages = attachmentCount > 0 && attachments.every((attachment) => getMessageAttachmentKind(attachment) === "image");
  const attachmentLabel = allImages
    ? `${attachmentCount} image${attachmentCount === 1 ? "" : "s"}`
    : `${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`;
  const effectiveAdmission = admission ?? receipt?.admission;
  const claimed = effectiveAdmission !== undefined && effectiveAdmission.status !== "rejected";
  const canSendDraft = isDraft
    && !readOnly
    && !claimed
    && !queuedMessage.transcriptMessage?.question
    && !isInTranscript
    && !isPlanningKickoff
    && onSendDraft !== undefined;
  const canEdit = !readOnly
    && !claimed
    && !queuedMessage.transcriptMessage?.question
    && !isInTranscript
    && !isPlanningKickoff
    && onEdit !== undefined;
  const canMoveToSideChat = !readOnly
    && !claimed
    && !queuedMessage.transcriptMessage?.question
    && !isInTranscript
    && !isPlanningKickoff
    && onMoveToSideChat !== undefined;
  const canUseAsAnswer = !readOnly
    && onUseAsQuestionAnswer !== undefined
    && questionTargets.length > 0
    && isQueuedMessageEligibleForQuestionAnswer(queuedMessage, {
      claimed,
      isInTranscript,
      isPlanningKickoff,
    });
  const cardLocked = isRemoving || isSending || hasSendingInFlight || isEditing || hasEditingInFlight || hasAnswerSubmitting || hasMoveToSideChatInFlight;
  const entryDescriptor = isDraft ? label.toLowerCase() : label.toLowerCase();

  useEffect(() => {
    if (!canUseAsAnswer || questionTargets.length <= 1) {
      setChoosingTarget(false);
    }
  }, [canUseAsAnswer, questionTargets.length]);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element || !hasText) {
      setIsCollapsible(false);
      setExpanded(false);
      return;
    }

    const updateOverflow = () => {
      const overflowing = isElementOverflowingLines(element, QUEUED_MESSAGE_COLLAPSED_LINES, expanded);
      setIsCollapsible((current) => (current === overflowing ? current : overflowing));
      if (!overflowing) {
        setExpanded(false);
      }
    };

    updateOverflow();
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(updateOverflow);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, hasText, queuedMessage.content]);

  function handleContentClick(): void {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().length > 0) {
      return;
    }
    setExpanded((current) => !current);
  }

  return (
    <div
      className="clanky-queued-message"
      data-clanky-queued-kind={isDraft ? "draft" : "queued"}
      style={linkedQuestionTarget ? { boxShadow: "inset 0 0 0 1px var(--wapp-primary)" } : undefined}
    >
      <div className="clanky-queued-label">
        <span>{label}</span>
        {attachmentCount > 0 && (
          <span> · {attachmentLabel}</span>
        )}
        {linkedQuestionTarget && (
          <span className="font-normal text-[var(--wapp-muted)]">
            {questionTargets.length > 1
              ? ` · selected for ${linkedQuestionTarget.shortLabel}`
              : " · selected"}
          </span>
        )}
      </div>
      {hasText && (
        <p
          id={contentId}
          ref={contentRef}
          onClick={isCollapsible ? handleContentClick : undefined}
          className={`whitespace-pre-wrap${!expanded ? " line-clamp-2" : ""}${isCollapsible ? " cursor-pointer" : ""}`}
        >
          {queuedMessage.content}
        </p>
      )}
      <div className="clanky-queued-actions">
        {canSendDraft && (
          <button
            type="button"
            data-clanky-send-draft={queuedMessage.id}
            onClick={() => onSendDraft(queuedMessage.id)}
            disabled={cardLocked}
            className="font-medium"
            aria-label={isSending
              ? (isChatBusyForDraftSend ? `Queueing ${entryDescriptor}` : `Sending ${entryDescriptor}`)
              : (isChatBusyForDraftSend ? `Queue ${entryDescriptor}` : `Send ${entryDescriptor}`)}
          >
            {isSending
              ? (isChatBusyForDraftSend ? "Queueing" : "Sending")
              : (isChatBusyForDraftSend ? "Queue" : "Send")}
          </button>
        )}
        <HarnessInputActions
          entityId={chatId}
          inputId={queuedMessage.id}
          receipt={receipt}
          canSteer={canSteer}
          onUpdated={onRefresh}
          onChatSnapshot={onChatSnapshot}
        />
        {canUseAsAnswer && (
          questionTargets.length === 1 ? (
            <button
              type="button"
              onClick={() => onUseAsQuestionAnswer(queuedMessage, questionTargets[0]!)}
              disabled={cardLocked}
              aria-label={isSubmittingAnswer
                ? `Sending ${entryDescriptor} as answer`
                : `Use ${entryDescriptor} as answer`}
            >
              {isSubmittingAnswer ? "Sending" : "Use as answer"}
            </button>
          ) : choosingTarget ? (
            <>
              {questionTargets.map((target) => (
                <button
                  key={`${target.requestId}:${target.questionIndex}`}
                  type="button"
                  disabled={cardLocked}
                  onClick={() => {
                    setChoosingTarget(false);
                    onUseAsQuestionAnswer(queuedMessage, target);
                  }}
                >
                  {target.actionLabel}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setChoosingTarget(false)}
                className="text-[var(--wapp-muted)]"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              aria-expanded={false}
              disabled={cardLocked}
              onClick={() => setChoosingTarget(true)}
            >
              {linkedQuestionTarget ? `Using for ${linkedQuestionTarget.shortLabel}` : "Use as answer"}
            </button>
          )
        )}
        {canMoveToSideChat && (
          <button
            type="button"
            data-clanky-move-to-side-chat={queuedMessage.id}
            onClick={() => onMoveToSideChat(queuedMessage.id)}
            disabled={cardLocked}
            aria-label={isMovingToSideChat ? `Sending ${entryDescriptor} as side chat` : `Send ${entryDescriptor} as side chat`}
          >
            {isMovingToSideChat ? "Sending" : "Send as side chat"}
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            onClick={() => onEdit(queuedMessage.id)}
            disabled={cardLocked || editDisabled}
            aria-label={isEditing ? `Editing ${entryDescriptor}` : `Edit ${entryDescriptor}`}
          >
            {isEditing ? "Editing" : "Edit"}
          </button>
        )}
        {isCollapsible && (
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            aria-expanded={expanded}
            aria-controls={contentId}
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        )}
      </div>
      {!claimed && (
        <button
          type="button"
          onClick={() => onRemove(queuedMessage.id)}
          disabled={readOnly || isRemoving || isSending || isEditing || isSubmittingAnswer}
          className="clanky-queued-remove"
          aria-busy={isRemoving || undefined}
          aria-label={isRemoving ? `Removing ${entryDescriptor}` : `Remove ${entryDescriptor}`}
          title={isDraft ? "Remove draft" : "Remove queued message"}
        >
          {isRemoving ? <ActivitySpinner className="h-4 w-4" /> : <CloseIcon />}
        </button>
      )}
    </div>
  );
}

export function ChatQueuedMessagesPanel({
  chatId,
  chatStatus,
  messages,
  onChatSnapshot,
  onEdit,
  editingId = null,
  editDisabled = false,
  onMoveToSideChat,
  movingToSideChatId = null,
  onRetryQueued,
  retryingQueued = false,
  planningKickoffMessageId,
  transcriptMessageIds,
  harness,
  canSteer,
  onRefresh,
  readOnly = false,
  questionTargets = [],
  linkedQuestionTargets,
  submittingAnswerMessageId = null,
  onUseAsQuestionAnswer,
}: ChatQueuedMessagesPanelProps) {
  const toast = useToast();
  const [removingIds, setRemovingIds] = useState<string[]>([]);
  const [sendingIds, setSendingIds] = useState<string[]>([]);
  const reconciliationStatuses = useHarnessInputReconciliationStatuses();
  const visibleMessages = useMemo(
    () => getVisibleQueuedMessages(messages, harness, reconciliationStatuses),
    [harness, messages, reconciliationStatuses],
  );

  async function handleRemove(queuedMessageId: string): Promise<void> {
    if (
      readOnly
      || removingIds.includes(queuedMessageId)
      || sendingIds.includes(queuedMessageId)
      || editingId === queuedMessageId
      || submittingAnswerMessageId === queuedMessageId
    ) {
      return;
    }

    setRemovingIds((current) => [...current, queuedMessageId]);
    try {
      const nextChat = await apiRequest<Chat>(`/api/chats/${chatId}/queued-messages/${encodeURIComponent(queuedMessageId)}`, {
        method: "DELETE",
        action: "Remove queued chat message",
        fallbackMessage: "Failed to remove queued message",
      });
      onChatSnapshot(nextChat);
    } catch (removeError) {
      toast.error(getChatErrorMessage(removeError));
    } finally {
      setRemovingIds((current) => current.filter((id) => id !== queuedMessageId));
    }
  }

  async function handleSendDraft(queuedMessageId: string): Promise<void> {
    if (
      readOnly
      || sendingIds.length > 0
      || removingIds.includes(queuedMessageId)
      || editingId !== null
      || movingToSideChatId !== null
      || submittingAnswerMessageId !== null
    ) {
      return;
    }

    setSendingIds((current) => [...current, queuedMessageId]);
    try {
      const result = await apiRequest<{ chat: Chat }>(
        `/api/chats/${chatId}/queued-messages/${encodeURIComponent(queuedMessageId)}/send`,
        {
          method: "POST",
          action: "Send draft message",
          fallbackMessage: "Failed to send draft message",
        },
      );
      onChatSnapshot(result.chat);
    } catch (sendError) {
      toast.error(getChatErrorMessage(sendError));
      void onRefresh();
    } finally {
      setSendingIds((current) => current.filter((id) => id !== queuedMessageId));
    }
  }

  if (visibleMessages.length === 0) {
    return null;
  }

  const steeringAvailable = !readOnly && canSteer && harness?.capabilities !== undefined && harness.capabilities.steering !== "unsupported";
  const isChatBusyForDraftSend = chatStatus === "starting"
    || chatStatus === "streaming"
    || chatStatus === "reconnecting"
    || chatStatus === "interrupting"
    || chatStatus === "blocked";
  const draftCount = visibleMessages.filter((message) => isDraftQueuedMessage(message)).length;
  let draftIndex = 0;
  let queueIndex = 0;

  return (
    <section aria-label="Queued messages" className="clanky-queued-messages">
      {!readOnly && onRetryQueued && (
        <div className="mb-1.5 flex items-center justify-end px-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-clanky-retry-side-chat
            onClick={onRetryQueued}
            disabled={retryingQueued}
            loading={retryingQueued}
          >
            Retry
          </Button>
        </div>
      )}
      <div className="clanky-queued-list">
        {visibleMessages.map((queuedMessage) => {
          const isDraft = isDraftQueuedMessage(queuedMessage);
          let label: string;
          if (isDraft) {
            draftIndex += 1;
            label = draftCount > 1 ? `Draft #${draftIndex}` : "Draft";
          } else {
            queueIndex += 1;
            label = `Queue #${queueIndex}`;
          }
          return (
            <QueuedMessageCard
              key={queuedMessage.id}
              chatId={chatId}
              queuedMessage={queuedMessage}
              label={label}
              isDraft={isDraft}
              isChatBusyForDraftSend={isChatBusyForDraftSend}
              receipt={harness?.inputs?.find((input) => input.admission.inputId === queuedMessage.id)}
              admission={reconciliationStatuses.get(queuedMessage.id)?.admission}
              canSteer={steeringAvailable}
              readOnly={readOnly}
              isSending={sendingIds.includes(queuedMessage.id)}
              hasSendingInFlight={sendingIds.length > 0}
              isRemoving={removingIds.includes(queuedMessage.id)}
              isEditing={editingId === queuedMessage.id}
              hasEditingInFlight={editingId !== null}
              editDisabled={editDisabled}
              isMovingToSideChat={movingToSideChatId === queuedMessage.id}
              hasMoveToSideChatInFlight={movingToSideChatId !== null}
              isInTranscript={Boolean(
                queuedMessage.transcriptMessage && transcriptMessageIds?.has(queuedMessage.transcriptMessage.id),
              )}
              isPlanningKickoff={Boolean(
                planningKickoffMessageId
                && (
                  planningKickoffMessageId === queuedMessage.id
                  || planningKickoffMessageId === queuedMessage.transcriptMessage?.id
                ),
              )}
              questionTargets={questionTargets}
              linkedQuestionTarget={linkedQuestionTargets?.get(queuedMessage.id)}
              isSubmittingAnswer={submittingAnswerMessageId === queuedMessage.id}
              hasAnswerSubmitting={submittingAnswerMessageId !== null}
              onSendDraft={isDraft ? (id) => void handleSendDraft(id) : undefined}
              onUseAsQuestionAnswer={onUseAsQuestionAnswer}
              onEdit={onEdit}
              onMoveToSideChat={onMoveToSideChat}
              onRemove={(id) => void handleRemove(id)}
              onRefresh={onRefresh}
              onChatSnapshot={onChatSnapshot}
            />
          );
        })}
      </div>
    </section>
  );
}
