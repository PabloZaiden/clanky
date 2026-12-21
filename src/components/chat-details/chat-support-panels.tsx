import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getMessageAttachmentKind, type Chat, type QueuedChatMessage } from "@/shared";
import type { HarnessInputAdmission, HarnessInputReceipt } from "@/shared/harness-control";
import { useToast } from "@pablozaiden/webapp/web";
import { apiRequest } from "../../lib/api-client";
import { Button } from "../common";
import { HarnessInputActions } from "../harness-input-actions";
import { useHarnessInputReconciliationStatuses } from "../harness-input-reconciliation";
import { getChatErrorMessage } from "./chat-lifecycle";
import type {
  ChatPermissionPanelProps,
  ChatQueuedMessagesPanelProps,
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

const QUEUED_MESSAGE_COLLAPSED_LINES = 3;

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
  index,
  receipt,
  admission,
  canSteer,
  readOnly,
  isRemoving,
  isEditing,
  hasEditingInFlight,
  editDisabled,
  isInTranscript,
  isPlanningKickoff,
  onEdit,
  onRemove,
  onRefresh,
  onChatSnapshot,
}: {
  chatId: string;
  queuedMessage: QueuedChatMessage;
  index: number;
  receipt?: HarnessInputReceipt;
  admission?: HarnessInputAdmission;
  canSteer: boolean;
  readOnly: boolean;
  isRemoving: boolean;
  isEditing: boolean;
  hasEditingInFlight: boolean;
  editDisabled: boolean;
  isInTranscript: boolean;
  isPlanningKickoff: boolean;
  onEdit?: (queuedMessageId: string) => void;
  onRemove: (queuedMessageId: string) => void;
  onRefresh: () => Promise<void>;
  onChatSnapshot: (nextChat: Chat) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [isCollapsible, setIsCollapsible] = useState(false);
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
  const canEdit = !readOnly
    && !claimed
    && !queuedMessage.transcriptMessage?.question
    && !isInTranscript
    && !isPlanningKickoff
    && onEdit !== undefined;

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
    if (!isCollapsible) {
      return;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().length > 0) {
      return;
    }
    setExpanded((current) => !current);
  }

  return (
    <div className="relative rounded-md border border-dashed border-amber-300 bg-white px-3 py-2 pr-10 text-sm shadow-sm dark:border-amber-800/80 dark:bg-neutral-900">
      <div className="mb-1 flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
        <span>Queue #{index + 1}</span>
        {attachmentCount > 0 && (
          <span>{attachmentLabel}</span>
        )}
      </div>
      {hasText && (
        <p
          id={contentId}
          ref={contentRef}
          onClick={isCollapsible ? handleContentClick : undefined}
          className={`whitespace-pre-wrap break-words text-gray-900 dark:text-gray-100${!expanded ? " line-clamp-3" : ""}${isCollapsible ? " cursor-pointer" : ""}`}
        >
          {queuedMessage.content}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs empty:hidden">
        <HarnessInputActions
          kind="chat"
          entityId={chatId}
          inputId={queuedMessage.id}
          receipt={receipt}
          canSteer={canSteer}
          onUpdated={onRefresh}
          onChatSnapshot={onChatSnapshot}
          className="flex flex-wrap items-center gap-2"
        />
        {canEdit && (
          <button
            type="button"
            onClick={() => onEdit(queuedMessage.id)}
            disabled={isRemoving || isEditing || hasEditingInFlight || editDisabled}
            aria-label={isEditing ? `Editing queued message #${index + 1}` : `Edit queued message #${index + 1}`}
            className="font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 disabled:opacity-50 dark:text-gray-400 dark:hover:text-gray-100"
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
            className="font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        )}
      </div>
      {!claimed && (
        <button
          type="button"
          onClick={() => onRemove(queuedMessage.id)}
          disabled={readOnly || isRemoving || isEditing}
          className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-400 dark:hover:bg-neutral-800 dark:hover:text-gray-100"
          aria-label="Remove queued message"
          title="Remove queued message"
        >
          <span className="text-base leading-none">×</span>
        </button>
      )}
    </div>
  );
}

export function ChatQueuedMessagesPanel({
  chatId,
  messages,
  onChatSnapshot,
  onEdit,
  editingId = null,
  editDisabled = false,
  planningKickoffMessageId,
  transcriptMessageIds,
  harness,
  canSteer,
  onRefresh,
  readOnly = false,
}: ChatQueuedMessagesPanelProps) {
  const toast = useToast();
  const [removingIds, setRemovingIds] = useState<string[]>([]);
  const reconciliationStatuses = useHarnessInputReconciliationStatuses();
  const visibleMessages = useMemo(() => messages.filter((message) => {
    const admission = reconciliationStatuses.get(message.id)?.admission
      ?? harness?.inputs?.find((input) => input.admission.inputId === message.id)?.admission;
    return admission?.status !== "accepted" && admission?.status !== "delivered";
  }), [harness?.inputs, messages, reconciliationStatuses]);

  async function handleRemove(queuedMessageId: string): Promise<void> {
    if (readOnly || removingIds.includes(queuedMessageId) || editingId === queuedMessageId) {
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

  if (visibleMessages.length === 0) {
    return null;
  }

  const steeringAvailable = !readOnly && canSteer && harness?.capabilities !== undefined && harness.capabilities.steering !== "unsupported";

  return (
    <div className="min-w-0 shrink-0 max-h-[40dvh] overflow-y-auto px-4 py-3">
      <div className="mx-auto max-w-4xl space-y-2">
        {visibleMessages.map((queuedMessage, index) => (
          <QueuedMessageCard
            key={queuedMessage.id}
            chatId={chatId}
            queuedMessage={queuedMessage}
            index={index}
            receipt={harness?.inputs?.find((input) => input.admission.inputId === queuedMessage.id)}
            admission={reconciliationStatuses.get(queuedMessage.id)?.admission}
            canSteer={steeringAvailable}
            readOnly={readOnly}
            isRemoving={removingIds.includes(queuedMessage.id)}
            isEditing={editingId === queuedMessage.id}
            hasEditingInFlight={editingId !== null}
            editDisabled={editDisabled}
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
            onEdit={onEdit}
            onRemove={(id) => void handleRemove(id)}
            onRefresh={onRefresh}
            onChatSnapshot={onChatSnapshot}
          />
        ))}
      </div>
    </div>
  );
}
