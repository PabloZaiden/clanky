import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, memo } from "react";
import { Button, useToast } from "@pablozaiden/webapp/web";
import type { VoiceTranslationResponse } from "@/contracts/schemas";
import type { TranscriptMessage } from "@/shared";
import { VOICE_TRANSLATION_LANGUAGE_NAMES, type VoiceTranslationLanguage } from "@/shared";
import { isDocumentVisible, useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { apiRequest } from "../../lib/api-client";
import { isAbortError } from "../../lib/request-lifecycle";
import { getStreamingTextStart, markStreamingText } from "../../lib/streaming-text";
import { registerNativeScrollToTopTarget } from "../../platform/web/native-scroll-to-top";
import { ArrowDownIcon } from "../common/Icons";
import { ResyncHairline } from "../common/ResyncHairline";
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
import { useStickyBottomScroll, type CatchUpScrollRequest } from "./use-sticky-bottom-scroll";
import { useTranscriptImagePreview } from "./use-transcript-image-preview";
import { useLocalDayKey } from "./use-local-day-key";
import { useTranslationLanguages } from "../../context/translation-languages-context";
import { ActivityIndicator } from "./activity-indicator";
import { ConversationMinimap } from "./conversation-minimap";
import { GitHubReferenceProvider } from "./github-reference-links";
import "./conversation.css";

const MAX_ANIMATED_CATCH_UP_ROWS = 8;
const INITIAL_RENDER_MESSAGES = 50;
const MAX_INITIAL_RENDER_ENTRIES = 120;
const BACKGROUND_HYDRATE_BATCH_SIZE = 24;
const TOP_SCROLL_BOOST_BATCH_SIZE = 32;
const INITIAL_HYDRATE_DELAY_MS = 120;
const BACKGROUND_HYDRATE_IDLE_TIMEOUT_MS = 60;
const TOP_SCROLL_BOOST_THRESHOLD_PX = 800;
const SCROLL_SETTLE_DELAY_MS = 180;
const OVERSCROLL_RECHECK_DELAY_MS = 100;

function findInitialDeferredPrefixCount(entries: readonly DisplayEntry[]): number {
  let messageCount = 0;
  let entryCount = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    entryCount += 1;
    if (entries[index]!.type === "message") {
      messageCount += 1;
    }
    if (messageCount >= INITIAL_RENDER_MESSAGES || entryCount >= MAX_INITIAL_RENDER_ENTRIES) {
      return index;
    }
  }
  return 0;
}

function getDisplayEntryId(entry: DisplayEntry): string {
  return entry.type === "message" || entry.type === "log" ? entry.data.id : entry.id;
}

function findTrailingAssistantMessage(
  messages: readonly TranscriptMessage[],
): { id: string; content: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      return { id: message.id, content: message.content };
    }
  }
  return null;
}

function findMessageFromEnd(
  messages: readonly TranscriptMessage[],
  id: string,
): TranscriptMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.id === id) return messages[index];
  }
  return undefined;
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
  chatId,
  onReadAloud,
  playingReadAloudKey = null,
  readAloudStatus = null,
  toolPathDisplayRoot,
  fileLinkContext,
  githubReferenceScope,
  htmlRenderBaseUrl,
  onLoadToolDetails,
  hasOlderTranscript = false,
  onLoadMoreTranscript,
  onLoadFullTranscript,
  loadingTranscript = false,
  isResyncing = false,
  resyncVersion = 0,
}: ConversationViewerProps) {
  const visible = useDocumentVisibility();
  const localDayKey = useLocalDayKey();
  const translationLanguages = useTranslationLanguages();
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

  const maxInitialDeferred = useMemo(
    () => findInitialDeferredPrefixCount(visibleEntries),
    [visibleEntries],
  );
  const [hydrationState, setHydrationState] = useState<{
    chatId: string | undefined;
    initialized: boolean;
    deferredPrefixCount: number;
  }>(() => ({
    chatId,
    initialized: visibleEntries.length > 0,
    deferredPrefixCount: maxInitialDeferred,
  }));
  const hasHydratedBatchForChatRef = useRef(false);
  const pendingScrollToTopRef = useRef(false);
  const hydrationChatIdRef = useRef(chatId);
  if (hydrationChatIdRef.current !== chatId) {
    hydrationChatIdRef.current = chatId;
    hasHydratedBatchForChatRef.current = false;
    pendingScrollToTopRef.current = false;
  }

  const needsHydrationReset = hydrationState.chatId !== chatId
    || (!hydrationState.initialized && visibleEntries.length > 0);
  const deferredPrefixCount = needsHydrationReset
    ? maxInitialDeferred
    : Math.min(hydrationState.deferredPrefixCount, maxInitialDeferred);

  if (
    needsHydrationReset
    || hydrationState.deferredPrefixCount !== deferredPrefixCount
  ) {
    setHydrationState({
      chatId,
      initialized: visibleEntries.length > 0,
      deferredPrefixCount,
    });
  }

  const renderedEntries = useMemo(
    () => (deferredPrefixCount > 0 ? visibleEntries.slice(deferredPrefixCount) : visibleEntries),
    [deferredPrefixCount, visibleEntries],
  );
  const showOlderTranscriptActions = hasOlderTranscript && deferredPrefixCount === 0;

  const isEmpty = visibleEntries.length === 0;
  const hasActiveWorkRow = hasActiveWork && hasActiveWorkEntry(visibleEntries);
  const shouldShowWorkingIndicator = hasActiveWork && !hasActiveWorkRow;

  const wasVisibleRef = useRef(visible);
  const pendingResumeCatchUpRef = useRef(false);
  const entryAnimationsRef = useRef<Animation[]>([]);
  const previousTranscriptRef = useRef<{
    chatId: string | undefined;
    entryIds: Set<string>;
    lastAssistantMessage: { id: string; content: string } | null;
    resyncVersion: number;
  } | null>(null);

  const justResumed = visible && !wasVisibleRef.current;
  if (justResumed) {
    pendingResumeCatchUpRef.current = true;
  }
  const previousTranscript = previousTranscriptRef.current;
  const sameChat = previousTranscript !== null && previousTranscript.chatId === chatId;
  if (!sameChat) {
    pendingResumeCatchUpRef.current = false;
  }
  const isCatchUpEligible = sameChat
    && visible
    && previousTranscript.entryIds.size > 0
    && visibleEntries.length > 0
    && (
      justResumed
      || pendingResumeCatchUpRef.current
      || resyncVersion !== previousTranscript.resyncVersion
    );

  let catchUpAnimation: { firstNewRowIndex: number; newEntryCount: number } | null = null;
  let catchUpScroll: CatchUpScrollRequest | null = null;

  if (isCatchUpEligible) {
    let lastKnownIndex = -1;
    for (let index = visibleEntries.length - 1; index >= 0; index -= 1) {
      if (previousTranscript.entryIds.has(getDisplayEntryId(visibleEntries[index]!))) {
        lastKnownIndex = index;
        break;
      }
    }
    const firstNewEntryIndex = lastKnownIndex >= 0 && lastKnownIndex + 1 < visibleEntries.length
      ? lastKnownIndex + 1
      : null;
    const newEntryCount = firstNewEntryIndex !== null
      ? visibleEntries.length - firstNewEntryIndex
      : 0;

    let hasGrownMessage = false;
    if (previousTranscript.lastAssistantMessage) {
      const updatedMessage = findMessageFromEnd(messages, previousTranscript.lastAssistantMessage.id);
      if (
        updatedMessage
        && updatedMessage.content.length > previousTranscript.lastAssistantMessage.content.length
        && updatedMessage.content.startsWith(previousTranscript.lastAssistantMessage.content)
      ) {
        hasGrownMessage = true;
        if (getStreamingTextStart(updatedMessage) === undefined) {
          markStreamingText(updatedMessage, undefined, previousTranscript.lastAssistantMessage.content.length);
        }
      }
    }

    if (newEntryCount > 0 || hasGrownMessage) {
      const firstNewRowIndex = firstNewEntryIndex !== null && firstNewEntryIndex >= deferredPrefixCount
        ? firstNewEntryIndex - deferredPrefixCount + (showOlderTranscriptActions ? 1 : 0)
        : null;
      if (firstNewRowIndex !== null && newEntryCount > 0) {
        catchUpAnimation = { firstNewRowIndex, newEntryCount };
      }
      catchUpScroll = { firstNewRowIndex, hasGrownMessage };
    }
  }

  const {
    containerRef,
    setContainerNode,
    contentRef,
    preserveScrollPosition,
    cancelPreservedScrollPosition,
    anchorPrependBeforeUpdate,
    cancelAnchorPrepend,
    consumeProgrammaticPrependScroll,
    isSmoothScrolling,
    releaseBottomPin,
    showJumpToLatest,
    jumpToLatest,
    jumpToTop,
  } = useStickyBottomScroll([
    renderedEntries,
    isActive,
    hasActiveWork,
    isEmpty,
    shouldShowWorkingIndicator,
    markdownEnabled,
  ], chatId, catchUpScroll, visibleEntries.length >= 6);

  const isTouchActiveRef = useRef(false);
  const isScrollSettlingRef = useRef(false);
  const isMinimapScrubbingRef = useRef(false);
  const onHydrationPauseRef = useRef<(() => void) | null>(null);
  const onHydrationResumeRef = useRef<(() => void) | null>(null);

  const handleMinimapScrubbingChange = useCallback((scrubbing: boolean) => {
    isMinimapScrubbingRef.current = scrubbing;
    if (scrubbing) {
      onHydrationPauseRef.current?.();
    } else {
      onHydrationResumeRef.current?.();
    }
  }, []);

  const ensureTurnRendered = useCallback((turnId: string): boolean => {
    if (deferredPrefixCount <= 0) {
      return false;
    }
    let targetEntryIndex = -1;
    for (let index = 0; index < visibleEntries.length; index += 1) {
      const entry = visibleEntries[index]!;
      if (entry.type === "message" && entry.data.id === turnId) {
        targetEntryIndex = index;
        break;
      }
    }
    if (targetEntryIndex < 0 || targetEntryIndex >= deferredPrefixCount) {
      return false;
    }
    hasHydratedBatchForChatRef.current = true;
    cancelAnchorPrepend();
    const nextDeferredCount = targetEntryIndex <= BACKGROUND_HYDRATE_BATCH_SIZE
      ? 0
      : Math.max(0, targetEntryIndex - 10);
    setHydrationState({
      chatId,
      initialized: true,
      deferredPrefixCount: nextDeferredCount,
    });
    return true;
  }, [cancelAnchorPrepend, chatId, deferredPrefixCount, visibleEntries]);

  const handleScrollToTop = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    if (deferredPrefixCount > 0) {
      releaseBottomPin();
      hasHydratedBatchForChatRef.current = true;
      anchorPrependBeforeUpdate();
      pendingScrollToTopRef.current = true;
      setHydrationState({
        chatId,
        initialized: true,
        deferredPrefixCount: 0,
      });
      return;
    }
    pendingScrollToTopRef.current = false;
    jumpToTop();
  }, [anchorPrependBeforeUpdate, chatId, containerRef, deferredPrefixCount, jumpToTop, releaseBottomPin]);

  const handleScrollToTopRef = useRef(handleScrollToTop);
  handleScrollToTopRef.current = handleScrollToTop;

  useEffect(() => registerNativeScrollToTopTarget(
    () => containerRef.current,
    () => handleScrollToTopRef.current(),
  ), [containerRef]);

  useLayoutEffect(() => {
    if (deferredPrefixCount <= 0) {
      cancelAnchorPrepend();
      if (pendingScrollToTopRef.current) {
        pendingScrollToTopRef.current = false;
        jumpToTop();
      }
    }
  }, [cancelAnchorPrepend, deferredPrefixCount, jumpToTop]);

  // Track active touch drags, momentum deceleration, and rubber-band overscroll
  // independently of deferredPrefixCount so hydration batches never reset interaction state.
  useEffect(() => {
    if (!visible) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }

    let settleTimerId: ReturnType<typeof setTimeout> | null = null;
    let wheelActiveUntil = 0;

    const clearSettleTimer = () => {
      if (settleTimerId !== null) {
        clearTimeout(settleTimerId);
        settleTimerId = null;
      }
    };

    const isOverscrolled = () => {
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      return container.scrollTop < 0 || container.scrollTop > maxScrollTop + 1;
    };

    const hasRemainingContainerTouch = (touches: TouchList) => {
      for (let index = 0; index < touches.length; index += 1) {
        const target = touches[index]?.target;
        if (target instanceof Node && container.contains(target)) {
          return true;
        }
      }
      return false;
    };

    const markScrollSettled = () => {
      clearSettleTimer();
      isScrollSettlingRef.current = false;
      onHydrationResumeRef.current?.();
    };

    const scheduleSettleCheck = (delayMs: number) => {
      clearSettleTimer();
      isScrollSettlingRef.current = true;
      settleTimerId = setTimeout(() => {
        settleTimerId = null;
        if (
          isTouchActiveRef.current
          || isOverscrolled()
          || isSmoothScrolling()
          || performance.now() < wheelActiveUntil
        ) {
          scheduleSettleCheck(OVERSCROLL_RECHECK_DELAY_MS);
          return;
        }
        markScrollSettled();
      }, delayMs);
    };

    const handleTouchStart = () => {
      isTouchActiveRef.current = true;
      clearSettleTimer();
      onHydrationPauseRef.current?.();
    };

    const handleTouchMove = () => {
      isTouchActiveRef.current = true;
      clearSettleTimer();
      onHydrationPauseRef.current?.();
    };

    const handleTouchEnd = (event: TouchEvent) => {
      if (hasRemainingContainerTouch(event.touches)) {
        return;
      }
      isTouchActiveRef.current = false;
      scheduleSettleCheck(SCROLL_SETTLE_DELAY_MS);
    };

    const handleScroll = () => {
      if (consumeProgrammaticPrependScroll(container.scrollTop)) {
        return;
      }
      onHydrationPauseRef.current?.();
      scheduleSettleCheck(SCROLL_SETTLE_DELAY_MS);
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.deltaY) {
        return;
      }
      wheelActiveUntil = performance.now() + SCROLL_SETTLE_DELAY_MS;
      onHydrationPauseRef.current?.();
      scheduleSettleCheck(SCROLL_SETTLE_DELAY_MS);
    };

    const handleScrollEnd = () => {
      if (
        isTouchActiveRef.current
        || isOverscrolled()
        || isSmoothScrolling()
        || performance.now() < wheelActiveUntil
      ) {
        return;
      }
      markScrollSettled();
    };

    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    container.addEventListener("scroll", handleScroll, { passive: true });
    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("scrollend", handleScrollEnd, { passive: true });

    return () => {
      clearSettleTimer();
      isTouchActiveRef.current = false;
      isScrollSettlingRef.current = false;
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      container.removeEventListener("scroll", handleScroll);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("scrollend", handleScrollEnd);
    };
  }, [chatId, consumeProgrammaticPrependScroll, containerRef, isSmoothScrolling, visible]);

  useEffect(() => {
    if (deferredPrefixCount <= 0 || !visible) {
      onHydrationPauseRef.current = null;
      onHydrationResumeRef.current = null;
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let idleId: number | null = null;

    const clearPending = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
        idleId = null;
      }
    };

    const canHydrateNow = () => {
      const container = containerRef.current;
      if (!container) {
        return false;
      }
      if (
        isTouchActiveRef.current
        || isScrollSettlingRef.current
        || isMinimapScrubbingRef.current
        || isSmoothScrolling()
      ) {
        return false;
      }
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      if (container.scrollTop < 0 || container.scrollTop > maxScrollTop + 1) {
        return false;
      }
      return true;
    };

    const isNearTop = () => {
      const container = containerRef.current;
      return Boolean(
        container
        && container.scrollTop < Math.max(TOP_SCROLL_BOOST_THRESHOLD_PX, container.clientHeight * 1.5),
      );
    };

    const runBatch = (batchSize: number) => {
      if (cancelled || !canHydrateNow()) {
        return;
      }
      const nextDeferredCount = Math.max(0, deferredPrefixCount - batchSize);
      if (nextDeferredCount === deferredPrefixCount) {
        return;
      }
      anchorPrependBeforeUpdate();
      setHydrationState({
        chatId,
        initialized: true,
        deferredPrefixCount: nextDeferredCount,
      });
    };

    const scheduleNext = () => {
      if (cancelled || !canHydrateNow()) {
        return;
      }
      clearPending();
      if (isNearTop()) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          hasHydratedBatchForChatRef.current = true;
          runBatch(TOP_SCROLL_BOOST_BATCH_SIZE);
        });
      } else if (!hasHydratedBatchForChatRef.current) {
        timeoutId = setTimeout(() => {
          timeoutId = null;
          if (cancelled || !canHydrateNow()) return;
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            hasHydratedBatchForChatRef.current = true;
            runBatch(BACKGROUND_HYDRATE_BATCH_SIZE);
          });
        }, INITIAL_HYDRATE_DELAY_MS);
      } else {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (cancelled || !canHydrateNow()) return;
          if (typeof window.requestIdleCallback === "function") {
            idleId = window.requestIdleCallback(
              () => {
                idleId = null;
                runBatch(BACKGROUND_HYDRATE_BATCH_SIZE);
              },
              { timeout: BACKGROUND_HYDRATE_IDLE_TIMEOUT_MS },
            );
          } else {
            timeoutId = setTimeout(() => {
              timeoutId = null;
              runBatch(BACKGROUND_HYDRATE_BATCH_SIZE);
            }, 16);
          }
        });
      }
    };

    onHydrationPauseRef.current = clearPending;
    onHydrationResumeRef.current = scheduleNext;
    scheduleNext();

    return () => {
      cancelled = true;
      clearPending();
      if (onHydrationPauseRef.current === clearPending) {
        onHydrationPauseRef.current = null;
      }
      if (onHydrationResumeRef.current === scheduleNext) {
        onHydrationResumeRef.current = null;
      }
    };
  }, [
    anchorPrependBeforeUpdate,
    chatId,
    containerRef,
    deferredPrefixCount,
    isSmoothScrolling,
    visible,
  ]);

  const cancelEntryAnimations = useCallback(() => {
    for (const animation of entryAnimationsRef.current) {
      animation.onfinish = null;
      animation.cancel();
    }
    entryAnimationsRef.current = [];
  }, []);

  useLayoutEffect(() => () => cancelEntryAnimations(), [cancelEntryAnimations, chatId]);

  useEffect(() => {
    if (visible && !isResyncing) {
      pendingResumeCatchUpRef.current = false;
    }
  }, [visible, isResyncing]);

  useLayoutEffect(() => {
    wasVisibleRef.current = visible;
    if (!visible) {
      cancelEntryAnimations();
      return;
    }
    previousTranscriptRef.current = {
      chatId,
      entryIds: new Set(visibleEntries.map(getDisplayEntryId)),
      lastAssistantMessage: findTrailingAssistantMessage(messages),
      resyncVersion,
    };
    if (catchUpScroll) {
      pendingResumeCatchUpRef.current = false;
    }

    if (
      !catchUpAnimation
      || !isDocumentVisible()
      || window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }

    const content = contentRef.current;
    if (!content) return;
    cancelEntryAnimations();

    const rows = content.children;
    const count = Math.min(catchUpAnimation.newEntryCount, MAX_ANIMATED_CATCH_UP_ROWS);
    const animations: Animation[] = [];
    for (let offset = 0; offset < count; offset += 1) {
      const row = rows.item(catchUpAnimation.firstNewRowIndex + offset);
      if (!(row instanceof HTMLElement)) continue;
      const animation = row.animate(
        [
          { opacity: 0, transform: "translateY(6px)" },
          { opacity: 1, transform: "translateY(0)" },
        ],
        {
          duration: 220,
          delay: Math.min(offset * 30, 120),
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "backwards",
        },
      );
      animation.onfinish = () => {
        entryAnimationsRef.current = entryAnimationsRef.current.filter((item) => item !== animation);
      };
      animations.push(animation);
    }
    entryAnimationsRef.current = animations;
  });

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

  const transcriptHistoryActions = showOlderTranscriptActions && (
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
      translationLanguages={translationLanguages}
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
        <ResyncHairline active={isResyncing} testId="chat-resync-hairline" />
        <div
          ref={setContainerNode}
          id={id}
          className="clanky-thread dark-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          <div
            ref={contentRef}
            className={`clanky-thread-history relative flex w-full flex-col ${isEmpty && !hasActiveWork ? "min-h-full" : ""}`}
            data-testid="conversation-transcript"
          >
          {isEmpty ? (
            !hasActiveWork && (
              <div className="flex h-32 shrink-0 items-center justify-center text-gray-500 text-xs sm:text-sm">
                No messages yet
              </div>
            )
          ) : transcriptHistoryActions}
          {renderedEntries.map(
            (entry, index) => {
              const fullIndex = deferredPrefixCount + index;
              const spacingClass = getEntrySpacingClass(entry, visibleEntries[fullIndex - 1]);
              if (entry.type === "message") {
                const isStreamingMessage = hasActiveWork
                  && fullIndex === visibleEntries.length - 1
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
                    htmlRenderBaseUrl={htmlRenderBaseUrl}
                  />
                );
              }
            },
          )}
          {shouldShowWorkingIndicator && (
            <div
              className={`group ${isEmpty ? "" : "mt-2"}`.trim()}
              data-testid="working-indicator"
            >
              <div className="clanky-work-disclosure" data-interactive="false">
                <ActivityIndicator active label="Thinking">
                  <span className="min-w-0 truncate">Thinking…</span>
                </ActivityIndicator>
              </div>
            </div>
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
          renderedEntryCount={renderedEntries.length}
          isHydrating={deferredPrefixCount > 0}
          onEnsureTurnRendered={ensureTurnRendered}
          onScrubbingChange={handleMinimapScrubbingChange}
        />
        <button
          type="button"
          className="clanky-jump-latest"
          data-visible={showJumpToLatest ? "true" : "false"}
          data-testid="chat-jump-to-latest"
          aria-label="Jump to latest"
          title="Jump to latest"
          tabIndex={showJumpToLatest ? 0 : -1}
          aria-hidden={!showJumpToLatest}
          onClick={jumpToLatest}
        >
          <ArrowDownIcon className="h-4 w-4" />
        </button>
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
