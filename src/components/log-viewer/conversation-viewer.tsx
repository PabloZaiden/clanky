import { useCallback, useContext, useEffect, useMemo, useRef, useState, memo, type RefObject } from "react";
import { Button, useToast } from "@pablozaiden/webapp/web";
import type { VoiceTranslationResponse } from "@/contracts/schemas";
import type { TranscriptMessage } from "@/shared";
import { VOICE_TRANSLATION_LANGUAGE_NAMES, type VoiceTranslationLanguage } from "@/shared";
import { ChatReadingPositions } from "../../hooks/chat-state-context";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { apiRequest } from "../../lib/api-client";
import { isAbortError } from "../../lib/request-lifecycle";
import { ImageViewerModal } from "../ImageViewerModal";
import type { ConversationViewerProps, DisplayEntry } from "./types";
import {
  buildIncrementalDisplayEntries,
  getEntrySpacingClass,
  hasActiveWorkEntry,
  type ConversationDisplayCache,
} from "./utils";
import { MessageEntry } from "./message-entry";
import { ToolGroupEntry } from "./tool-group-entry";
import { ReasoningGroupEntry } from "./reasoning-group-entry";
import { WorkingGroupEntry } from "./working-group-entry";
import { LogEntryItem } from "./log-entry-item";
import { useStickyBottomScroll } from "./use-sticky-bottom-scroll";
import { useTranscriptImagePreview } from "./use-transcript-image-preview";
import { useLocalDayKey } from "./use-local-day-key";
import { useTranslationSettings } from "../../hooks/useTranslationSettings";
import { ActivityIndicator } from "./activity-indicator";
import { ConversationMinimap } from "./conversation-minimap";
import { GitHubReferenceProvider } from "./github-reference-links";
import "./conversation.css";

const EMPTY_TRANSLATION_LANGUAGES: VoiceTranslationLanguage[] = [];
const INITIAL_RENDERED_ENTRIES = 24;
const EXPAND_RENDERED_ENTRIES_STEP = 28;
const MAX_RENDERED_ENTRIES = 120;
const RENDER_ANCHOR_CONTEXT_ENTRIES = 6;
const JUMP_RENDERED_AFTER_ANCHOR = 30;

type RenderWindow =
  | { mode: "tail"; count: number }
  | { mode: "slice"; start: number; end: number; anchorKey?: string };

function getDisplayEntryKey(entry: DisplayEntry): string {
  if (entry.type === "message") return `msg-${entry.data.id}`;
  if (entry.type === "log") return `log-${entry.data.id}`;
  return `${entry.type}-${entry.id}`;
}

function findDisplayEntryIndex(
  entries: readonly DisplayEntry[],
  key: string | undefined,
  expectedIndex: number,
): number {
  if (!key) return -1;
  const candidate = entries[expectedIndex];
  if (candidate && getDisplayEntryKey(candidate) === key) {
    return expectedIndex;
  }
  for (let index = 0; index < entries.length; index += 1) {
    if (getDisplayEntryKey(entries[index]!) === key) {
      return index;
    }
  }
  return -1;
}

export const ConversationViewer = memo(function ConversationViewer(props: ConversationViewerProps) {
  const presentation = useForegroundPresentation(props);
  return <ConversationPresentation {...presentation} />;
});

const ConversationPresentation = memo(function ConversationPresentation({
  messages,
  toolCalls,
  logs = [],
  maxHeight,
  markdownEnabled = false,
  isActive = false,
  isWorking,
  scrollContentFooter,
  id,
  readingWindow,
  onReadAloud,
  playingReadAloudKey = null,
  readAloudStatus = null,
  toolPathDisplayRoot,
  fileLinkContext,
  githubReferenceScope,
  onLoadToolDetails,
  hasOlderTranscript = false,
  onLoadMoreTranscript,
  onLoadFullTranscript,
  loadingTranscript = false,
}: ConversationViewerProps) {
  const localDayKey = useLocalDayKey();
  const translationSettings = useTranslationSettings();
  const { error: notifyError } = useToast();
  const translateMessage = useCallback(async (
    text: string,
    targetLanguage: VoiceTranslationLanguage,
    signal: AbortSignal,
  ): Promise<string> => {
    const language = VOICE_TRANSLATION_LANGUAGE_NAMES[targetLanguage];
    const response = await apiRequest<VoiceTranslationResponse>("/api/voice/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, targetLanguage }),
      signal,
      action: `Translate transcript to ${language}`,
      fallbackMessage: `Failed to translate transcript to ${language}`,
    });
    const translatedText = response.translatedText.trim();
    if (!translatedText) {
      throw new Error("The text provider returned an empty translation.");
    }
    return translatedText;
  }, []);
  const handleTranslationError = useCallback((error: unknown): void => {
    if (!isAbortError(error)) {
      notifyError(String(error));
    }
  }, [notifyError]);

  const imagePreview = useTranscriptImagePreview(fileLinkContext);
  const resolvedFileLinkContext = useMemo(() => {
    if (!fileLinkContext) {
      return undefined;
    }
    return {
      ...fileLinkContext,
      openImagePreview: imagePreview.openImagePreview,
    };
  }, [fileLinkContext, imagePreview.openImagePreview]);

  const hasActiveWork = isWorking ?? isActive;
  const displayCacheRef = useRef<ConversationDisplayCache | null>(null);

  const visibleEntries = useMemo(() => {
    const nextCache = buildIncrementalDisplayEntries(displayCacheRef.current, {
      messages,
      toolCalls,
      logs,
      hasActiveWork,
      localDayKey,
    });
    displayCacheRef.current = nextCache;
    return nextCache.displayEntries;
  }, [hasActiveWork, localDayKey, logs, messages, toolCalls]);

  const readingPositions = useContext(ChatReadingPositions);
  const scrollKey = readingWindow?.chatId ?? id ?? "";
  const [renderWindow, setRenderWindow] = useState<RenderWindow>({
    mode: "tail",
    count: INITIAL_RENDERED_ENTRIES,
  });
  const stickyPinnedRefHolder = useRef<RefObject<boolean> | null>(null);
  const previousEntriesStateRef = useRef<{
    scrollKey: string;
    length: number;
    start: number;
    end: number;
    anchorKey: string | undefined;
    appliedSavedAnchor: boolean;
  }>({
    scrollKey,
    length: visibleEntries.length,
    start: Math.max(0, visibleEntries.length - INITIAL_RENDERED_ENTRIES),
    end: visibleEntries.length,
    anchorKey: undefined,
    appliedSavedAnchor: false,
  });

  const savedAnchorLookup = useMemo<
    | { status: "none" }
    | { status: "in-tail" }
    | { status: "slice"; start: number; end: number; anchorKey: string | undefined }
  >(() => {
    const chatId = readingWindow?.chatId;
    if (!chatId || !readingPositions) {
      return { status: "none" };
    }
    const saved = readingPositions.get(chatId);
    if (!saved?.message) {
      return { status: "none" };
    }
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === saved.message,
    );
    if (index < 0) {
      return { status: "none" };
    }
    if (index >= visibleEntries.length - INITIAL_RENDERED_ENTRIES) {
      return { status: "in-tail" };
    }
    const start = Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES);
    const end = Math.min(visibleEntries.length, index + JUMP_RENDERED_AFTER_ANCHOR);
    const anchorEntry = visibleEntries[start];
    return {
      status: "slice",
      start,
      end,
      anchorKey: anchorEntry ? getDisplayEntryKey(anchorEntry) : undefined,
    };
  }, [readingPositions, readingWindow?.chatId, visibleEntries]);

  const previousState = previousEntriesStateRef.current;
  const scrollKeyChanged = previousState.scrollKey !== scrollKey;
  const effectiveAppliedSavedAnchor = scrollKeyChanged ? false : previousState.appliedSavedAnchor;
  const effectiveWindow: RenderWindow = scrollKeyChanged
    ? { mode: "tail", count: INITIAL_RENDERED_ENTRIES }
    : renderWindow;
  const totalVisible = visibleEntries.length;

  let renderStartIndex: number;
  let renderEndIndex: number;
  let resolvedAsSlice = false;
  if (effectiveWindow.mode === "slice") {
    resolvedAsSlice = true;
    const rebased = findDisplayEntryIndex(visibleEntries, effectiveWindow.anchorKey, effectiveWindow.start);
    if (rebased >= 0) {
      const span = Math.min(MAX_RENDERED_ENTRIES, Math.max(1, effectiveWindow.end - effectiveWindow.start));
      renderStartIndex = rebased;
      renderEndIndex = Math.min(totalVisible, rebased + span);
    } else {
      renderStartIndex = Math.max(0, Math.min(effectiveWindow.start, totalVisible));
      renderEndIndex = Math.max(renderStartIndex, Math.min(effectiveWindow.end, totalVisible));
    }
  } else if (
    savedAnchorLookup.status === "slice"
    && !effectiveAppliedSavedAnchor
    && effectiveWindow.count === INITIAL_RENDERED_ENTRIES
  ) {
    resolvedAsSlice = true;
    renderStartIndex = savedAnchorLookup.start;
    renderEndIndex = savedAnchorLookup.end;
  } else {
    const delta = scrollKeyChanged ? 0 : totalVisible - previousState.length;
    const isBottomPinned = stickyPinnedRefHolder.current?.current ?? true;
    if (delta > 0 && previousState.length > 0 && !isBottomPinned) {
      const rebased = findDisplayEntryIndex(visibleEntries, previousState.anchorKey, previousState.start);
      const keptStart = rebased >= 0 ? rebased : Math.min(previousState.start, totalVisible);
      if (totalVisible - keptStart > MAX_RENDERED_ENTRIES) {
        resolvedAsSlice = true;
        renderStartIndex = keptStart;
        renderEndIndex = Math.min(totalVisible, keptStart + MAX_RENDERED_ENTRIES);
      } else {
        renderEndIndex = totalVisible;
        renderStartIndex = Math.max(0, totalVisible - Math.min(MAX_RENDERED_ENTRIES, effectiveWindow.count + delta));
      }
    } else {
      const nextCount = delta > 0 && previousState.length > 0
        ? Math.min(MAX_RENDERED_ENTRIES, effectiveWindow.count + delta)
        : effectiveWindow.count;
      renderEndIndex = totalVisible;
      renderStartIndex = Math.max(0, totalVisible - nextCount);
    }
  }

  const currentAnchorEntry = visibleEntries[renderStartIndex];
  const currentAnchorKey = currentAnchorEntry ? getDisplayEntryKey(currentAnchorEntry) : undefined;

  useEffect(() => {
    const appliedSavedAnchor = effectiveAppliedSavedAnchor || savedAnchorLookup.status !== "none";
    previousEntriesStateRef.current = {
      scrollKey,
      length: totalVisible,
      start: renderStartIndex,
      end: renderEndIndex,
      anchorKey: currentAnchorKey,
      appliedSavedAnchor,
    };

    if (scrollKeyChanged) {
      if (savedAnchorLookup.status === "slice") {
        setRenderWindow({
          mode: "slice",
          start: savedAnchorLookup.start,
          end: savedAnchorLookup.end,
          anchorKey: savedAnchorLookup.anchorKey,
        });
      } else {
        setRenderWindow({ mode: "tail", count: INITIAL_RENDERED_ENTRIES });
      }
      return;
    }

    if (resolvedAsSlice && renderEndIndex < totalVisible) {
      setRenderWindow((current) => (
        current.mode === "slice"
        && current.start === renderStartIndex
        && current.end === renderEndIndex
        && current.anchorKey === currentAnchorKey
          ? current
          : { mode: "slice", start: renderStartIndex, end: renderEndIndex, anchorKey: currentAnchorKey }
      ));
      return;
    }

    const desiredCount = Math.min(
      MAX_RENDERED_ENTRIES,
      Math.max(INITIAL_RENDERED_ENTRIES, totalVisible - renderStartIndex),
    );
    setRenderWindow((current) => (
      current.mode === "tail" && current.count === desiredCount
        ? current
        : { mode: "tail", count: desiredCount }
    ));
  }, [
    currentAnchorKey,
    effectiveAppliedSavedAnchor,
    renderEndIndex,
    renderStartIndex,
    resolvedAsSlice,
    savedAnchorLookup,
    scrollKey,
    scrollKeyChanged,
    totalVisible,
  ]);

  const renderedEntries = useMemo(
    () => (
      renderStartIndex > 0 || renderEndIndex < visibleEntries.length
        ? visibleEntries.slice(renderStartIndex, renderEndIndex)
        : visibleEntries
    ),
    [renderEndIndex, renderStartIndex, visibleEntries],
  );
  const windowLeadingTurnId = useMemo<string | null>(() => {
    for (let index = Math.min(renderStartIndex, visibleEntries.length - 1); index >= 0; index -= 1) {
      const entry = visibleEntries[index]!;
      if (entry.type === "message" && entry.data.role === "user") {
        return entry.data.id;
      }
    }
    return null;
  }, [renderStartIndex, visibleEntries]);
  const hasUnrenderedOlderEntries = renderStartIndex > 0;
  const hasUnrenderedNewerEntries = renderEndIndex < visibleEntries.length;
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const visibleEntriesRef = useRef(visibleEntries);
  visibleEntriesRef.current = visibleEntries;

  const isEmpty = visibleEntries.length === 0;
  const hasActiveWorkRow = hasActiveWork && hasActiveWorkEntry(visibleEntries);
  const shouldShowWorkingIndicator = hasActiveWork && !isEmpty && !hasActiveWorkRow && !hasUnrenderedNewerEntries;
  const {
    containerRef,
    contentRef,
    isPinnedToBottomRef,
    preserveScrollPosition,
    preserveAnchorScrollPosition,
    cancelPreservedScrollPosition,
    releaseBottomPin,
  } = useStickyBottomScroll([
    renderedEntries,
    isActive,
    hasActiveWork,
    isEmpty,
    shouldShowWorkingIndicator,
    markdownEnabled,
  ], readingWindow, !hasUnrenderedNewerEntries);
  stickyPinnedRefHolder.current = isPinnedToBottomRef;

  useEffect(() => {
    if (!hasUnrenderedOlderEntries || typeof IntersectionObserver === "undefined") {
      return;
    }
    const root = containerRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) {
          return;
        }
        preserveAnchorScrollPosition();
        setRenderWindow((current) => {
          const allEntries = visibleEntriesRef.current;
          const total = allEntries.length;
          const curStart = current.mode === "slice"
            ? Math.max(0, Math.min(current.start, total))
            : Math.max(0, total - current.count);
          const curEnd = current.mode === "slice"
            ? Math.max(curStart, Math.min(current.end, total))
            : total;
          const nextStart = Math.max(0, curStart - EXPAND_RENDERED_ENTRIES_STEP);
          const nextEnd = Math.min(curEnd, nextStart + MAX_RENDERED_ENTRIES);
          if (nextEnd >= total) {
            return { mode: "tail", count: total - nextStart };
          }
          const nextAnchor = allEntries[nextStart];
          return {
            mode: "slice",
            start: nextStart,
            end: nextEnd,
            anchorKey: nextAnchor ? getDisplayEntryKey(nextAnchor) : undefined,
          };
        });
      },
      { root, rootMargin: "800px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [containerRef, hasUnrenderedOlderEntries, preserveAnchorScrollPosition, renderStartIndex, totalVisible]);

  useEffect(() => {
    if (!hasUnrenderedNewerEntries || typeof IntersectionObserver === "undefined") {
      return;
    }
    const root = containerRef.current;
    const sentinel = bottomSentinelRef.current;
    if (!root || !sentinel) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) {
          return;
        }
        preserveAnchorScrollPosition();
        setRenderWindow((current) => {
          const allEntries = visibleEntriesRef.current;
          const total = allEntries.length;
          const curStart = current.mode === "slice"
            ? Math.max(0, Math.min(current.start, total))
            : Math.max(0, total - current.count);
          const curEnd = current.mode === "slice"
            ? Math.max(curStart, Math.min(current.end, total))
            : total;
          const nextEnd = Math.min(total, curEnd + EXPAND_RENDERED_ENTRIES_STEP);
          const nextStart = Math.max(curStart, nextEnd - MAX_RENDERED_ENTRIES);
          if (nextEnd >= total) {
            return { mode: "tail", count: total - nextStart };
          }
          const nextAnchor = allEntries[nextStart];
          return {
            mode: "slice",
            start: nextStart,
            end: nextEnd,
            anchorKey: nextAnchor ? getDisplayEntryKey(nextAnchor) : undefined,
          };
        });
      },
      { root, rootMargin: "0px 0px 800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [containerRef, hasUnrenderedNewerEntries, preserveAnchorScrollPosition, renderEndIndex, totalVisible]);

  const ensureMessageVisible = useCallback((messageId: string): boolean => {
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === messageId,
    );
    if (index < 0 || (index >= renderStartIndex && index < renderEndIndex)) {
      return false;
    }
    previousEntriesStateRef.current.appliedSavedAnchor = true;
    releaseBottomPin();
    const total = visibleEntries.length;
    if (index >= total - INITIAL_RENDERED_ENTRIES) {
      const start = Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES);
      setRenderWindow({
        mode: "tail",
        count: Math.min(MAX_RENDERED_ENTRIES, Math.max(INITIAL_RENDERED_ENTRIES, total - start)),
      });
      return true;
    }
    const start = Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES);
    const end = Math.min(total, index + JUMP_RENDERED_AFTER_ANCHOR);
    const anchorEntry = visibleEntries[start];
    setRenderWindow({
      mode: "slice",
      start,
      end,
      anchorKey: anchorEntry ? getDisplayEntryKey(anchorEntry) : undefined,
    });
    return true;
  }, [releaseBottomPin, renderEndIndex, renderStartIndex, visibleEntries]);

  const handleLoadTranscript = useCallback(
    async (load: (() => Promise<void>) | undefined): Promise<void> => {
      if (!load) {
        return;
      }
      preserveScrollPosition();
      try {
        await load();
      } finally {
        cancelPreservedScrollPosition();
      }
    },
    [cancelPreservedScrollPosition, preserveScrollPosition],
  );

  const transcriptHistoryActions = !hasUnrenderedOlderEntries && hasOlderTranscript && (
    <div
      className="mb-5 flex flex-wrap items-center justify-center gap-2 border-b border-gray-200/70 pb-4 dark:border-white/10"
      data-testid="transcript-history-actions"
    >
      <Button
        type="button"
        disabled={loadingTranscript || !onLoadMoreTranscript}
        onClick={() => void handleLoadTranscript(onLoadMoreTranscript)}
      >
        {loadingTranscript ? "Loading…" : "Load more"}
      </Button>
      <Button
        type="button"
        disabled={loadingTranscript || !onLoadFullTranscript}
        onClick={() => void handleLoadTranscript(onLoadFullTranscript)}
      >
        Load all
      </Button>
    </div>
  );

  function renderMessage(
    message: TranscriptMessage,
    showTimestamp = false,
    showDate = false,
    spacingClass = "",
    isStreamingMessage = false,
  ) {
    const isPlaying = playingReadAloudKey === message.id;
    return <MessageEntry
      key={`msg-${message.id}`}
      data={message}
      showTimestamp={showTimestamp}
      showDate={showDate}
      spacingClass={spacingClass}
      markdownEnabled={markdownEnabled}
      isStreaming={isStreamingMessage}
      fileLinkContext={resolvedFileLinkContext}
      onTranslate={translateMessage}
      translationLanguages={translationSettings.data?.enabled ? translationSettings.data.languages : EMPTY_TRANSLATION_LANGUAGES}
      onTranslationError={handleTranslationError}
      onReadAloud={onReadAloud}
      playingReadAloudKey={isPlaying ? message.id : null}
      readAloudStatus={isPlaying ? readAloudStatus : null}
      onBeforeExpand={releaseBottomPin}
    />;
  }

  return (
    <GitHubReferenceProvider
      chatId={githubReferenceScope?.chatId}
      workspaceId={githubReferenceScope?.workspaceId}
    >
      <div
        className={`clanky-thread-shell relative flex min-w-0 ${!maxHeight ? "flex-1 min-h-0" : ""}`}
        style={maxHeight ? { maxHeight } : undefined}
      >
        <div
          ref={containerRef}
          id={id}
          className="clanky-thread dark-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          <div
            ref={contentRef}
            className={`clanky-thread-history flex w-full flex-col ${isEmpty ? "min-h-full" : ""}`}
            data-testid="conversation-transcript"
          >
          {isEmpty ? (
            <div className="flex h-32 shrink-0 items-center justify-center text-gray-500 text-xs sm:text-sm">
              {hasActiveWork ? (
                <ActivityIndicator className="rounded-md py-0.5 text-left text-base text-gray-400 dark:text-white/28">
                  <span>Thinking…</span>
                </ActivityIndicator>
              ) : (
                "No messages yet"
              )}
            </div>
          ) : (
            <>
              {hasUnrenderedOlderEntries && (
                <div
                  ref={topSentinelRef}
                  aria-hidden="true"
                  className="h-px w-full shrink-0"
                  data-render-sentinel="true"
                  data-testid="transcript-render-sentinel"
                />
              )}
              {transcriptHistoryActions}
            </>
          )}
          {renderedEntries.map(
            (entry, renderedIndex) => {
              const index = renderStartIndex + renderedIndex;
              const spacingClass = getEntrySpacingClass(entry, visibleEntries[index - 1]);
              if (entry.type === "message") {
                const isStreamingMessage = hasActiveWork
                  && index === visibleEntries.length - 1
                  && entry.data.role === "assistant";
                return renderMessage(
                  entry.data,
                  entry.showTimestamp,
                  entry.showDate,
                  spacingClass,
                  isStreamingMessage,
                );
              } else if (entry.type === "tool-group") {
                return (
                  <ToolGroupEntry
                    key={`tool-group-${entry.id}`}
                    entry={entry}
                    spacingClass={spacingClass}
                    toolPathDisplayRoot={toolPathDisplayRoot}
                    onLoadToolDetails={onLoadToolDetails}
                  />
                );
              } else if (entry.type === "reasoning-group") {
                return (
                  <ReasoningGroupEntry
                    key={`reasoning-group-${entry.id}`}
                    entry={entry}
                    spacingClass={spacingClass}
                    markdownEnabled={markdownEnabled}
                    fileLinkContext={resolvedFileLinkContext}
                  />
                );
              } else if (entry.type === "working-group") {
                return (
                  <WorkingGroupEntry
                    key={`working-group-${entry.id}`}
                    entry={entry}
                    spacingClass={spacingClass}
                    markdownEnabled={markdownEnabled}
                    fileLinkContext={resolvedFileLinkContext}
                    toolPathDisplayRoot={toolPathDisplayRoot}
                    onLoadToolDetails={onLoadToolDetails}
                  />
                );
              } else {
                return (
                  <LogEntryItem
                    key={`log-${entry.data.id}`}
                    data={entry.data}
                    showTimestamp={entry.showTimestamp}
                    showDate={entry.showDate}
                    showGroupHeader={entry.showGroupHeader}
                    spacingClass={spacingClass}
                    markdownEnabled={markdownEnabled}
                    fileLinkContext={resolvedFileLinkContext}
                  />
                );
              }
            },
          )}
          {hasUnrenderedNewerEntries && (
            <div
              ref={bottomSentinelRef}
              aria-hidden="true"
              className="h-px w-full shrink-0"
              data-render-sentinel="true"
              data-testid="transcript-render-bottom-sentinel"
            />
          )}
          {shouldShowWorkingIndicator && (
            <ActivityIndicator className="mt-4 rounded-md py-0.5 text-left text-base text-gray-400 dark:text-white/28" data-testid="working-indicator">
              <span>Thinking…</span>
            </ActivityIndicator>
          )}
          {!hasUnrenderedNewerEntries && scrollContentFooter?.(renderMessage)}
        </div>
        </div>
        <ConversationMinimap
          messages={messages}
          localDayKey={localDayKey}
          containerRef={containerRef}
          contentRef={contentRef}
          onBeforeJump={releaseBottomPin}
          onEnsureMessageVisible={ensureMessageVisible}
          renderedWindowKey={`${renderStartIndex}:${renderEndIndex}`}
          isAtConversationEnd={!hasUnrenderedNewerEntries}
          windowLeadingTurnId={windowLeadingTurnId}
        />
      </div>
      {fileLinkContext && (
        <ImageViewerModal
          image={imagePreview.image}
          loading={imagePreview.loading}
          title={imagePreview.title}
          onClose={imagePreview.closeImagePreview}
        />
      )}
    </GitHubReferenceProvider>
  );
});
