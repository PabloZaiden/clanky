import { useCallback, useRef, useState } from "react";
import { ConfirmModal, Modal, getWebAppClientMode, useToast, type ActionMenuItem, type WebAppRoute } from "@pablozaiden/webapp/web";
import { Button, FolderTreeIcon, TrashIcon } from "../common";
import { RenameModal } from "../RenameModal";
import { appResourceUrl, appSaveResource } from "../../lib/public-path";
import { apiRequest } from "../../lib/api-client";
import type { Chat } from "@/shared";
import {
  getCurrentChatDirectory,
  isChatBusyStatus,
  isStandaloneChat,
} from "@/shared/chat";
import {
  chatInspectionViewActions,
  chatWorkspaceNavigationActions,
  getChatInspectionWorkspaceId,
  type ChatInspection,
} from "../chat-details/chat-inspection-actions";
import { harnessActivityActions } from "./harness-actions";

interface UseChatActionsOptions {
  navigate: (route: WebAppRoute) => void;
  onOpenInspection: (inspection: ChatInspection) => void;
  onCreateChatInCurrentDirectory: (chat: Chat, directory: string) => Promise<void>;
  onChatRenamed?: (chat: Chat) => void | Promise<void>;
  onChatDone?: (chat: Chat) => Chat | null | Promise<Chat | null>;
  onDeleteChat: (chatId: string, options?: { onDeleted?: () => void | Promise<void> }) => Promise<boolean>;
  onChatDeleted?: (chat: Chat) => void | Promise<void>;
  onActionError: (message: string) => void;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useChatActions({
  navigate,
  onOpenInspection,
  onCreateChatInCurrentDirectory,
  onChatRenamed,
  onChatDone,
  onDeleteChat,
  onChatDeleted,
  onActionError,
}: UseChatActionsOptions) {
  const toast = useToast();
  const browserOnly = getWebAppClientMode() === "external";
  const [renameTarget, setRenameTarget] = useState<Chat | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Chat | null>(null);
  const [transcriptTarget, setTranscriptTarget] = useState<Chat | null>(null);
  const [isDeletePending, setIsDeletePending] = useState(false);
  const [isMarkDonePending, setIsMarkDonePending] = useState(false);
  const deletePendingRef = useRef(false);
  const markDonePendingRef = useRef(false);
  const [isSameDirectoryChatPending, setIsSameDirectoryChatPending] = useState(false);
  const [isTranscriptPending, setIsTranscriptPending] = useState(false);

  async function openTranscript(format: "view" | "download"): Promise<void> {
    if (!transcriptTarget || isTranscriptPending) return;
    const popup = format === "view" && !browserOnly ? window.open("about:blank", "_blank") : null;
    if (format === "view" && !browserOnly && !popup) {
      onActionError("Allow pop-ups to open the transcript.");
      return;
    }
    if (popup) popup.opener = null;
    setIsTranscriptPending(true);
    try {
      const suffix = format === "view" ? "transcript.html" : "transcript.md?download=1";
      const path = `/api/chats/${encodeURIComponent(transcriptTarget.config.id)}/${suffix}`;
      if (popup) {
        const resource = await appResourceUrl(path);
        popup.location.replace(resource.url);
      } else {
        await appSaveResource(path, { suggestedName: `transcript.${format === "view" ? "html" : "md"}` });
        if (browserOnly) toast.success("Transcript is ready to export in Settings > Downloads.");
      }
      setTranscriptTarget(null);
    } catch (error) {
      popup?.close();
      onActionError(getErrorMessage(error));
    } finally {
      setIsTranscriptPending(false);
    }
  }

  async function handleRename(newName: string): Promise<void> {
    if (!renameTarget) {
      return;
    }

    const updatedChat = await apiRequest<Chat>(`/api/chats/${encodeURIComponent(renameTarget.config.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
      action: "Rename chat",
      fallbackMessage: "Failed to rename chat",
    });
    await onChatRenamed?.(updatedChat);
  }

  async function confirmDeleteChat(): Promise<void> {
    if (!deleteTarget || deletePendingRef.current) {
      return;
    }

    const target = deleteTarget;
    deletePendingRef.current = true;
    setIsDeletePending(true);
    let handledDelete = false;
    const handleDeleted = async () => {
      handledDelete = true;
      setDeleteTarget(null);
      await onChatDeleted?.(target);
    };
    try {
      const deleted = await onDeleteChat(target.config.id, { onDeleted: handleDeleted });
      if (!deleted) {
        if (!handledDelete) onActionError("Failed to delete chat");
        return;
      }
      if (!handledDelete) {
        await handleDeleted();
      }
    } catch (error) {
      onActionError(getErrorMessage(error));
    } finally {
      deletePendingRef.current = false;
      setIsDeletePending(false);
    }
  }

  const markChatDone = useCallback(async (target: Chat): Promise<void> => {
    if (
      markDonePendingRef.current
      || target.state.status === "done"
      || !isStandaloneChat(target)
      || isChatBusyStatus(target.state.status)
      || target.state.status === "reconnecting"
      || target.state.harness?.providerLimit?.continuation?.status === "attempting"
    ) {
      return;
    }

    markDonePendingRef.current = true;
    setIsMarkDonePending(true);
    try {
      const updated = await onChatDone?.(target);
      if (!updated) {
        throw new Error("Failed to mark chat as done");
      }
    } catch (error) {
      onActionError(getErrorMessage(error));
    } finally {
      markDonePendingRef.current = false;
      setIsMarkDonePending(false);
    }
  }, [onChatDone, onActionError]);

  const createChatInCurrentDirectory = useCallback(async (target: Chat): Promise<void> => {
    if (isSameDirectoryChatPending) {
      return;
    }

    const directory = getCurrentChatDirectory(target);
    if (!directory) {
      onActionError("The current chat worktree is not ready yet.");
      return;
    }

    setIsSameDirectoryChatPending(true);
    try {
      await onCreateChatInCurrentDirectory(target, directory);
    } catch (error) {
      onActionError(getErrorMessage(error));
    } finally {
      setIsSameDirectoryChatPending(false);
    }
  }, [isSameDirectoryChatPending, onActionError, onCreateChatInCurrentDirectory]);

  const getItems = useCallback((chat: Chat): ActionMenuItem[] => {
    const chatId = chat.config.id;
    const status = chat.state.status;
    const hasMessages = chat.state.hasMessages ?? chat.state.messages.length > 0;
    const hasTranscript = chat.state.hasTranscript ?? (hasMessages || chat.state.toolCalls.length > 0);
    const [chatInfoItem, ...planAndDiffItems] = chatInspectionViewActions(
      (view) => onOpenInspection({ chatId, view }),
      { quickInfo: true },
    );
    return [
      {
        id: "new-chat-current-directory",
        label: isSameDirectoryChatPending ? "Creating chat..." : "New Chat here",
        systemImage: "plus.bubble",
        group: "navigate",
        groupLabel: "Navigate",
        onAction: () => void createChatInCurrentDirectory(chat),
        disabled: isSameDirectoryChatPending || !getCurrentChatDirectory(chat),
      },
      ...chatWorkspaceNavigationActions(
        getChatInspectionWorkspaceId(chat),
        (workspaceId) => navigate({ view: "workspace", workspaceId }),
      ),
      ...(isStandaloneChat(chat) && status !== "done" ? [{
        id: "mark-done",
        label: isMarkDonePending ? "Marking as Done..." : "Mark as Done",
        systemImage: "checkmark.circle",
        group: "manage",
        groupLabel: "Manage",
        onAction: () => void markChatDone(chat),
        disabled: isChatBusyStatus(status)
          || status === "reconnecting"
          || chat.state.harness?.providerLimit?.continuation?.status === "attempting"
          || isMarkDonePending,
      }] : []),
      {
        id: "rename",
        label: "Rename",
        systemImage: "pencil",
        group: "manage",
        groupLabel: "Manage",
        onAction: () => setRenameTarget(chat),
      },
      ...(chatInfoItem ? [chatInfoItem] : []),
      {
        id: "open-code-explorer",
        label: "Code Explorer",
        icon: <FolderTreeIcon />,
        systemImage: "folder",
        group: "inspect",
        groupLabel: "Inspect",
        quick: true,
        onAction: () => navigate({ view: "code-explorer", contentType: "chat", chatId }),
      },
      ...harnessActivityActions({
        capabilities: chat.state.harness?.capabilities,
        onOpenActivity: () => onOpenInspection({ chatId, view: "activity" }),
      }),
      ...planAndDiffItems,
      {
        id: "transcript",
        label: "Transcript",
        systemImage: "text.bubble",
        group: "inspect",
        groupLabel: "Inspect",
        onAction: () => setTranscriptTarget(chat),
        disabled: !hasTranscript,
      },
      {
        id: "trash-chat",
        label: "Delete",
        icon: <TrashIcon />,
        systemImage: "trash",
        quick: true,
        onAction: () => {
          if (!deletePendingRef.current) setDeleteTarget(chat);
        },
        disabled: isDeletePending,
        destructive: true,
      },
    ];
  }, [
    createChatInCurrentDirectory,
    isDeletePending,
    isMarkDonePending,
    isSameDirectoryChatPending,
    markChatDone,
    navigate,
    onOpenInspection,
  ]);

  const modals = (
    <>
      <RenameModal
        target="Chat"
        isOpen={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        currentName={renameTarget?.config.name ?? ""}
        onRename={handleRename}
      />
      <ConfirmModal
        isOpen={deleteTarget !== null}
        onClose={() => {
          if (!deletePendingRef.current) setDeleteTarget(null);
        }}
        onConfirm={() => void confirmDeleteChat()}
        title="Delete chat?"
        message={deleteTarget && isStandaloneChat(deleteTarget)
          ? `Move "${deleteTarget.config.name}" to Trash?`
          : `Permanently delete "${deleteTarget?.config.name ?? "this chat"}"?`}
        confirmLabel="Delete"
        variant={deleteTarget && isStandaloneChat(deleteTarget) ? "primary" : "danger"}
        loading={isDeletePending}
      />
      <Modal
        isOpen={transcriptTarget !== null}
        onClose={() => setTranscriptTarget(null)}
        title="Transcript"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTranscriptTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="ghost"
              disabled={isTranscriptPending}
              onClick={() => void openTranscript("download")}
            >
              Download
            </Button>
            <Button
              disabled={isTranscriptPending}
              onClick={() => void openTranscript("view")}
            >
              {browserOnly ? "Download HTML" : "View"}
            </Button>
          </>
        }
      >
        <p>{browserOnly ? "Download the transcript as Markdown or HTML." : "Open the transcript in a standalone window or download it as a Markdown file."}</p>
      </Modal>
    </>
  );

  const dismissModals = useCallback(() => {
    setRenameTarget(null);
    if (!deletePendingRef.current) setDeleteTarget(null);
    setTranscriptTarget(null);
  }, []);

  const deletingChat = isDeletePending ? deleteTarget : null;
  const deletingChatId = deletingChat?.config.id ?? null;

  return { getItems, modals, dismissModals, deletingChat, deletingChatId };
}