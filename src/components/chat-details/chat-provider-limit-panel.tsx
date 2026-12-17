import { useEffect, useId, useRef, useState } from "react";
import { Collapsible, useToast } from "@pablozaiden/webapp/web";
import type { Chat } from "@/shared/chat";
import {
  canAutoContinueProviderLimit,
  hasVisibleChatProviderLimit,
  isChatProviderLimitBlocked,
  MAX_PROVIDER_CONTINUATION_ATTEMPTS,
  providerLimitLabel,
} from "@/shared/provider-limit";
import { apiRequest } from "../../lib/api-client";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { Button } from "../common";

export function ChatProviderLimitPanel({ chat, onChatSnapshot }: {
  chat: Chat;
  onChatSnapshot: (chat: Chat) => void;
}) {
  const toast = useToast();
  const readOnly = useWorkspaceReadOnly();
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const inFlight = useRef(false);
  const contentId = useId();
  const limit = chat.state.harness?.providerLimit;
  const limitId = limit?.id;
  const blocked = isChatProviderLimitBlocked(chat.state);

  useEffect(() => {
    setExpanded(false);
  }, [chat.config.id, limitId]);

  if (!limit || !hasVisibleChatProviderLimit(chat.state)) return null;
  const continuation = limit.continuation;
  const scheduled = continuation?.status === "scheduled";
  const attempting = continuation?.status === "attempting";
  const canAutoContinue = canAutoContinueProviderLimit(
    limit,
    chat.state.usage?.subscriptionLimits,
    Date.now(),
    chat.config.model.modelID,
  ) || scheduled;
  const formatTime = (time: string) => new Date(time).toLocaleString();
  const heading = blocked ? providerLimitLabel(limit) : "Automatic continuation paused";

  async function recover(action: "continue" | "schedule" | "cancel"): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      const next = await apiRequest<Chat>(`/api/chats/${chat.config.id}/provider-recovery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
        action: "Recover provider-blocked chat",
        fallbackMessage: "Failed to update provider continuation",
      });
      onChatSnapshot(next);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <div role="status" className="mx-4 mt-3 min-w-0 shrink-0 rounded-md bg-amber-50 text-sm text-amber-950 dark:bg-amber-950/40 dark:text-amber-200">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-2 text-left font-medium"
      >
        <span className="min-w-0 truncate">{heading}</span>
        <svg
          aria-hidden="true"
          className={`h-4 w-4 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      <Collapsible open={expanded} id={contentId}>
        <div className="space-y-2 px-3 pb-3 pt-1">
          {scheduled && continuation.nextAttemptAt ? (
            <p>
              Next check: {formatTime(continuation.nextAttemptAt)}
              {continuation.attempts > 0 ? ` (attempt ${continuation.attempts + 1} of ${MAX_PROVIDER_CONTINUATION_ATTEMPTS})` : ""}
            </p>
          ) : blocked && limit.retryAt ? (
            <p>Retry available: {formatTime(limit.retryAt)}</p>
          ) : null}
          {attempting && <p>Checking quota before continuing...</p>}
          {continuation?.status === "paused" && continuation.reason && (
            <p className="break-words">
              {blocked ? `Automatic continuation paused: ${continuation.reason}` : continuation.reason}
            </p>
          )}
          {blocked && (
            <fieldset disabled={readOnly || pending || attempting} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => void recover("continue")}>
                Continue now
              </Button>
              {canAutoContinue && (
                <label className="inline-flex min-w-0 cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={scheduled} onChange={(event) => void recover(event.target.checked ? "schedule" : "cancel")} />
                  Continue automatically when available
                </label>
              )}
            </fieldset>
          )}
        </div>
      </Collapsible>
    </div>
  );
}
