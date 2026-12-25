import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  createVersionedSyncController,
  RealtimeResyncRequiredError,
  useLiveQuery,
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
  initialWindow?: Pick<TranscriptSnapshotOptions, "since" | "full">;
  performanceDiagnostics?: boolean;
  resourceState?: TranscriptResourceState<TResource>;
  decodeSnapshot: (snapshot: TSnapshot) => TranscriptResourceSnapshot<TResource>;
  mergeResource?: (current: TResource | null, incoming: TResource) => TResource;
  isResourcePresentationEqual?: (current: TResource | null, next: TResource | null) => boolean;
}

export interface UseTranscriptResourceResult<TResource> {
  resource: TResource | null;
  getResource: () => TResource | null;
  setResource: Dispatch<SetStateAction<TResource | null>>;
  transcript: ChatTranscript;
  loading: boolean;
  loadingTranscript: boolean;
  error: string | null;
  notFound: boolean;
  setError: Dispatch<SetStateAction<string | null>>;
  refresh: () => Promise<void>;
  loadMoreTranscript: () => Promise<void>;
  loadFullTranscript: () => Promise<void>;
  loadToolDetails: (toolCallId: string, signal?: AbortSignal) => Promise<ToolCallData | null>;
  clearResource: (error?: string) => void;
  realtimeStatus: "connecting" | "open" | "closed";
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
    const message = transcript.messages.find((entry) => entry.id === adapted.messageId);
    if (message) markStreamingText(
      message,
      snapshot.transcript.messages.find((entry) => entry.id === adapted.messageId),
      adapted.baseLength,
    );
  }
  if (!snapshot.expandedWindow && (transcript.messages.length > 2000 || transcript.logs.length > 5000 || transcript.toolCalls.length > 5000)) {
    throw new RealtimeResyncRequiredError("Transcript window reached its retained collection limit");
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
  const [localResource, setLocalResource] = useState<TResource | null>(initialResource);
  const [transcript, setTranscriptState] = useState(createEmptyTranscript);
  const [loading, setLoading] = useState(true);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissedMetadataError, setDismissedMetadataError] = useState<Error | undefined>(undefined);
  const [notFound, setNotFound] = useState(false);
  const resourceRef = useRef<TResource | null>(initialResource);
  const transcriptRef = useRef(transcript);
  const hasBaselineRef = useRef(false);
  const realtimeStatusRef = useRef<"connecting" | "open" | "closed">("connecting");
  const metadataErrorRef = useRef<Error | undefined>(undefined);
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
    else if (!settings.current.isResourcePresentationEqual?.(current, resolved)) setLocalResource(resolved);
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
    setResource(null);
    setTranscript(createEmptyTranscript());
    setNotFound(true);
    setLoading(false);
    setError(message ?? null);
    setDismissedMetadataError(metadataErrorRef.current);
  }, [setResource, setTranscript]);

  const isMetadataOnly = (event: ResourceRealtimeEvent<TranscriptResourceChange>) =>
    Boolean(metadataUrl) && event.action === "changed" && event.payload?.transcript === "unchanged";
  const metadata = useLiveQuery<
    { baseUrl: string; resource: TResource | null },
    ResourceRealtimeEvent<TranscriptResourceChange>
  >({
    enabled: Boolean(metadataUrl),
    deps: [baseUrl, metadataUrl],
    load: async (signal) => {
      const response = await requestApiResponse(metadataUrl!, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
        action: `Fetch ${resourceLabel} metadata`,
        fallbackMessage: `Failed to fetch ${resourceLabel}`,
        acceptedStatuses: [404],
      });
      return { baseUrl, resource: response.status === 404 ? null : await readApiResponse<TResource>(response) };
    },
    realtime: {
      resources: [STREAMS[stream].resource],
      ids: [resourceId],
      predicate: isMetadataOnly,
      trackLastEvent: false,
    },
  });
  metadataErrorRef.current = metadata.error;
  useEffect(() => {
    if (!metadataUrl || !metadata.data || metadata.data.baseUrl !== baseUrl) return;
    setDismissedMetadataError(metadataErrorRef.current);
    const incoming = metadata.data.resource;
    if (incoming === null) void sync.current?.refresh();
    else setResource((current) => settings.current.mergeResource?.(current, incoming) ?? incoming);
  }, [baseUrl, metadataUrl, metadata.data, setResource]);

  useEffect(() => {
    windowRef.current = settings.current.initialWindow ?? {};
    historyRef.current = null;
    hasBaselineRef.current = false;
    resourceRef.current = settings.current.initialResource ?? null;
    setLocalResource(resourceRef.current);
    setTranscript(createEmptyTranscript());
    setLoading(true);
    setLoadingTranscript(false);
    setNotFound(false);
    setError(null);
    setDismissedMetadataError(undefined);
    let committedResource: TResource | null | undefined;
    let committedTranscript: ChatTranscript | undefined;
    let resumeRetries = 0;
    const owner = createVersionedSyncController<TranscriptSyncSnapshot<TResource> | null, ContentEvent>({
      load: async ({ signal }) => {
        const requestStarted = settings.current.performanceDiagnostics && isPerformanceCaptureEnabled() ? performance.now() : undefined;
        const window: TranscriptSnapshotOptions = windowRef.current.full ? { full: true } : historyRef.current
          ? historyRef.current.nextCursor ? { since: historyRef.current.nextCursor } : { full: true }
          : windowRef.current;
        let response: Response;
        let body: TSnapshot;
        try {
          response = await requestApiResponse(buildSnapshotUrl(baseUrl, window), {
            signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
            action: `Fetch ${resourceLabel} snapshot`,
            fallbackMessage: `Failed to fetch ${resourceLabel}`,
            acceptedStatuses: [404],
          });
          if (response.status === 404) return { epoch: `deleted:${resourceId}`, revision: 0, data: null };
          body = await readApiResponse<TSnapshot>(response);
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
        const decoded = settings.current.decodeSnapshot(body);
        return {
          ...decoded.transcript.position,
          data: {
            ...decoded,
            replacesHistory: Boolean(window.full || window.since),
            expandedWindow: Boolean(window.full || window.since),
            requestStarted,
            requestFinished: requestStarted === undefined ? undefined : performance.now(),
          },
        };
      },
      version: (event) => event.streamPosition!,
      reduce: reduceContent,
      onChange: (state) => {
        if (state.status === "idle") {
          resumeRetries = 0;
        }
        if (state.error) {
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
        setError(null);
        if (state.data === undefined) return;
        if (state.data === null) {
          if (settings.current.performanceDiagnostics) notePerformanceChatOpenFailure(resourceId, "error");
          clearResource(`${resourceLabel} not found`);
          return;
        }
        const snapshot = state.data;
        hasBaselineRef.current = true;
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
          if (!committedTranscript && snapshot.requestStarted !== undefined && snapshot.requestFinished !== undefined) {
            notePerformanceChatOpenSnapshot(resourceId, snapshot.requestStarted, snapshot.requestFinished);
          }
          committedTranscript = snapshot.transcript;
          const latest = snapshot.transcript;
          if (snapshot.replacesHistory) historyRef.current = latest;
          setTranscript(withToolDetails(historyRef.current && !snapshot.replacesHistory
            ? mergeTranscriptSnapshot(latest, historyRef.current, { direction: "older" })
            : latest));
        }
      },
    });
    sync.current = owner;
    return () => {
      owner.dispose();
      if (sync.current === owner) sync.current = null;
      historyController.current?.abort();
      historyController.current = null;
    };
  }, [baseUrl, clearResource, resourceId, resourceLabel, setResource, setTranscript, withToolDetails]);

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
      historyRef.current = historyRef.current
        ? mergeTranscriptSnapshot(historyRef.current, decoded.transcript, { direction: "older" })
        : decoded.transcript;
      setTranscript((current) => withToolDetails(mergeTranscriptSnapshot(current, decoded.transcript, { direction: "older" })));
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) setError(String(failure));
    } finally {
      if (historyController.current === controller) {
        historyController.current = null;
        setLoadingTranscript(false);
      }
    }
  }, [baseUrl, resourceLabel, setTranscript, withToolDetails]);

  const rawMetadataError = metadataUrl && metadata.error && metadata.error !== dismissedMetadataError
    ? metadata.error
    : null;
  const visibleMetadataError = rawMetadataError
    && metadata.realtimeStatus === "open"
    && realtimeStatus === "open"
    && !isTransientTransportError(rawMetadataError)
    && !isTransientGatewayError(rawMetadataError)
    ? rawMetadataError.message
    : null;

  return {
    resource: resourceState ? resourceState.resource : localResource,
    getResource, setResource, transcript, loading, loadingTranscript,
    error: error ?? visibleMetadataError, notFound,
    setError, refresh, loadMoreTranscript, loadFullTranscript, loadToolDetails, clearResource, realtimeStatus,
  };
}
