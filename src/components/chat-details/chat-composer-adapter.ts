import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelInfo } from "@/contracts";
import { DEFAULT_CHAT_INTERRUPT_REASON, formatAttachmentSize } from "@/shared";
import type { Chat, MessageAttachment } from "@/shared";
import { CHAT_STARTUP_STAGE_LABELS } from "@/shared/chat";
import { createAgentSettings, isAgentProvider } from "@/shared/settings";
import type {
  ConversationComposerProps,
  ConversationComposerStatus,
  ConversationComposerSubmission,
} from "../conversation-composer";
import { executionHostApiPath } from "../../hooks/executionHostActions";
import { apiRequest } from "../../lib/api-client";
import { getClankyClientId } from "../../lib/clanky-client-id";
import {
  uploadComposerAttachments,
  type AttachmentUploadProgress,
} from "../../lib/image-attachments";
import { isAbortError } from "../../lib/request-lifecycle";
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
  isEmbedded,
  isActive,
  isExternallyBusy = false,
  onChatSnapshot,
  markChatStarting,
  refreshChat,
  onSendMessage,
  voice,
}: ChatComposerAdapterOptions): ConversationComposerProps | null {
  const [uploadProgress, setUploadProgress] = useState<AttachmentUploadProgress | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      uploadControllerRef.current?.abort();
      uploadControllerRef.current = null;
      setUploadProgress(null);
    };
  }, [chatId]);

  const cancelUpload = useCallback(() => {
    uploadControllerRef.current?.abort();
  }, []);

  const submit = useCallback(async ({
    message,
    model,
    attachments,
  }: ConversationComposerSubmission): Promise<boolean | void> => {
    if (model) {
      const updatedChat = await apiRequest<Chat>(`/api/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        action: "Update chat model",
        fallbackMessage: "Failed to update chat model",
      });
      onChatSnapshot(updatedChat);
    }

    if (!message && attachments.length === 0) {
      return;
    }

    let uploadedAttachments: MessageAttachment[] = [];
    if (attachments.length > 0) {
      const controller = new AbortController();
      uploadControllerRef.current = controller;
      try {
        uploadedAttachments = await uploadComposerAttachments(
          `/api/chats/${encodeURIComponent(chatId)}`,
          attachments,
          {
            signal: controller.signal,
            onProgress: (progress) => {
              if (!controller.signal.aborted) {
                setUploadProgress(progress);
              }
            },
          },
        );
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          return false;
        }
        throw error;
      } finally {
        if (uploadControllerRef.current === controller) {
          uploadControllerRef.current = null;
        }
        setUploadProgress(null);
      }
    }

    if (onSendMessage) {
      const nextChat = await onSendMessage({
        message: message ?? undefined,
        attachments: uploadedAttachments,
      });
      onChatSnapshot(nextChat);
      return;
    }

    const data = await apiRequest<{ chat?: Chat }>(`/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        attachments: uploadedAttachments,
        clientId: getClankyClientId(),
      }),
      action: "Send chat message",
      fallbackMessage: "Failed to send chat message",
    });
    if (data.chat) {
      onChatSnapshot(data.chat);
    } else if (isActive) {
      await refreshChat();
    } else {
      markChatStarting();
    }
  }, [
    chatId,
    isActive,
    markChatStarting,
    onChatSnapshot,
    onSendMessage,
    refreshChat,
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

  const hostSource = chat?.config.source?.kind === "execution_host"
    ? chat.config.source
    : undefined;
  const hostApiPath = hostSource ? executionHostApiPath(hostSource.executionHost.host) : undefined;
  const hostDirectory = hostSource?.directory;
  const hostProviderID = hostSource
    ? (hostSource.adapter
        ? createAgentSettings(hostSource.adapter).provider
        : (chat && isAgentProvider(chat.config.model.providerID) ? chat.config.model.providerID : undefined))
    : undefined;
  const hostModelCatalogKey = !isEmbedded && hostSource && hostProviderID && hostDirectory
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
    modelWorkspaceId: isEmbedded || chat.config.source?.kind === "execution_host"
      ? undefined
      : chat.config.workspaceId,
    modelCatalogKey: hostModelCatalogKey,
    loadModels: loadHostModels,
    modelEnabled: !isEmbedded,
    active: isActive,
    externallyBusy: isExternallyBusy,
    status,
    voice,
    onSubmit: submit,
    onInterrupt: interrupt,
  };
}
