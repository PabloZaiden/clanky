import { useCallback, useState } from "react";
import { useLiveQuery } from "@pablozaiden/webapp/web";
import {
  CLANKY_REALTIME_RESOURCES,
  type ComposerAttachment,
  type HomeDispatchRecord,
} from "@/shared";
import { useCurrentUser } from "@/platform/web/webapp-config";
import { apiRequest } from "../lib/api-client";
import { getClankyClientId } from "../lib/clanky-client-id";
import {
  uploadComposerAttachments,
  type AttachmentUploadProgress,
} from "../lib/image-attachments";
import { getClankyClientCapabilities } from "../client-sdk/capabilities";
import { useRefreshOnForeground } from "./useDocumentVisibility";

export interface CreateHomeDispatchOptions {
  prompt: string;
  attachments?: readonly ComposerAttachment[];
  draft?: boolean;
  onUploadProgress?: (progress: AttachmentUploadProgress) => void;
  signal?: AbortSignal;
}

export interface UseHomeDispatchesResult {
  available: boolean;
  dispatches: HomeDispatchRecord[];
  loading: boolean;
  error: unknown;
  originClientId: string;
  busyIds: ReadonlySet<string>;
  refresh: () => Promise<void>;
  createDispatch: (options: CreateHomeDispatchOptions) => Promise<HomeDispatchRecord>;
  resolveWorkspaceChoice: (
    dispatchId: string,
    workspaceIds: string[],
    choiceId?: string,
  ) => Promise<HomeDispatchRecord>;
  retryDispatch: (dispatchId: string) => Promise<HomeDispatchRecord>;
  fallbackToQuickChat: (dispatchId: string) => Promise<HomeDispatchRecord>;
  cancelDispatch: (dispatchId: string) => Promise<HomeDispatchRecord>;
  dismissDispatch: (dispatchId: string) => Promise<void>;
}

export function useHomeDispatches(): UseHomeDispatchesResult {
  const user = useCurrentUser();
  const available = getClankyClientCapabilities().controllerAdministration && Boolean(user);
  const originClientId = getClankyClientId();
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());

  const query = useLiveQuery({
    enabled: available,
    load: async (signal) => {
      const response = await apiRequest<{ dispatches: HomeDispatchRecord[] }>("/api/home-dispatches", {
        signal,
        action: "Load home dispatches",
        fallbackMessage: "Failed to load home dispatches",
      });
      return response.dispatches;
    },
    realtime: { resources: [CLANKY_REALTIME_RESOURCES.homeDispatches] },
  });

  const withBusy = useCallback(async <T,>(dispatchId: string, action: () => Promise<T>): Promise<T> => {
    setBusyIds((current) => {
      const next = new Set(current);
      next.add(dispatchId);
      return next;
    });
    try {
      return await action();
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(dispatchId);
        return next;
      });
    }
  }, []);

  const refresh = useCallback(async () => {
    await query.refresh();
  }, [query]);

  useRefreshOnForeground(() => {
    if (!available || query.data === undefined) return;
    return query.refresh();
  });

  const createDispatch = useCallback(async ({
    prompt,
    attachments = [],
    draft = false,
    onUploadProgress,
    signal,
  }: CreateHomeDispatchOptions): Promise<HomeDispatchRecord> => {
    const uploadedAttachments = attachments.length > 0
      ? await uploadComposerAttachments("/api/home-dispatches", attachments, {
        signal,
        onProgress: onUploadProgress,
      })
      : [];
    const response = await apiRequest<{ dispatch: HomeDispatchRecord }>("/api/home-dispatches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        attachments: uploadedAttachments,
        ...(draft ? { draft: true } : {}),
        originClientId,
      }),
      signal,
      action: "Start home dispatch",
      fallbackMessage: "Failed to start routing request",
    });
    void query.refresh();
    return response.dispatch;
  }, [originClientId, query]);

  const resolveWorkspaceChoice = useCallback(async (
    dispatchId: string,
    workspaceIds: string[],
    choiceId?: string,
  ): Promise<HomeDispatchRecord> => {
    return withBusy(dispatchId, async () => {
      const response = await apiRequest<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatchId)}/choose-workspace`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(choiceId ? { choiceId } : {}),
            workspaceIds,
          }),
          action: "Choose workspace",
          fallbackMessage: "Failed to send workspace choice",
        },
      );
      void query.refresh();
      return response.dispatch;
    });
  }, [query, withBusy]);

  const retryDispatch = useCallback(async (dispatchId: string): Promise<HomeDispatchRecord> => {
    return withBusy(dispatchId, async () => {
      const response = await apiRequest<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatchId)}/retry`,
        {
          method: "POST",
          action: "Retry routing request",
          fallbackMessage: "Failed to retry routing request",
        },
      );
      void query.refresh();
      return response.dispatch;
    });
  }, [query, withBusy]);

  const fallbackToQuickChat = useCallback(async (dispatchId: string): Promise<HomeDispatchRecord> => {
    return withBusy(dispatchId, async () => {
      const response = await apiRequest<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatchId)}/fallback-quick-chat`,
        {
          method: "POST",
          action: "Send to Quick Chat",
          fallbackMessage: "Failed to send to Quick Chat",
        },
      );
      void query.refresh();
      return response.dispatch;
    });
  }, [query, withBusy]);

  const cancelDispatch = useCallback(async (dispatchId: string): Promise<HomeDispatchRecord> => {
    return withBusy(dispatchId, async () => {
      const response = await apiRequest<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatchId)}/cancel`,
        {
          method: "POST",
          action: "Cancel routing request",
          fallbackMessage: "Failed to cancel routing request",
        },
      );
      void query.refresh();
      return response.dispatch;
    });
  }, [query, withBusy]);

  const dismissDispatch = useCallback(async (dispatchId: string): Promise<void> => {
    await withBusy(dispatchId, async () => {
      await apiRequest<void>(`/api/home-dispatches/${encodeURIComponent(dispatchId)}`, {
        method: "DELETE",
        action: "Dismiss home dispatch",
        fallbackMessage: "Failed to dismiss item",
      });
      void query.refresh();
    });
  }, [query, withBusy]);

  return {
    available,
    dispatches: query.data ?? [],
    loading: query.loading,
    error: query.error,
    originClientId,
    busyIds,
    refresh,
    createDispatch,
    resolveWorkspaceChoice,
    retryDispatch,
    fallbackToQuickChat,
    cancelDispatch,
    dismissDispatch,
  };
}
