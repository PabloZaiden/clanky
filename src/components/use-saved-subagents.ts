import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, type ResourceRealtimeEvent } from "@pablozaiden/webapp/web";
import type { Subagent, SubagentChatSummary, SubagentList } from "@/shared/subagent";
import { apiRequest } from "../lib/api-client";
import { isTransientGatewayError } from "../lib/api-error";
import { createRefreshCoordinator } from "../lib/refresh-coordinator";
import { isAbortError, isTransientTransportError, SNAPSHOT_REQUEST_TIMEOUT_MS } from "../lib/request-lifecycle";

export function useSavedSubagents(
  kind: "chat",
  entityId: string,
  options: { enabled?: boolean } = {},
) {
  const enabled = options.enabled ?? true;
  const [items, setItems] = useState<Subagent[]>([]);
  const [childChats, setChildChats] = useState<SubagentChatSummary[]>([]);
  const [pages, setPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const controller = useRef<AbortController | null>(null);
  const loadedRef = useRef(false);
  const realtimeStatusRef = useRef<"connecting" | "open" | "closed">("connecting");
  const coordinator = useMemo(() => createRefreshCoordinator<void>(), [kind, entityId, pages, enabled]);
  const refresh = useCallback(() => coordinator.runAfterCurrent(async () => {
    if (!enabled) return;
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setLoading(true);
    try {
      const all: Subagent[] = [];
      let nextChildChats: SubagentChatSummary[] = [];
      let before: string | undefined;
      for (let page = 0; page < pages; page++) {
        const result = await apiRequest<SubagentList>(
          `/api/${kind}s/${encodeURIComponent(entityId)}/subagents${before ? `?before=${encodeURIComponent(before)}` : ""}`,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]), action: "Load saved subagents" },
        );
        if (page === 0) {
          nextChildChats = result.childChats ?? [];
        }
        all.push(...result.items);
        before = result.nextCursor;
        if (!before) break;
      }
      if (!signal.aborted) {
        loadedRef.current = true;
        setItems([...new Map(all.map((item) => [item.id, item])).values()]);
        setChildChats(nextChildChats);
        setHasMore(Boolean(before));
        setError(undefined);
      }
    } catch (failure) {
      if (!signal.aborted) {
        const transient = isTransientTransportError(failure, signal) || isTransientGatewayError(failure);
        if (!transient || (!loadedRef.current && realtimeStatusRef.current === "open")) {
          setError(String(failure));
        }
      }
    } finally {
      if (!signal.aborted) { setLoaded(true); setLoading(false); }
    }
  }).catch((failure: unknown) => {
    // Reset can cancel a queued refresh before its request callback runs.
    if (!isAbortError(failure)) throw failure;
  }), [coordinator, enabled, entityId, kind, pages]);
  useEffect(() => {
    loadedRef.current = false;
  }, [kind, entityId, enabled]);
  useEffect(() => {
    if (!enabled) {
      setItems([]);
      setChildChats([]);
      setHasMore(false);
      setLoaded(false);
      setLoading(false);
      setError(undefined);
      return;
    }
    const current = new AbortController();
    controller.current = current;
    if (pages > 1 || realtimeStatusRef.current === "open") {
      void refresh();
    }
    return () => { current.abort(); coordinator.reset(); };
  }, [coordinator, enabled, pages, refresh]);
  const { status: realtimeStatus } = useRealtime<ResourceRealtimeEvent>({
    resources: ["subagents"],
    targets: { chatId: entityId },
    enabled,
    trackLastEvent: false,
    onSubscribed: () => {
      realtimeStatusRef.current = "open";
      void refresh();
    },
    onStatus: (status) => {
      realtimeStatusRef.current = status;
      if (status !== "open") setError(undefined);
    },
    onEvent: () => { void refresh(); },
    onError: (failure) => {
      if (!isTransientTransportError(failure) || (!loadedRef.current && realtimeStatusRef.current === "open")) {
        setError(String(failure));
      }
    },
  });
  realtimeStatusRef.current = realtimeStatus;
  return { items, childChats, hasMore, loaded, loading, error, refresh, loadMore: () => setPages((count) => count + 1) };
}
