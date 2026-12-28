import { useCallback, useMemo, useRef, memo } from "react";
import { Button, useToast } from "@pablozaiden/webapp/web";
import type { VoiceTranslationResponse } from "@/contracts/schemas";
import type { TranscriptMessage } from "@/shared";
import { VOICE_TRANSLATION_LANGUAGE_NAMES, type VoiceTranslationLanguage } from "@/shared";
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
import { GitHubReferenceProvider } from "./github-reference-links";
import "./conversation.css";

const EMPTY_TRANSLATION_LANGUAGES: VoiceTranslationLanguage[] = [];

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
  chatId,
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

  const isEmpty = visibleEntries.length === 0;
  const hasActiveWorkRow = hasActiveWork && hasActiveWorkEntry(visibleEntries);
  const shouldShowWorkingIndicator = hasActiveWork && !isEmpty && !hasActiveWorkRow;
  const {
    containerRef,
    contentRef,
    preserveScrollPosition,
    cancelPreservedScrollPosition,
    releaseBottomPin,
  } = useStickyBottomScroll([
    visibleEntries,
    isActive,
    hasActiveWork,
    isEmpty,
    shouldShowWorkingIndicator,
    markdownEnabled,
  ], chatId);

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

  const transcriptHistoryActions = hasOlderTranscript && (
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
          ) : transcriptHistoryActions}
          {visibleEntries.map(
            (entry, index) => {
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
