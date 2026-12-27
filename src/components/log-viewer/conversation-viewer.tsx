import { useCallback, useContext, useEffect, useMemo, useRef, useState, memo } from "react";
import { Button, useToast } from "@pablozaiden/webapp/web";
import type { VoiceTranslationResponse } from "@/contracts/schemas";
import type { TranscriptMessage } from "@/shared";
import { VOICE_TRANSLATION_LANGUAGE_NAMES, type VoiceTranslationLanguage } from "@/shared";
import { ChatReadingPositions } from "../../hooks/chat-state-context";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { apiRequest } from "../../lib/api-client";
import { isAbortError } from "../../lib/request-lifecycle";
import {
  isCountedAssistantResponse,
  shouldIncludeConversationTranscriptLog,
} from "@/shared";
import { ImageViewerModal } from "../ImageViewerModal";
import type { ConversationViewerProps, EntryBase } from "./types";
import {
  annotateReasoningBoundaries,
  annotateDisplayEntries,
  getEntrySpacingClass,
  groupConsecutiveEntries,
  hasActiveWorkEntry,
  isReasoningLogEntry,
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
const RENDER_ANCHOR_CONTEXT_ENTRIES = 6;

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

  const groupedEntries = useMemo(() => {
    // Preserve all source events for reasoning boundaries; empty response
    // placeholders are filtered from the visible grouping below.
    const sourceEntries: EntryBase[] = [];
    messages.forEach((msg) => {
      sourceEntries.push({ type: "message", data: msg, timestamp: msg.timestamp });
    });

    toolCalls.forEach((tool) => {
      sourceEntries.push({
        type: "tool",
        data: tool,
        timestamp: tool.timestamp,
      });
    });
    logs.filter(shouldIncludeConversationTranscriptLog).forEach((logEntry) => {
      sourceEntries.push({ type: "log", data: logEntry, timestamp: logEntry.timestamp });
    });
    sourceEntries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const result = annotateReasoningBoundaries(sourceEntries).filter((entry) => {
      if (entry.type === "message" && entry.data.role === "assistant") {
        return isCountedAssistantResponse(entry.data);
      }
      if (entry.type === "log" && isReasoningLogEntry(entry.data)) {
        const content = entry.data.details?.["responseContent"];
        return typeof content === "string" && content.length > 0;
      }
      return true;
    });
    return groupConsecutiveEntries(result, hasActiveWork);
  }, [hasActiveWork, logs, messages, toolCalls]);

  const visibleEntries = useMemo(
    () => annotateDisplayEntries(groupedEntries, localDayKey),
    [groupedEntries, localDayKey],
  );
  const readingPositions = useContext(ChatReadingPositions);
  const scrollKey = readingWindow?.chatId ?? id ?? "";
  const [renderedTailCount, setRenderedTailCount] = useState(INITIAL_RENDERED_ENTRIES);
  const previousEntriesStateRef = useRef<{ scrollKey: string; length: number }>({
    scrollKey,
    length: visibleEntries.length,
  });

  useEffect(() => {
    const previous = previousEntriesStateRef.current;
    if (previous.scrollKey !== scrollKey) {
      previousEntriesStateRef.current = { scrollKey, length: visibleEntries.length };
      setRenderedTailCount(INITIAL_RENDERED_ENTRIES);
      return;
    }
    const delta = visibleEntries.length - previous.length;
    previousEntriesStateRef.current = { scrollKey, length: visibleEntries.length };
    if (delta > 0 && previous.length > 0) {
      setRenderedTailCount((count) => count + delta);
    }
  }, [scrollKey, visibleEntries.length]);

  const savedAnchorTailCount = useMemo(() => {
    const chatId = readingWindow?.chatId;
    if (!chatId || !readingPositions) {
      return 0;
    }
    const saved = readingPositions.get(chatId);
    if (!saved?.message) {
      return 0;
    }
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === saved.message,
    );
    if (index < 0) {
      return 0;
    }
    return visibleEntries.length - Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES);
  }, [readingPositions, readingWindow?.chatId, visibleEntries]);

  const effectiveTailCount = Math.max(renderedTailCount, savedAnchorTailCount);
  const renderStartIndex = Math.max(0, visibleEntries.length - effectiveTailCount);
  const renderedEntries = useMemo(
    () => (renderStartIndex > 0 ? visibleEntries.slice(renderStartIndex) : visibleEntries),
    [renderStartIndex, visibleEntries],
  );
  const hasUnrenderedOlderEntries = renderStartIndex > 0;
  const topSentinelRef = useRef<HTMLDivElement>(null);

  const isEmpty = groupedEntries.length === 0;
  const hasActiveWorkRow = hasActiveWorkEntry(visibleEntries);
  const shouldShowWorkingIndicator = hasActiveWork && !isEmpty && !hasActiveWorkRow;
  const {
    containerRef,
    contentRef,
    preserveScrollPosition,
    cancelPreservedScrollPosition,
    releaseBottomPin,
  } = useStickyBottomScroll([
    renderedEntries,
    isActive,
    hasActiveWork,
    isEmpty,
    shouldShowWorkingIndicator,
    markdownEnabled,
  ], readingWindow);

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
        preserveScrollPosition();
        setRenderedTailCount((count) => Math.min(
          visibleEntries.length,
          Math.max(count, effectiveTailCount) + EXPAND_RENDERED_ENTRIES_STEP,
        ));
      },
      { root, rootMargin: "800px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [containerRef, effectiveTailCount, hasUnrenderedOlderEntries, preserveScrollPosition, visibleEntries.length]);

  const ensureMessageVisible = useCallback((messageId: string): boolean => {
    const index = visibleEntries.findIndex(
      (entry) => entry.type === "message" && entry.data.id === messageId,
    );
    if (index < 0 || index >= renderStartIndex) {
      return false;
    }
    const neededTailCount = visibleEntries.length - Math.max(0, index - RENDER_ANCHOR_CONTEXT_ENTRIES);
    releaseBottomPin();
    setRenderedTailCount((count) => Math.max(count, neededTailCount));
    return true;
  }, [releaseBottomPin, renderStartIndex, visibleEntries]);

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
          {shouldShowWorkingIndicator && (
            <ActivityIndicator className="mt-4 rounded-md py-0.5 text-left text-base text-gray-400 dark:text-white/28" data-testid="working-indicator">
              <span>Thinking…</span>
            </ActivityIndicator>
          )}
          {scrollContentFooter?.(renderMessage)}
        </div>
        </div>
        <ConversationMinimap
          messages={messages}
          localDayKey={localDayKey}
          containerRef={containerRef}
          contentRef={contentRef}
          onBeforeJump={releaseBottomPin}
          onEnsureMessageVisible={ensureMessageVisible}
          renderedCount={renderedEntries.length}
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
