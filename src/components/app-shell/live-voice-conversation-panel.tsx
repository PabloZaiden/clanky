/**
 * Live transcript drawer for an active ephemeral Global Live Voice session.
 * Accessible only while Global Live Voice is open, with one-click promotion to Quick Chat.
 */

import { useEffect, useMemo } from "react";
import { Button, ErrorState, LoadingState } from "@pablozaiden/webapp/web";
import { isChatBusyStatus, type ChatMetadata } from "@/shared/chat";
import type { ChatSnapshot } from "@/shared/chat-transcript";
import type { UseLiveVoiceResult } from "../../hooks/useLiveVoice";
import { useTranscriptResource } from "../../hooks/useTranscriptResource";
import { CloseIcon, RefreshIcon } from "../common";
import { ConversationTranscript } from "../conversation-transcript";

function LiveVoiceConversationBody({
  chatId,
}: {
  chatId: string;
}) {
  const resource = useTranscriptResource<ChatMetadata, ChatSnapshot>({
    stream: "chat",
    resourceId: chatId,
    resourceLabel: "Live Voice conversation",
    baseUrl: `/api/chats/${encodeURIComponent(chatId)}`,
    decodeSnapshot: (snapshot) => ({
      resource: { config: snapshot.config, state: snapshot.state },
      transcript: snapshot.transcript,
    }),
  });

  const chat = resource.resource;
  const loading = resource.loading && !resource.transcript.revision;
  const active = isChatBusyStatus(chat?.state.status ?? "idle");
  const isEmpty = !loading && !resource.error && !resource.notFound
    && resource.transcript.totalEntries === 0
    && resource.transcript.messages.length === 0
    && resource.transcript.toolCalls.length === 0;
  const githubReferenceScope = useMemo(
    () => ({ chatId, workspaceId: chat?.config.workspaceId }),
    [chat?.config.workspaceId, chatId],
  );

  if (loading) {
    return <LoadingState title="Loading conversation" />;
  }

  if (resource.notFound) {
    return (
      <ErrorState
        title="Conversation unavailable"
        description="Start a new Live conversation to continue."
      />
    );
  }

  if (isEmpty) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-[var(--wapp-muted)]">
        No messages yet
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col pt-1">
      {resource.error ? <ErrorState title="Conversation could not be loaded" description={resource.error} /> : null}
      <ConversationTranscript
        id={`live-voice-transcript-${chatId}`}
        transcript={resource.transcript}
        isActive={active}
        toolPathDisplayRoot={chat?.config.directory}
        githubReferenceScope={githubReferenceScope}
        onLoadToolDetails={resource.loadToolDetails}
        onLoadMoreTranscript={resource.loadMoreTranscript}
        onLoadFullTranscript={resource.loadFullTranscript}
        loadingTranscript={resource.loadingTranscript}
        isResyncing={resource.isResyncing}
        resyncVersion={resource.resyncVersion}
      />
    </div>
  );
}

export function LiveVoiceConversationPanel({
  voice,
  open,
  barExpanded,
  promoting,
  onClose,
  onPromoteToQuickChat,
}: {
  voice: UseLiveVoiceResult;
  open: boolean;
  barExpanded: boolean;
  promoting: boolean;
  onClose: () => void;
  onPromoteToQuickChat: () => void;
}) {
  const visible = open && voice.busy && voice.mode === "global" && Boolean(voice.chatId);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, visible]);

  if (!visible || !voice.chatId) return null;

  const bottomPosition = barExpanded
    ? "bottom-[calc(max(var(--wapp-safe-area-bottom,0px),0.375rem)+4.25rem)]"
    : "bottom-[max(var(--wapp-safe-area-bottom,0px),0.75rem)]";
  const actionsDisabled = voice.status !== "active" || voice.restarting || promoting;
  const promoteDisabled = actionsDisabled || voice.processing;

  return (
    <section
      role="dialog"
      aria-label="Live Voice conversation"
      className={`absolute left-[max(var(--wapp-main-safe-area-left,0px),0.5rem)] right-[max(var(--wapp-safe-area-right,0px),0.5rem)] ${bottomPosition} z-40 flex h-[min(72dvh,calc(100%-max(var(--wapp-safe-area-top,0px),0.75rem)-max(var(--wapp-safe-area-bottom,0px),0.375rem)-4.75rem))] flex-col overflow-hidden rounded-xl border bg-[var(--wapp-surface)] text-[var(--wapp-text)] shadow-xl sm:left-auto sm:right-[max(var(--wapp-safe-area-right,0px),0.75rem)] sm:h-[min(38rem,calc(100%-max(var(--wapp-safe-area-top,0px),0.75rem)-max(var(--wapp-safe-area-bottom,0px),0.375rem)-5rem))] sm:w-[min(32rem,calc(100%-max(var(--wapp-main-safe-area-left,0px),0.75rem)-max(var(--wapp-safe-area-right,0px),0.75rem)))]`}
      style={{ borderColor: "var(--wapp-border-soft)" }}
    >
      <header
        className="clanky-live-voice-panel-header flex shrink-0 items-center justify-between gap-1.5 border-b px-2.5 py-2 sm:gap-2 sm:px-3"
        style={{ borderColor: "var(--wapp-border-soft)" }}
      >
        <h2 className="m-0 min-w-0 truncate text-sm font-semibold text-[var(--wapp-text)]">Live Voice</h2>
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="px-2 sm:px-2.5"
            disabled={promoteDisabled}
            onClick={onPromoteToQuickChat}
          >
            {promoting ? "Opening…" : "Continue in chat"}
          </Button>
          <button
            type="button"
            className="wapp-action-menu-trigger wapp-action-menu-trigger-compact h-8 w-8 shrink-0"
            title="New Live conversation"
            aria-label="New Live conversation"
            disabled={actionsDisabled}
            onClick={() => void voice.startNewConversation()}
          >
            <RefreshIcon size="h-4 w-4" />
          </button>
          <button
            type="button"
            className="wapp-action-menu-trigger wapp-action-menu-trigger-compact h-8 w-8 shrink-0"
            title="Close Live conversation"
            aria-label="Close Live conversation"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
      </header>
      <LiveVoiceConversationBody key={voice.chatId} chatId={voice.chatId} />
    </section>
  );
}
