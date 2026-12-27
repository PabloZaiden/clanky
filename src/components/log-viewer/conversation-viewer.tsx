import { useCallback, useContext, useEffect, useMemo, useRef, useState, memo } from "react";
import { Button, useToast } from "@pablozaiden/webapp/web";
import type { VoiceTranslationResponse } from "@/contracts/schemas";
import type { TranscriptMessage } from "@/shared";
import { VOICE_TRANSLATION_LANGUAGE_NAMES, type VoiceTranslationLanguage } from "@/shared";
import { ChatReadingPositions } from "../../hooks/chat-state-context";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { apiRequest } from "../../lib/api-client";
import { isAbortError } from "../../lib/request-lifecycle";
import { ImageViewerModal } from "../ImageViewerModal";
import type { ConversationViewerProps } from "./types";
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
import "./conversation.css";

const EMPTY_TRANSLATION_LANGUAGES: VoiceTranslationLanguage[] = [];
const INITIAL_RENDERED_ENTRIES = 24;
const EXPAND_RENDERED_ENTRIES_STEP = 28;
const MAX_RENDERED_ENTRIES = 120;
const RENDER_ANCHOR_CONTEXT_ENTRIES = 6;
const JUMP_RENDERED_AFTER_ANCHOR = 30;

type RenderWindow =
  | { mode: "tail"; count: number }
  | { mode: "slice"; start: number; end: number };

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
  const previousEntriesStateRef = useRef<{ scrollKey: string; length: number; appliedSavedAnchor: boolean }>({
    scrollKey,
    length: visibleEntries.length,
    appliedSavedAnchor: false,
  });

  useEffect(() => {
    const previous = previousEntriesStateRef.current;
    if (previous.scrollKey !== scrollKey) {
      previousEntriesStateRef.current = {
        scrollKey,
        length: visibleEntries.length,
        appliedSavedAnchor: false,
      };
      setRenderWindow({ mode: "tail", count: INITIAL_RENDERED_ENTRIES });
      return;
    }
    const delta = visibleEntries.length - previous.length;
    previousEntriesStateRef.current = {
      ...previous,
      length: visibleEntries.length,
    };
    if (delta > 0 && previous.length > 0) {
      setRenderWindow((current) => (
        current.mode === "tail"
          ? { mode: "tail", count: Math.min(MAX_RENDERED_ENTRIES, current.count + delta) }
          : current
      ));
    }
  }, [scrollKey, visibleEntries.length]);

  const savedAnchorWindow = useMemo<{ start: number; end: number } | null>(() => {
    const chatId = readingWindow?.chatId;
    if (!chatId || !readingPositions) {
      return null;
    }
    const saved = readingPositions.get(chatId);
    if (!saved?.message) {
      return null;
    }
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === saved.message,
    );
    if (index < 0 || index >= visibleEntries.length - INITIAL_RENDERED_ENTRIES) {
      return null;
    }
    return {
      start: Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES),
      end: Math.min(visibleEntries.length, index + JUMP_RENDERED_AFTER_ANCHOR),
    };
  }, [readingPositions, readingWindow?.chatId, visibleEntries]);

  let renderStartIndex: number;
  let renderEndIndex: number;
  if (renderWindow.mode === "slice") {
    renderStartIndex = Math.max(0, Math.min(renderWindow.start, visibleEntries.length));
    renderEndIndex = Math.max(renderStartIndex, Math.min(renderWindow.end, visibleEntries.length));
  } else if (savedAnchorWindow && !previousEntriesStateRef.current.appliedSavedAnchor && renderWindow.count === INITIAL_RENDERED_ENTRIES) {
    renderStartIndex = savedAnchorWindow.start;
    renderEndIndex = savedAnchorWindow.end;
  } else {
    renderEndIndex = visibleEntries.length;
    renderStartIndex = Math.max(0, visibleEntries.length - renderWindow.count);
  }

  useEffect(() => {
    if (savedAnchorWindow && !previousEntriesStateRef.current.appliedSavedAnchor) {
      previousEntriesStateRef.current.appliedSavedAnchor = true;
      setRenderWindow({ mode: "slice", start: savedAnchorWindow.start, end: savedAnchorWindow.end });
    }
  }, [savedAnchorWindow]);

  const renderedEntries = useMemo(
    () => (
      renderStartIndex > 0 || renderEndIndex < visibleEntries.length
        ? visibleEntries.slice(renderStartIndex, renderEndIndex)
        : visibleEntries
    ),
    [renderEndIndex, renderStartIndex, visibleEntries],
  );
  const hasUnrenderedOlderEntries = renderStartIndex > 0;
  const hasUnrenderedNewerEntries = renderEndIndex < visibleEntries.length;
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);

  const isEmpty = visibleEntries.length === 0;
  const hasActiveWorkRow = hasActiveWork && hasActiveWorkEntry(visibleEntries);
  const shouldShowWorkingIndicator = hasActiveWork && !isEmpty && !hasActiveWorkRow && !hasUnrenderedNewerEntries;
  const {
    containerRef,
    contentRef,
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
          const total = visibleEntries.length;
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
          return { mode: "slice", start: nextStart, end: nextEnd };
        });
      },
      { root, rootMargin: "800px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [containerRef, hasUnrenderedOlderEntries, preserveAnchorScrollPosition, renderStartIndex, visibleEntries.length]);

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
          const total = visibleEntries.length;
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
          return { mode: "slice", start: nextStart, end: nextEnd };
        });
      },
      { root, rootMargin: "0px 0px 800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [containerRef, hasUnrenderedNewerEntries, preserveAnchorScrollPosition, renderEndIndex, visibleEntries.length]);

  const ensureMessageVisible = useCallback((messageId: string): boolean => {
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === messageId,
    );
    if (index < 0 || (index >= renderStartIndex && index < renderEndIndex)) {
      return false;
    }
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
    setRenderWindow({ mode: "slice", start, end });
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

  function renderMessage(message: TranscriptMessage, showTimestamp = false, showDate = false, spacingClass = "") {
    const isPlaying = playingReadAloudKey === message.id;
    return <MessageEntry
      key={`msg-${message.id}`}
      data={message}
      showTimestamp={showTimestamp}
      showDate={showDate}
      spacingClass={spacingClass}
      markdownEnabled={markdownEnabled}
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
    <>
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
                return renderMessage(entry.data, entry.showTimestamp, entry.showDate, spacingClass);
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
    </>
  );
});
