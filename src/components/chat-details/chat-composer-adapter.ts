import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ModelInfo } from "@/contracts";
import { DEFAULT_CHAT_INTERRUPT_REASON, formatAttachmentSize, isSideChat, resolveChatAdapter } from "@/shared";
import type { Chat } from "@/shared";
import { CHAT_STARTUP_STAGE_LABELS } from "@/shared/chat";
import { createAgentSettings } from "@/shared/settings";
import { useToast } from "@pablozaiden/webapp/web";
import type {
  ConversationComposerProps,
  ConversationComposerStatus,
  ConversationComposerSubmission,
} from "../conversation-composer";
import { useChatActivityState } from "../../hooks/chat-state-context";
import { executionHostApiPath } from "../../hooks/executionHostActions";
import { apiRequest } from "../../lib/api-client";
import {
  cancelChatMessageSubmission,
  clearFailedChatMessageSubmission,
  getChatMessageSubmissionSnapshot,
  reconcileChatMessageSubmission,
  registerMountedChatComposer,
  startChatMessageSubmission,
  subscribeChatMessageSubmission,
} from "../../lib/chat-message-submissions";
import { type AttachmentUploadProgress } from "../../lib/image-attachments";
import { mergeChatSummarySnapshot, toChatSummarySnapshot } from "../../utils/chat-snapshot";
import {
  getChatErrorMessage,
} from "./chat-lifecycle";
import type { ChatComposerAdapterOptions } from "./types";

function formatUploadStatusLabel(progress: AttachmentUploadProgress): string {
  const percent = progress.totalBytes > 0
    ? Math.min(100, Math.round((progress.bytesUploaded / progress.totalBytes) * 100))
    : 100;
  const target = progress.fileCount > 1
    ? `${progress.filename} (${progress.fileIndex + 1}/${progress.fileCount})`
    : progress.filename;
  return `Uploading ${target} · ${percent}% (${formatAttachmentSize(progress.bytesUploaded)} / ${formatAttachmentSize(progress.totalBytes)})`;
}

export function useChatComposerAdapter({
  chat,
  chatId,
  workspace,
  transcriptMessages,
  isEmbedded,
  isActive,
  isExternallyBusy = false,
  onChatSnapshot,
  markChatStarting,
  refreshChat,
  onSendMessage,
  voice,
}: ChatComposerAdapterOptions): ConversationComposerProps | null {
  const { setChats } = useChatActivityState();
  const { error: notifyError } = useToast();
  const hasChat = Boolean(chat);
  const chatName = chat?.config.name;
  const callbacksRef = useRef({
    onChatSnapshot,
    refreshChat,
    markChatStarting,
    isActive,
  });
  callbacksRef.current = {
    onChatSnapshot,
    refreshChat,
    markChatStarting,
    isActive,
  };

  const subscribeSubmission = useCallback(
    (listener: () => void) => subscribeChatMessageSubmission(chatId, listener),
    [chatId],
  );
  const getSubmissionSnapshot = useCallback(
    () => getChatMessageSubmissionSnapshot(chatId),
    [chatId],
  );
  const submissionSnapshot = useSyncExternalStore(
    subscribeSubmission,
    getSubmissionSnapshot,
    getSubmissionSnapshot,
  );

  useEffect(() => {
    if (!hasChat) {
      return;
    }
    return registerMountedChatComposer(chatId, {
      onChatSnapshot: (nextChat) => callbacksRef.current.onChatSnapshot(nextChat),
      refreshChat: () => callbacksRef.current.refreshChat(),
      markChatStarting: () => callbacksRef.current.markChatStarting(),
      isActive: () => callbacksRef.current.isActive,
    });
  }, [chatId, hasChat]);

  useEffect(() => {
    if (!chat) {
      return;
    }
    reconcileChatMessageSubmission(chatId, chat, transcriptMessages);
  }, [chat, chatId, transcriptMessages]);

  const cancelUpload = useCallback(() => {
    cancelChatMessageSubmission(chatId);
  }, [chatId]);

  const handleDraftChange = useCallback(() => {
    clearFailedChatMessageSubmission(chatId);
  }, [chatId]);

  const onUnmountedChatSnapshot = useCallback((nextChat: Chat) => {
    const summary = toChatSummarySnapshot(nextChat);
    setChats((current) => {
      if (!current.some((entry) => entry.config.id === summary.config.id)) {
        return current;
      }
      return current.map((entry) => (
        entry.config.id === summary.config.id
          ? mergeChatSummarySnapshot(entry, summary)
          : entry
      ));
    });
  }, [setChats]);

  const submit = useCallback(async ({
    message,
    model,
    attachments,
    submissionId,
  }: ConversationComposerSubmission): Promise<boolean | void> => (
    startChatMessageSubmission({
      chatId,
      message,
      model,
      attachments,
      submissionId,
      isActive,
      sendMessage: onSendMessage,
      onUnmountedChatSnapshot,
      onBackgroundFailure: (errorMessage) => {
        notifyError(chatName ? `${chatName}: ${errorMessage}` : errorMessage);
      },
    })
  ), [
    chatId,
    chatName,
    isActive,
    notifyError,
    onSendMessage,
    onUnmountedChatSnapshot,
  ]);

  const createDraft = useCallback(async ({
    message,
    model,
    attachments,
    submissionId,
  }: ConversationComposerSubmission): Promise<boolean | void> => (
    startChatMessageSubmission({
      chatId,
      message,
      model,
      attachments,
      submissionId,
      draft: true,
      isActive,
      sendMessage: onSendMessage,
      onUnmountedChatSnapshot,
      onBackgroundFailure: (errorMessage) => {
        notifyError(chatName ? `${chatName}: ${errorMessage}` : errorMessage);
      },
    })
  ), [
    chatId,
    chatName,
    isActive,
    notifyError,
    onSendMessage,
    onUnmountedChatSnapshot,
  ]);

  const interrupt = useCallback(async (): Promise<void> => {
    try {
      const nextChat = await apiRequest<Chat>(`/api/chats/${chatId}/interrupt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: DEFAULT_CHAT_INTERRUPT_REASON }),
        action: "Interrupt chat",
        fallbackMessage: "Failed to interrupt chat",
      });
      onChatSnapshot(nextChat);
    } catch (error) {
      throw new Error(getChatErrorMessage(error), { cause: error });
    }
  }, [chatId, onChatSnapshot]);

  const allowModelSelection = !isEmbedded || Boolean(chat && isSideChat(chat));
  const chatAdapter = (chat ? resolveChatAdapter(chat, workspace) : undefined) ?? undefined;
  const hostSource = chat?.config.source?.kind === "execution_host"
    ? chat.config.source
    : undefined;
  const hostApiPath = hostSource ? executionHostApiPath(hostSource.executionHost.host) : undefined;
  const hostDirectory = hostSource?.directory;
  const hostProviderID = hostSource && chatAdapter
    ? createAgentSettings(chatAdapter).provider
    : undefined;
  const hostModelCatalogKey = allowModelSelection && hostSource && hostProviderID && hostDirectory
    ? `execution-host:${hostSource.executionHost.targetKey}:${hostProviderID}:${hostDirectory}`
    : undefined;
  const loadHostModels = useMemo(() => {
    if (!hostModelCatalogKey || !hostApiPath || !hostProviderID || !hostDirectory) {
      return undefined;
    }
    return (signal: AbortSignal) => apiRequest<ModelInfo[]>(`${hostApiPath}/chat-models`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerID: hostProviderID, directory: hostDirectory }),
      signal,
      action: "Discover execution-host models",
      fallbackMessage: "Failed to discover models on this server",
    });
  }, [hostApiPath, hostDirectory, hostModelCatalogKey, hostProviderID]);

  if (!chat) {
    return null;
  }

  const { pendingSubmission, uploadProgress, completedSubmissionId, acceptedSubmissionId } = submissionSnapshot;
  let status: ConversationComposerStatus | undefined;
  if (uploadProgress) {
    status = {
      label: formatUploadStatusLabel(uploadProgress),
      onCancel: cancelUpload,
    };
  } else if (chat.state.startupStage) {
    status = {
      label: `${CHAT_STARTUP_STAGE_LABELS[chat.state.startupStage]}...`,
    };
  }

  return {
    draftId: `chat:${chatId}`,
    attachmentPreviewChatId: chatId,
    currentModel: chat.config.model,
    modelWorkspaceId: !allowModelSelection || chat.config.source?.kind === "execution_host"
      ? undefined
      : chat.config.workspaceId,
    modelAdapter: !allowModelSelection || chat.config.source?.kind === "execution_host"
      ? undefined
      : chatAdapter,
    modelCatalogKey: hostModelCatalogKey,
    loadModels: loadHostModels,
    modelEnabled: allowModelSelection,
    active: isActive,
    externallyBusy: isExternallyBusy || pendingSubmission?.status === "submitting",
    status,
    pendingSubmission,
    completedSubmissionId,
    acceptedSubmissionId,
    onDraftChange: handleDraftChange,
    voice,
    onSubmit: submit,
    onCreateDraft: createDraft,
    onInterrupt: interrupt,
  };
}
