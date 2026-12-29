import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  createVersionedSyncController,
  RealtimeResyncRequiredError,
  useRealtime,
  type ResourceRealtimeEvent,
} from "@pablozaiden/webapp/web";
import {
  applyTranscriptStreamEvent,
  mergeTranscriptSnapshot,
  type ChatTranscript,
  type TranscriptContentEvent,
  type ToolCallData,
  type TranscriptSnapshotOptions,
} from "@/shared";
import { readApiResponse, requestApiResponse } from "../lib/api-client";
import { isTransientGatewayError } from "../lib/api-error";
import { isAbortError, isTransientTransportError, SNAPSHOT_REQUEST_TIMEOUT_MS } from "../lib/request-lifecycle";
import { markStreamingText } from "../lib/streaming-text";
import { useDocumentVisibility } from "./useDocumentVisibility";
import { toTranscriptStreamEvent } from "./transcript-event-adapter";
import { useTranscriptToolDetails } from "./useTranscriptToolDetails";
import type { TranscriptResourceChange } from "@/shared/realtime";
import {
  isPerformanceCaptureEnabled,
  notePerformanceChatOpenFailure,
  notePerformanceChatOpenSnapshot,
  notePerformanceChatSnapshot,
  performanceFailure,
} from "@/platform/web/performance-stats";
import { getClientSession, getClientStorageScope, subscribeClientSession } from "@/platform/web/client-session";
import { clankyClientRuntime } from "@/platform/web/runtime";

export interface TranscriptResourceSnapshot<TResource> {
  resource: TResource;
  transcript: ChatTranscript;
}

interface TranscriptSyncSnapshot<TResource> extends TranscriptResourceSnapshot<TResource> {
  replacesHistory: boolean;
  expandedWindow: boolean;
  requestStarted?: number;
  requestFinished?: number;
}

interface CachedTranscriptEntry {
  etag: string | null;
  resource: unknown;
  transcript: ChatTranscript;
  replacesHistory: boolean;
  expandedWindow: boolean;
}

const MAX_TRANSCRIPT_CACHE_ENTRIES = 16;
const transcriptSnapshotCache = new Map<string, CachedTranscriptEntry>();

function getTranscriptCacheScope(): string {
  const runtime = clankyClientRuntime.getSnapshot();
  const session = getClientSession();
  const ready = runtime.ready && (!session.enabled || (session.ready && session.authenticated));
  if (!ready) return "";
  const scope = session.enabled ? getClientStorageScope() : runtime.scope;
  return `${runtime.generation}:${session.generation}:${scope}`;
}

let activeTranscriptCacheScope = getTranscriptCacheScope();

function syncTranscriptCacheScope(): string {
  const nextScope = getTranscriptCacheScope();
  if (nextScope !== activeTranscriptCacheScope) {
    activeTranscriptCacheScope = nextScope;
    transcriptSnapshotCache.clear();
  }
  return nextScope;
}

clankyClientRuntime.subscribe(() => {
  syncTranscriptCacheScope();
});
subscribeClientSession(() => {
  syncTranscriptCacheScope();
});

function buildTranscriptCacheKey(scope: string, url: string): string {
  return `${scope}\0${url}`;
}

function readTranscriptCache<TResource>(
  url: string,
  expectedScope?: string,
): (Omit<CachedTranscriptEntry, "resource"> & { resource: TResource }) | undefined {
  const currentScope = syncTranscriptCacheScope();
  if (!currentScope || (expectedScope !== undefined && currentScope !== expectedScope)) {
    return undefined;
  }
  const key = buildTranscriptCacheKey(currentScope, url);
  const entry = transcriptSnapshotCache.get(key);
  if (!entry) return undefined;
  transcriptSnapshotCache.delete(key);
  transcriptSnapshotCache.set(key, entry);
  return entry as Omit<CachedTranscriptEntry, "resource"> & { resource: TResource };
}

function writeTranscriptCache<TResource>(
  url: string,
  entry: Omit<CachedTranscriptEntry, "resource"> & { resource: TResource },
  expectedScope: string,
): void {
  const currentScope = syncTranscriptCacheScope();
  if (!currentScope || currentScope !== expectedScope) {
    return;
  }
  const key = buildTranscriptCacheKey(currentScope, url);
  transcriptSnapshotCache.delete(key);
  transcriptSnapshotCache.set(key, entry);
  while (transcriptSnapshotCache.size > MAX_TRANSCRIPT_CACHE_ENTRIES) {
    const oldestKey = transcriptSnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    transcriptSnapshotCache.delete(oldestKey);
  }
}

function evictTranscriptCacheForBaseUrl(baseUrl: string, expectedScope?: string): void {
  const currentScope = syncTranscriptCacheScope();
  if (!currentScope || (expectedScope !== undefined && currentScope !== expectedScope)) {
    return;
  }
  const prefix = buildTranscriptCacheKey(currentScope, `${baseUrl}/snapshot`);
  for (const key of [...transcriptSnapshotCache.keys()]) {
    if (key === prefix || key.startsWith(`${prefix}?`)) {
      transcriptSnapshotCache.delete(key);
    }
  }
}

export function clearTranscriptSnapshotCache(): void {
  transcriptSnapshotCache.clear();
}

export interface TranscriptResourceState<TResource> {
  resource: TResource | null;
  getResource: () => TResource | null;
  setResource: Dispatch<SetStateAction<TResource | null>>;
}

export interface UseTranscriptResourceOptions<TResource, TSnapshot> {
  resourceId: string;
  resourceLabel: string;
  stream: "chat" | "automation.run" | "subagent";
  baseUrl: string;
  metadataUrl?: string;
  initialResource?: TResource | null;
  performanceDiagnostics?: boolean;
  resourceState?: TranscriptResourceState<TResource>;
  decodeSnapshot: (snapshot: TSnapshot) => TranscriptResourceSnapshot<TResource>;
  mergeResource?: (current: TResource | null, incoming: TResource) => TResource;
}

export interface UseTranscriptResourceResult<TResource> {
  resource: TResource | null;
  setResource: Dispatch<SetStateAction<TResource | null>>;
  transcript: ChatTranscript;
  loading: boolean;
  loadingTranscript: boolean;
  error: string | null;
  notFound: boolean;
  refresh: () => Promise<void>;
  loadMoreTranscript: () => Promise<void>;
  loadFullTranscript: () => Promise<void>;
  loadToolDetails: (toolCallId: string, signal?: AbortSignal) => Promise<ToolCallData | null>;
  realtimeStatus: "connecting" | "open" | "closed";
  isResyncing: boolean;
  resyncVersion: number;
}

type ContentEvent = TranscriptContentEvent;

const STREAMS = {
  chat: { resource: "chats", target: "chatId" },
  "automation.run": { resource: "automation-runs", target: "automationRunId" },
  subagent: { resource: "subagents", target: "subagentId" },
} as const;
const CONTENT_SUFFIXES = ["message", "message.delta", "log", "log.delta", "tool_call"];

export function createEmptyTranscript(): ChatTranscript {
  return {
    messages: [], logs: [], toolCalls: [],
    revision: "",
    position: { epoch: "", revision: 0 },
    totalEntries: 0, isPartial: false, loadedResponses: 0,
    totalResponses: 0, hasOlder: false,
  };
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildSnapshotUrl(baseUrl: string, options: TranscriptSnapshotOptions = {}): string {
  const params = new URLSearchParams();
  if (options.full) params.set("full", "1");
  else if (options.before) params.set("before", options.before);
  else if (options.since) params.set("since", options.since);
  return `${baseUrl}/snapshot${params.size ? `?${params}` : ""}`;
}

function findLastMessageById<T extends { id: string }>(
  messages: readonly T[],
  id: string,
): T | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.id === id) {
      return messages[index];
    }
  }
  return undefined;
}

function reduceContent<T>(
  snapshot: TranscriptSyncSnapshot<T> | null,
  event: ContentEvent,
): TranscriptSyncSnapshot<T> | null {
  if (!snapshot) throw new RealtimeResyncRequiredError("Transcript content arrived without a resource baseline");
  const adapted = toTranscriptStreamEvent(event);
  const update = adapted ? applyTranscriptStreamEvent(snapshot.transcript, adapted) : null;
  if (update?.gapDetected) throw new RealtimeResyncRequiredError("Transcript content does not match its versioned predecessor");
  const transcript = update?.transcript ?? snapshot.transcript;
  if (adapted?.type === "transcript.message.delta") {
    const message = findLastMessageById(transcript.messages, adapted.messageId);
    if (message) markStreamingText(
      message,
      findLastMessageById(snapshot.transcript.messages, adapted.messageId),
      adapted.baseLength,
    );
  }
  return {
    ...snapshot,
    replacesHistory: false,
    transcript: {
      ...transcript,
      position: event.streamPosition!,
    },
  };
}

export function useTranscriptResource<TResource, TSnapshot>(
  options: UseTranscriptResourceOptions<TResource, TSnapshot>,
): UseTranscriptResourceResult<TResource> {
  const { resourceId, resourceLabel, baseUrl, metadataUrl, stream, initialResource = null, resourceState } = options;
  const settings = useRef(options);
  settings.current = options;
  const initialCacheUrl = buildSnapshotUrl(baseUrl);
  const initialCached = readTranscriptCache<TResource>(initialCacheUrl);
  const [localResource, setLocalResource] = useState<TResource | null>(
    initialResource ?? initialCached?.resource ?? null,
  );
  const [transcript, setTranscriptState] = useState<ChatTranscript>(
    () => initialCached?.transcript ?? createEmptyTranscript(),
  );
  const visible = useDocumentVisibility();
  const wasVisibleRef = useRef(visible);
  const [loading, setLoading] = useState(!initialCached);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [hasBaseline, setHasBaseline] = useState(Boolean(initialCached));
  const [resyncInFlight, setResyncInFlight] = useState(false);
  const [resyncVersion, setResyncVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [metadataError, setMetadataError] = useState<Error | undefined>(undefined);
  const [dismissedMetadataError, setDismissedMetadataError] = useState<Error | undefined>(undefined);
  const [notFound, setNotFound] = useState(false);
  const resourceRef = useRef<TResource | null>(localResource);
  const transcriptRef = useRef(transcript);
  const hasBaselineRef = useRef(Boolean(initialCached));
  const realtimeStatusRef = useRef<"connecting" | "open" | "closed">("connecting");
  const expectResyncLoadRef = useRef(false);
  const triggerForegroundResyncRef = useRef<(() => void) | null>(null);
  const metadataErrorRef = useRef<Error | undefined>(undefined);
  const metadataControllerRef = useRef<AbortController | null>(null);
  const windowRef = useRef<TranscriptSnapshotOptions>({});
  const historyRef = useRef<ChatTranscript | null>(null);
  const historyController = useRef<AbortController | null>(null);
  const sync = useRef<ReturnType<typeof createVersionedSyncController<
    TranscriptSyncSnapshot<TResource> | null, ContentEvent
  >> | null>(null);

  const getResource = useCallback(() => {
    const external = settings.current.resourceState;
    return external ? external.getResource() : resourceRef.current;
  }, []);
  const setResource = useCallback<Dispatch<SetStateAction<TResource | null>>>((next) => {
    const current = getResource();
    const resolved = typeof next === "function"
      ? (next as (value: TResource | null) => TResource | null)(current)
      : next;
    resourceRef.current = resolved;
    if (resolved !== null) setNotFound(false);
    const external = settings.current.resourceState;
    if (external) external.setResource(resolved);
    else setLocalResource(resolved);
  }, [getResource]);
  const setTranscript = useCallback<Dispatch<SetStateAction<ChatTranscript>>>((next) => {
    const resolved = typeof next === "function" ? next(transcriptRef.current) : next;
    transcriptRef.current = resolved;
    setTranscriptState(resolved);
  }, []);
  const getTranscript = useCallback(() => transcriptRef.current, []);
  const { loadToolDetails, withToolDetails } = useTranscriptToolDetails({
    resourceId, resourceLabel, baseUrl, getTranscript, setTranscript,
  });
  const clearResource = useCallback((message?: string) => {
    hasBaselineRef.current = false;
    setHasBaseline(false);
    expectResyncLoadRef.current = false;
    setResyncInFlight(false);
    evictTranscriptCacheForBaseUrl(baseUrl);
    setResource(null);
    setTranscript(createEmptyTranscript());
    setNotFound(true);
    setLoading(false);
    setError(message ?? null);
    setDismissedMetadataError(metadataErrorRef.current);
  }, [baseUrl, setResource, setTranscript]);

  const isMetadataOnly = (event: ResourceRealtimeEvent<TranscriptResourceChange>) =>
    Boolean(metadataUrl) && event.action === "changed" && event.payload?.transcript === "unchanged";

  const refreshMetadata = useCallback(async () => {
    if (!metadataUrl) return;
    metadataControllerRef.current?.abort();
    const controller = new AbortController();
    metadataControllerRef.current = controller;
    const requestScope = syncTranscriptCacheScope();
    try {
      const response = await requestApiResponse(metadataUrl, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
        action: `Fetch ${resourceLabel} metadata`,
        fallbackMessage: `Failed to fetch ${resourceLabel}`,
        acceptedStatuses: [404],
      });
      if (controller.signal.aborted || syncTranscriptCacheScope() !== requestScope) return;
      metadataErrorRef.current = undefined;
      setMetadataError(undefined);
      setDismissedMetadataError(undefined);
      if (response.status === 404) {
        void sync.current?.refresh();
        return;
      }
      const incoming = await readApiResponse<TResource>(response);
      if (controller.signal.aborted || syncTranscriptCacheScope() !== requestScope) return;
      setResource((current) => {
        const merged = settings.current.mergeResource?.(current, incoming) ?? incoming;
        const cacheUrl = buildSnapshotUrl(baseUrl);
        const cached = readTranscriptCache<TResource>(cacheUrl, requestScope);
        if (cached) {
          writeTranscriptCache(cacheUrl, { ...cached, etag: null, resource: merged }, requestScope);
        }
        return merged;
      });
    } catch (failure) {
      if (controller.signal.aborted || isAbortError(failure)) return;
      const err = failure instanceof Error ? failure : new Error(String(failure));
      metadataErrorRef.current = err;
      setMetadataError(err);
    } finally {
      if (metadataControllerRef.current === controller) {
        metadataControllerRef.current = null;
      }
    }
  }, [baseUrl, metadataUrl, resourceLabel, setResource]);

  const { status: metadataRealtimeStatus } = useRealtime<ResourceRealtimeEvent<TranscriptResourceChange>>({
    resources: [STREAMS[stream].resource],
    ids: [resourceId],
    enabled: Boolean(metadataUrl),
    trackLastEvent: false,
    predicate: isMetadataOnly,
    onEvent: () => { void refreshMetadata(); },
  });

  useEffect(() => {
    const effectScope = syncTranscriptCacheScope();
    const initialUrl = buildSnapshotUrl(baseUrl);
    const cachedInitial = readTranscriptCache<TResource>(initialUrl, effectScope);
    windowRef.current = {};
    historyRef.current = null;
    metadataControllerRef.current?.abort();
    metadataControllerRef.current = null;
    metadataErrorRef.current = undefined;
    expectResyncLoadRef.current = false;
    setResyncInFlight(false);
    setResyncVersion(0);
    setMetadataError(undefined);
    setDismissedMetadataError(undefined);
    setLoadingTranscript(false);
    setNotFound(false);
    setError(null);

    let committedResource: TResource | null | undefined;
    let committedTranscript: ChatTranscript | undefined;
    let recordedOpenSnapshot = false;
    let disposed = false;
    let foregroundPrefetchActive = false;
    let ownerResyncActive = false;
    const syncResyncInFlight = () => {
      if (!disposed) {
        setResyncInFlight(foregroundPrefetchActive || ownerResyncActive);
      }
    };

    if (cachedInitial) {
      hasBaselineRef.current = true;
      setHasBaseline(true);
      committedTranscript = cachedInitial.transcript;
      // Keep cached snapshots isolated from live shared/caller resource metadata;
      // only seed from the cache when no live resource is present yet.
      const existingResource = settings.current.resourceState
        ? getResource()
        : settings.current.initialResource ?? null;
      if (existingResource !== null) {
        resourceRef.current = existingResource;
        if (settings.current.resourceState) {
          committedResource = cachedInitial.resource;
        } else {
          setLocalResource(existingResource);
        }
      } else {
        committedResource = cachedInitial.resource;
        resourceRef.current = cachedInitial.resource;
        setResource((current) => current ?? cachedInitial.resource);
      }
      setTranscript(withToolDetails(cachedInitial.transcript));
      setLoading(false);
    } else {
      hasBaselineRef.current = false;
      setHasBaseline(false);
      resourceRef.current = settings.current.initialResource ?? null;
      setLocalResource(resourceRef.current);
      setTranscript(createEmptyTranscript());
      setLoading(true);
    }

    const resolveCurrentWindow = (): TranscriptSnapshotOptions => (
      windowRef.current.full ? { full: true } : historyRef.current
        ? historyRef.current.nextCursor ? { since: historyRef.current.nextCursor } : { full: true }
        : windowRef.current
    );

    const fetchSnapshotRequest = async (
      url: string,
      window: TranscriptSnapshotOptions,
      signal: AbortSignal,
    ): Promise<
      | { status: 404 }
      | { status: 304; snapshot: TranscriptSyncSnapshot<TResource> }
      | { status: 200; snapshot: TranscriptSyncSnapshot<TResource>; etag: string | null }
    > => {
      const requestStarted = settings.current.performanceDiagnostics && isPerformanceCaptureEnabled()
        ? performance.now()
        : undefined;
      const requestScope = syncTranscriptCacheScope();
      const cached = readTranscriptCache<TResource>(url, requestScope);
      const headers = cached?.etag ? { "If-None-Match": cached.etag } : undefined;
      const response = await requestApiResponse(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
        headers,
        action: `Fetch ${resourceLabel} snapshot`,
        fallbackMessage: `Failed to fetch ${resourceLabel}`,
        acceptedStatuses: cached?.etag ? [304, 404] : [404],
      });
      if (syncTranscriptCacheScope() !== requestScope) {
        throw new DOMException("Client session changed", "AbortError");
      }
      if (response.status === 404) {
        evictTranscriptCacheForBaseUrl(baseUrl, requestScope);
        return { status: 404 };
      }
      if (response.status === 304 && cached) {
        return {
          status: 304,
          snapshot: {
            resource: cached.resource,
            transcript: cached.transcript,
            replacesHistory: cached.replacesHistory,
            expandedWindow: cached.expandedWindow,
            requestStarted,
            requestFinished: requestStarted === undefined ? undefined : performance.now(),
          },
        };
      }
      const body = await readApiResponse<TSnapshot>(response);
      if (syncTranscriptCacheScope() !== requestScope) {
        throw new DOMException("Client session changed", "AbortError");
      }
      const decoded = settings.current.decodeSnapshot(body);
      const replacesHistory = Boolean(window.full || window.since);
      const expandedWindow = Boolean(window.full || window.since);
      const etag = response.headers.get("ETag");
      const snapshot: TranscriptSyncSnapshot<TResource> = {
        ...decoded,
        replacesHistory,
        expandedWindow,
        requestStarted,
        requestFinished: requestStarted === undefined ? undefined : performance.now(),
      };
      writeTranscriptCache(url, {
        etag,
        resource: decoded.resource,
        transcript: decoded.transcript,
        replacesHistory,
        expandedWindow,
      }, requestScope);
      return { status: 200, snapshot, etag };
    };

    // On cold open (no cache hit), start fetching the initial snapshot immediately
    // in parallel with realtime subscribe so mobile opens do not wait an extra RTT.
    let prefetchController: AbortController | null = null;
    let pendingPrefetch: Promise<void> | null = null;
    if (!cachedInitial) {
      prefetchController = new AbortController();
      pendingPrefetch = fetchSnapshotRequest(initialUrl, {}, prefetchController.signal)
        .then((result) => {
          if (disposed || committedTranscript || syncTranscriptCacheScope() !== effectScope) return;
          if (result.status !== 200) return;
          const prefetched = result.snapshot;
          hasBaselineRef.current = true;
          setHasBaseline(true);
          committedResource = prefetched.resource;
          committedTranscript = prefetched.transcript;
          if (prefetched.requestStarted !== undefined && prefetched.requestFinished !== undefined && !recordedOpenSnapshot) {
            recordedOpenSnapshot = true;
            notePerformanceChatOpenSnapshot(resourceId, prefetched.requestStarted, prefetched.requestFinished);
          }
          setLoading(false);
          setError(null);
          setDismissedMetadataError(metadataErrorRef.current);
          setResource((current) => settings.current.mergeResource?.(current, prefetched.resource) ?? prefetched.resource);
          if (prefetched.replacesHistory) historyRef.current = prefetched.transcript;
          setTranscript(withToolDetails(prefetched.transcript));
        })
        .catch(() => {
          // Authoritative versioned sync load handles errors and retries after subscribe.
        })
        .finally(() => {
          pendingPrefetch = null;
        });
    }

    // On foreground return, start a conditional snapshot fetch immediately in parallel
    // with realtime reconnection so updated messages do not wait for subscribe round-trips.
    let foregroundPrefetchController: AbortController | null = null;
    let pendingForegroundPrefetch: { url: string; promise: Promise<void> } | null = null;
    let pendingResyncCommit = false;
    let resumeRetries = 0;
    const owner = createVersionedSyncController<TranscriptSyncSnapshot<TResource> | null, ContentEvent>({
      load: async ({ signal }) => {
        const window = resolveCurrentWindow();
        const url = buildSnapshotUrl(baseUrl, window);
        const isResyncLoad = expectResyncLoadRef.current;
        pendingResyncCommit = false;
        if (isResyncLoad) {
          ownerResyncActive = true;
          syncResyncInFlight();
        }
        try {
          if (pendingPrefetch && url === initialUrl) {
            await pendingPrefetch;
            if (signal.aborted) {
              throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
            }
          }
          if (pendingForegroundPrefetch && pendingForegroundPrefetch.url === url) {
            await pendingForegroundPrefetch.promise;
            if (signal.aborted) {
              throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
            }
          }
          let result: Awaited<ReturnType<typeof fetchSnapshotRequest>>;
          try {
            result = await fetchSnapshotRequest(url, window, signal);
          } catch (failure) {
            const transient = isTransientTransportError(failure, signal) || isTransientGatewayError(failure);
            if (!signal.aborted && transient && realtimeStatusRef.current === "open") {
              if (resumeRetries === 1) {
                await waitForRetry(300, signal);
              }
              if (!signal.aborted && realtimeStatusRef.current === "open") {
                resumeRetries++;
                throw new RealtimeResyncRequiredError("Transient snapshot refresh failed");
              }
            }
            throw failure;
          }
          resumeRetries = 0;
          if (result.status === 404) return { epoch: `deleted:${resourceId}`, revision: 0, data: null };
          pendingResyncCommit = isResyncLoad;
          return {
            ...result.snapshot.transcript.position,
            data: result.snapshot,
          };
        } finally {
          if (isResyncLoad) {
            ownerResyncActive = false;
            syncResyncInFlight();
          }
        }
      },
      version: (event) => event.streamPosition!,
      reduce: reduceContent,
      onChange: (state) => {
        if (state.status === "idle") {
          resumeRetries = 0;
          pendingResyncCommit = false;
          return;
        }
        if (state.status === "loading") {
          if (expectResyncLoadRef.current) {
            ownerResyncActive = true;
            syncResyncInFlight();
          }
          return;
        }
        if (state.error) {
          pendingResyncCommit = false;
          ownerResyncActive = false;
          syncResyncInFlight();
          if (!committedTranscript && settings.current.performanceDiagnostics) {
            notePerformanceChatOpenFailure(resourceId, performanceFailure(state.error));
          }
          const transient = isTransientTransportError(state.error) || isTransientGatewayError(state.error);
          if (!transient || realtimeStatusRef.current === "open") {
            setError(String(state.error));
          }
          setLoading(false);
          return;
        }
        if (state.status !== "live") return;
        const fromResync = pendingResyncCommit;
        pendingResyncCommit = false;
        ownerResyncActive = false;
        if (!foregroundPrefetchActive) {
          expectResyncLoadRef.current = false;
        }
        syncResyncInFlight();
        setError(null);
        if (state.data === undefined) return;
        if (state.data === null) {
          if (settings.current.performanceDiagnostics) notePerformanceChatOpenFailure(resourceId, "error");
          clearResource(`${resourceLabel} not found`);
          return;
        }
        const snapshot = state.data;
        const prevPos = committedTranscript?.position;
        const nextPos = snapshot.transcript.position;
        // Never regress a newer baseline (e.g. from an earlier foreground prefetch)
        // when an older same-epoch delta arrives before owner.refresh() catches up.
        if (prevPos && prevPos.epoch === nextPos.epoch && nextPos.revision < prevPos.revision) {
          return;
        }
        hasBaselineRef.current = true;
        setHasBaseline(true);
        setLoading(false);
        if (committedResource !== snapshot.resource) {
          committedResource = snapshot.resource;
          if (snapshot.requestStarted !== undefined && committedTranscript) {
            const previous = committedTranscript.position;
            const next = snapshot.transcript.position;
            notePerformanceChatSnapshot(previous.epoch !== next.epoch || previous.revision !== next.revision, snapshot.requestStarted);
          }
          setDismissedMetadataError(metadataErrorRef.current);
          setResource((current) => settings.current.mergeResource?.(current, snapshot.resource) ?? snapshot.resource);
        }
        if (committedTranscript !== snapshot.transcript) {
          if (!recordedOpenSnapshot && snapshot.requestStarted !== undefined && snapshot.requestFinished !== undefined) {
            recordedOpenSnapshot = true;
            notePerformanceChatOpenSnapshot(resourceId, snapshot.requestStarted, snapshot.requestFinished);
          }
          const previousTranscript = committedTranscript;
          committedTranscript = snapshot.transcript;
          const latest = snapshot.transcript;
          if (snapshot.replacesHistory) historyRef.current = latest;
          const nextTranscript = withToolDetails(historyRef.current && !snapshot.replacesHistory
            ? mergeTranscriptSnapshot(latest, historyRef.current)
            : latest);
          setTranscript(nextTranscript);
          if (
            fromResync
            && previousTranscript
            && (
              previousTranscript.position.epoch !== latest.position.epoch
              || previousTranscript.position.revision !== latest.position.revision
            )
          ) {
            setResyncVersion((current) => current + 1);
          }
          if (!historyRef.current && !snapshot.expandedWindow) {
            const cached = readTranscriptCache<TResource>(initialUrl, effectScope);
            if (!cached || cached.transcript !== latest) {
              writeTranscriptCache(initialUrl, {
                etag: null,
                resource: snapshot.resource,
                transcript: latest,
                replacesHistory: false,
                expandedWindow: false,
              }, effectScope);
            }
          }
        }
      },
    });
    const triggerForegroundResync = () => {
      if (disposed || !hasBaselineRef.current || syncTranscriptCacheScope() !== effectScope) return;
      expectResyncLoadRef.current = true;
      foregroundPrefetchController?.abort();
      const window = resolveCurrentWindow();
      const url = buildSnapshotUrl(baseUrl, window);
      const controller = new AbortController();
      foregroundPrefetchController = controller;
      foregroundPrefetchActive = true;
      syncResyncInFlight();
      let refreshTriggered = false;
      const promise = fetchSnapshotRequest(url, window, controller.signal)
        .then((result) => {
          if (disposed || controller.signal.aborted || syncTranscriptCacheScope() !== effectScope) return;
          if (result.status !== 200) return;
          const prefetched = result.snapshot;
          const prevPos = committedTranscript?.position;
          const nextPos = prefetched.transcript.position;
          if (prevPos && prevPos.epoch === nextPos.epoch && nextPos.revision <= prevPos.revision) {
            return;
          }
          const positionChanged = Boolean(
            prevPos && (prevPos.epoch !== nextPos.epoch || prevPos.revision !== nextPos.revision),
          );
          hasBaselineRef.current = true;
          setHasBaseline(true);
          committedResource = prefetched.resource;
          committedTranscript = prefetched.transcript;
          setLoading(false);
          setError(null);
          setDismissedMetadataError(metadataErrorRef.current);
          setResource((current) => settings.current.mergeResource?.(current, prefetched.resource) ?? prefetched.resource);
          const latest = prefetched.transcript;
          if (prefetched.replacesHistory) historyRef.current = latest;
          const nextTranscript = withToolDetails(historyRef.current && !prefetched.replacesHistory
            ? mergeTranscriptSnapshot(latest, historyRef.current)
            : latest);
          setTranscript(nextTranscript);
          if (positionChanged) {
            setResyncVersion((current) => current + 1);
          }
          // Advance the live sync controller baseline in lockstep (hits 304 via cached ETag)
          // so subsequent realtime deltas extend the newly displayed revision instead of lagging.
          const ownerState = owner.getState();
          if (
            ownerState.status === "live"
            && (ownerState.epoch !== nextPos.epoch || (ownerState.revision ?? -1) < nextPos.revision)
          ) {
            refreshTriggered = true;
            void owner.refresh();
          }
        })
        .catch(() => {
          // Authoritative versioned sync load handles errors and retries after subscribe.
        })
        .finally(() => {
          if (foregroundPrefetchController === controller) {
            foregroundPrefetchController = null;
            foregroundPrefetchActive = false;
            if (!refreshTriggered && !ownerResyncActive && realtimeStatusRef.current === "open" && owner.getState().status === "live") {
              expectResyncLoadRef.current = false;
            }
            syncResyncInFlight();
          }
          if (pendingForegroundPrefetch?.promise === promise) {
            pendingForegroundPrefetch = null;
          }
        });
      pendingForegroundPrefetch = { url, promise };
    };
    triggerForegroundResyncRef.current = triggerForegroundResync;
    sync.current = owner;
    return () => {
      disposed = true;
      if (triggerForegroundResyncRef.current === triggerForegroundResync) {
        triggerForegroundResyncRef.current = null;
      }
      prefetchController?.abort();
      foregroundPrefetchController?.abort();
      metadataControllerRef.current?.abort();
      metadataControllerRef.current = null;
      owner.dispose();
      if (sync.current === owner) sync.current = null;
      historyController.current?.abort();
      historyController.current = null;
    };
  }, [baseUrl, clearResource, getResource, resourceId, resourceLabel, setResource, setTranscript, withToolDetails]);

  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      return;
    }
    if (wasVisibleRef.current) return;
    wasVisibleRef.current = true;
    triggerForegroundResyncRef.current?.();
  }, [visible]);

  const { status: realtimeStatus } = useRealtime<ContentEvent>({
    targets: { [STREAMS[stream].target]: resourceId },
    types: stream === "subagent" ? ["subagent.transcript"] : CONTENT_SUFFIXES.map((suffix) => `${stream}.${suffix}`),
    trackLastEvent: false,
    onSubscribed: (activation) => {
      realtimeStatusRef.current = "open";
      sync.current?.activate(activation);
    },
    onStatus: (status) => {
      realtimeStatusRef.current = status;
      if (status !== "open") {
        if (hasBaselineRef.current) {
          expectResyncLoadRef.current = true;
        }
        sync.current?.deactivate();
        setError(null);
      }
    },
    onEvent: (event) => {
      if (event.streamPosition) sync.current?.receive(event);
      else void sync.current?.refresh();
    },
    onError: (failure) => {
      if (settings.current.performanceDiagnostics && !getTranscript().revision) {
        notePerformanceChatOpenFailure(resourceId, performanceFailure(failure));
      }
      setLoading(false);
      if (!isTransientTransportError(failure) || (!hasBaselineRef.current && realtimeStatusRef.current === "open")) {
        setError(String(failure));
      }
    },
  });
  realtimeStatusRef.current = realtimeStatus;
  useRealtime<ResourceRealtimeEvent<TranscriptResourceChange>>({
    resources: [STREAMS[stream].resource],
    ids: [resourceId],
    trackLastEvent: false,
    predicate: (event) => !isMetadataOnly(event),
    onEvent: () => { void sync.current?.refresh(); },
  });

  const refresh = useCallback(async () => {
    await sync.current?.refresh();
  }, []);
  const loadFullTranscript = useCallback(async () => {
    const owner = sync.current;
    windowRef.current = { full: true };
    setLoadingTranscript(true);
    try { await owner?.refresh(); }
    finally {
      if (sync.current === owner) {
        windowRef.current = {};
        setLoadingTranscript(false);
      }
    }
  }, []);
  const loadMoreTranscript = useCallback(async () => {
    const cursor = transcriptRef.current.nextCursor;
    if (!cursor || historyController.current) return;
    const controller = new AbortController();
    historyController.current = controller;
    historyRef.current = transcriptRef.current;
    setLoadingTranscript(true);
    try {
      const response = await requestApiResponse(buildSnapshotUrl(baseUrl, { before: cursor }), {
        signal: controller.signal,
        action: `Load older ${resourceLabel} transcript`,
        fallbackMessage: `Failed to load older ${resourceLabel} transcript`,
      });
      const decoded = settings.current.decodeSnapshot(await readApiResponse<TSnapshot>(response));
      if (controller.signal.aborted) return;
      historyRef.current = mergeTranscriptSnapshot(historyRef.current, decoded.transcript);
      setTranscript((current) => withToolDetails(mergeTranscriptSnapshot(current, decoded.transcript)));
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) setError(String(failure));
    } finally {
      if (historyController.current === controller) {
        historyController.current = null;
        setLoadingTranscript(false);
      }
    }
  }, [baseUrl, resourceLabel, setTranscript, withToolDetails]);

  const rawMetadataError = metadataUrl && metadataError && metadataError !== dismissedMetadataError
    ? metadataError
    : null;
  const visibleMetadataError = rawMetadataError
    && metadataRealtimeStatus === "open"
    && realtimeStatus === "open"
    && !isTransientTransportError(rawMetadataError)
    && !isTransientGatewayError(rawMetadataError)
    ? rawMetadataError.message
    : null;

  const isResyncing = !loading && hasBaseline && (realtimeStatus === "connecting" || resyncInFlight);

  return {
    resource: resourceState ? resourceState.resource : localResource,
    setResource, transcript, loading, loadingTranscript,
    error: error ?? visibleMetadataError, notFound,
    refresh, loadMoreTranscript, loadFullTranscript, loadToolDetails, realtimeStatus,
    isResyncing, resyncVersion,
  };
}
