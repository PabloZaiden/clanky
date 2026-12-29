import { useEffect, useMemo } from "react";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  useHeaderActions,
  useScreenFade,
} from "@pablozaiden/webapp/web";
import type { TrashedChat } from "@/contracts/schemas/chat-trash";
import { useTrashedChatSnapshot } from "../../hooks/useTrashedChatSnapshot";
import { Button } from "../common";
import { ConversationTranscript } from "../conversation-transcript";
import type { ChatTrashActions } from "./use-chat-trash-actions";

export function ChatTrashDetailView({
  chatId,
  initialChat,
  hasSidebarItem,
  actions,
  onBack,
  onLoaded,
}: {
  chatId: string;
  initialChat: TrashedChat | null;
  hasSidebarItem: boolean;
  actions: ChatTrashActions;
  onBack: () => void;
  onLoaded: (chat: TrashedChat | null) => void;
}) {
  const resource = useTrashedChatSnapshot(chatId);
  const trashedChat = useMemo<TrashedChat | null>(() => {
    if (resource.snapshot) {
      return {
        id: resource.snapshot.config.id,
        name: resource.snapshot.config.name,
        workspaceId: resource.snapshot.config.workspaceId ?? null,
        origin: resource.snapshot.origin,
        isPrivate: resource.snapshot.isPrivate,
        deletedAt: resource.snapshot.deletedAt,
        expiresAt: resource.snapshot.expiresAt,
      };
    }
    return resource.notFound ? null : initialChat;
  }, [initialChat, resource.notFound, resource.snapshot]);

  useEffect(() => {
    onLoaded(trashedChat);
  }, [onLoaded, trashedChat]);

  useEffect(() => () => {
    onLoaded(null);
  }, [onLoaded]);

  const headerActionItems = useMemo(
    () => (trashedChat ? actions.items(trashedChat) : []),
    [actions, trashedChat],
  );
  const primaryRestore = useMemo(() => {
    const restore = headerActionItems.find((item) => item.id === "restore");
    return restore ? [restore] : [];
  }, [headerActionItems]);

  // When the chat is already in the sidebar's first page, WebAppRoot supplies
  // its overflow actions from the matching sidebar node; supply overflow here
  // only when opened from an older Trash page or direct link outside the sidebar.
  useHeaderActions({
    primary: primaryRestore,
    overflow: hasSidebarItem ? [] : headerActionItems,
  });

  const loading = resource.loading && !resource.snapshot;
  const transcriptRef = useScreenFade(loading);
  const retentionMeta = trashedChat
    ? `Deleted ${new Date(trashedChat.deletedAt).toLocaleDateString()} · Expires ${new Date(trashedChat.expiresAt).toLocaleDateString()}`
    : null;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-gray-200 px-3 py-1.5 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400 sm:px-4">
        <button
          type="button"
          className="shrink-0 py-1 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:hover:text-gray-100"
          onClick={onBack}
        >
          Back to Trash
        </button>
        {retentionMeta ? <span className="min-w-0 truncate">{retentionMeta}</span> : null}
      </div>
      <div ref={transcriptRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resource.error ? (
          <div className="p-4">
            <ErrorState
              title="Could not load trashed chat"
              description={resource.error}
              action={<Button onClick={() => void resource.refresh()}>Retry</Button>}
            />
          </div>
        ) : loading ? (
          <LoadingState title="Loading conversation..." />
        ) : resource.notFound ? (
          <div className="p-4">
            <EmptyState
              title="Chat not found in Trash"
              action={<Button onClick={onBack}>Back to Trash</Button>}
            />
          </div>
        ) : (
          <ConversationTranscript
            id={`trashed-chat-transcript-${chatId}`}
            chatId={chatId}
            transcript={resource.transcript}
            isActive={false}
            isWorking={false}
            toolPathDisplayRoot={resource.snapshot?.config.directory}
            htmlRenderBaseUrl={`/api/trash/${encodeURIComponent(chatId)}/html-renders`}
            onLoadToolDetails={resource.loadToolDetails}
            onLoadMoreTranscript={resource.loadMoreTranscript}
            onLoadFullTranscript={resource.loadFullTranscript}
            loadingTranscript={resource.loadingTranscript}
          />
        )}
      </div>
    </div>
  );
}
