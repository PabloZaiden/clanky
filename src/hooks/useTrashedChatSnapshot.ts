import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime } from "@pablozaiden/webapp/web";
import { mergeTranscriptSnapshot, type ChatTranscript } from "@/shared";
import type { TrashedChatSnapshot } from "@/contracts/schemas/chat-trash";
import { readApiResponse, requestApiResponse } from "../lib/api-client";
import { isAbortError, SNAPSHOT_REQUEST_TIMEOUT_MS } from "../lib/request-lifecycle";
import { useTranscriptToolDetails } from "./useTranscriptToolDetails";

function createEmptyTranscript(): ChatTranscript {
  return {
    messages: [],
    logs: [],
    toolCalls: [],
    revision: "",
    position: { epoch: "", revision: 0 },
    totalEntries: 0,
    isPartial: false,
    loadedResponses: 0,
    totalResponses: 0,
    hasOlder: false,
  };
}

export function useTrashedChatSnapshot(chatId: string) {
  const baseUrl = `/api/trash/${encodeURIComponent(chatId)}`;
  const [snapshot, setSnapshot] = useState<TrashedChatSnapshot | null>(null);
  const [transcript, setTranscriptState] = useState<ChatTranscript>(createEmptyTranscript);
  const [loading, setLoading] = useState(true);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const etagRef = useRef<string | null>(null);
  const snapshotControllerRef = useRef<AbortController | null>(null);
  const historyControllerRef = useRef<AbortController | null>(null);
  const initialLoadSettledRef = useRef(false);
  const subscribedGenerationRef = useRef<number | null>(null);

  const setTranscript = useCallback(
    (next: ChatTranscript | ((current: ChatTranscript) => ChatTranscript)) => {
      setTranscriptState((current) => {
        const updated = typeof next === "function" ? next(current) : next;
        transcriptRef.current = updated;
        return updated;
      });
    },
    [],
  );

  const { withToolDetails, loadToolDetails } = useTranscriptToolDetails({
    resourceId: chatId,
    resourceLabel: "Trashed chat",
    baseUrl,
    getTranscript: () => transcriptRef.current,
    setTranscript,
  });

  const loadSnapshot = useCallback(async (options: { full?: boolean; revalidate?: boolean } = {}) => {
    snapshotControllerRef.current?.abort();
    const controller = new AbortController();
    snapshotControllerRef.current = controller;
    if (options.full) {
      setLoadingTranscript(true);
    } else if (!options.revalidate) {
      setLoading(true);
      setError(null);
    }
    const headers: Record<string, string> = {};
    if (options.revalidate && !options.full && etagRef.current) {
      headers["If-None-Match"] = etagRef.current;
    }
    const url = options.full ? `${baseUrl}/snapshot?full=1` : `${baseUrl}/snapshot`;
    try {
      const response = await requestApiResponse(url, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
        headers,
        action: "Fetch trashed chat snapshot",
        fallbackMessage: "Failed to load trashed chat",
        acceptedStatuses: [304, 404],
      });
      if (controller.signal.aborted) return;
      if (response.status === 304) {
        setNotFound(false);
        setError(null);
        return;
      }
      if (response.status === 404) {
        etagRef.current = null;
        setSnapshot(null);
        setTranscript(createEmptyTranscript());
        setNotFound(true);
        setError(null);
        return;
      }
      const loaded = await readApiResponse<TrashedChatSnapshot>(response);
      if (controller.signal.aborted) return;
      etagRef.current = response.headers.get("ETag");
      setSnapshot(loaded);
      setTranscript(withToolDetails(loaded.transcript));
      setNotFound(false);
      setError(null);
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) {
        setError(String(failure));
      }
    } finally {
      if (snapshotControllerRef.current === controller) {
        snapshotControllerRef.current = null;
        initialLoadSettledRef.current = true;
        setLoading(false);
        if (options.full) setLoadingTranscript(false);
      }
    }
  }, [baseUrl, setTranscript, withToolDetails]);

  useEffect(() => {
    etagRef.current = null;
    initialLoadSettledRef.current = false;
    historyControllerRef.current?.abort();
    historyControllerRef.current = null;
    setSnapshot(null);
    setTranscript(createEmptyTranscript());
    setNotFound(false);
    setError(null);
    setLoadingTranscript(false);
    void loadSnapshot();
    return () => {
      snapshotControllerRef.current?.abort();
      historyControllerRef.current?.abort();
    };
  }, [chatId, loadSnapshot, setTranscript]);

  useRealtime({
    resources: ["trash"],
    trackLastEvent: false,
    onSubscribed: (activation) => {
      const reconnected = subscribedGenerationRef.current !== null;
      subscribedGenerationRef.current = activation.generation;
      if (reconnected || initialLoadSettledRef.current) {
        void loadSnapshot({ revalidate: true });
      }
    },
    onEvent: () => {
      void loadSnapshot({ revalidate: true });
    },
  });

  const loadMoreTranscript = useCallback(async () => {
    const cursor = transcriptRef.current.nextCursor;
    if (!cursor || historyControllerRef.current) return;
    const controller = new AbortController();
    historyControllerRef.current = controller;
    setLoadingTranscript(true);
    try {
      const response = await requestApiResponse(
        `${baseUrl}/snapshot?before=${encodeURIComponent(cursor)}`,
        {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
          action: "Load older trashed chat transcript",
          fallbackMessage: "Failed to load older messages",
          acceptedStatuses: [404],
        },
      );
      if (controller.signal.aborted) return;
      if (response.status === 404) {
        setSnapshot(null);
        setTranscript(createEmptyTranscript());
        setNotFound(true);
        return;
      }
      const loaded = await readApiResponse<TrashedChatSnapshot>(response);
      if (controller.signal.aborted) return;
      setTranscript((current) => withToolDetails(mergeTranscriptSnapshot(current, loaded.transcript)));
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) {
        setError(String(failure));
      }
    } finally {
      if (historyControllerRef.current === controller) {
        historyControllerRef.current = null;
        setLoadingTranscript(false);
      }
    }
  }, [baseUrl, setTranscript, withToolDetails]);

  const loadFullTranscript = useCallback(async () => {
    await loadSnapshot({ full: true });
  }, [loadSnapshot]);

  const refresh = useCallback(async () => {
    await loadSnapshot();
  }, [loadSnapshot]);

  return {
    snapshot,
    transcript,
    loading,
    loadingTranscript,
    notFound,
    error,
    loadToolDetails,
    loadMoreTranscript,
    loadFullTranscript,
    refresh,
  };
}
