import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { compareTranscriptTimestamps, type TranscriptMessage } from "@/shared";
import { formatTime, getLocalDateKey } from "./utils";

const MIN_TURNS_FOR_MINIMAP = 3;
const PRE_SHOW_TURNS_FOR_MINIMAP = 6;
const MIN_SHELL_WIDTH_PX = 280;
const MIN_CONTAINER_HEIGHT_PX = 240;
const MIN_OVERFLOW_PX = 120;

function shouldInitiallyShowMinimap(turnCount: number): boolean {
  return turnCount >= PRE_SHOW_TURNS_FOR_MINIMAP
    && typeof window !== "undefined"
    && window.innerWidth >= MIN_SHELL_WIDTH_PX
    && window.innerHeight >= MIN_CONTAINER_HEIGHT_PX;
}
const PREVIEW_MAX_CHARS = 120;
const SCRUB_LEFT_TOLERANCE_PX = 64;
const SCRUB_RIGHT_TOLERANCE_PX = 24;
const SCRUB_VERTICAL_TOLERANCE_PX = 32;
const SCRUB_AUTOSCROLL_EDGE_PX = 28;
const SCRUB_AUTOSCROLL_MAX_SPEED_PX = 8;
const SYNTHETIC_CLICK_SUPPRESS_MS = 450;

interface MinimapTurn {
  id: string;
  index: number;
  preview: string;
  timestamp: string;
}

interface TouchScrubState {
  pointerId: number;
  initialTurnId: string;
  targetTurnId: string | null;
  didLiveNavigate: boolean;
  lastClientX: number;
  lastClientY: number;
}

function isFocusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

function summarizeTurnPreview(message: TranscriptMessage): string {
  const normalized = message.content.replace(/\s+/g, " ").trim();
  if (normalized) {
    return normalized.length > PREVIEW_MAX_CHARS
      ? `${normalized.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`
      : normalized;
  }
  const attachmentCount = message.attachments?.length ?? 0;
  if (attachmentCount === 1) {
    return message.attachments?.[0]?.filename || "Attachment";
  }
  if (attachmentCount > 1) {
    return `${attachmentCount} attachments`;
  }
  return "Message";
}

export const ConversationMinimap = memo(function ConversationMinimap({
  messages,
  localDayKey,
  containerRef,
  contentRef,
  onBeforeJump,
  renderedEntryCount,
  isHydrating = false,
  onEnsureTurnRendered,
  onScrubbingChange,
}: {
  messages: TranscriptMessage[];
  localDayKey: number;
  containerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  onBeforeJump: () => void;
  renderedEntryCount?: number;
  isHydrating?: boolean;
  onEnsureTurnRendered?: (turnId: string) => boolean;
  onScrubbingChange?: (scrubbing: boolean) => void;
}) {
  const userTurnsCacheRef = useRef<{
    userMessages: TranscriptMessage[];
    turns: MinimapTurn[];
  }>({ userMessages: [], turns: [] });

  const turns = useMemo<MinimapTurn[]>(() => {
    const previous = userTurnsCacheRef.current;
    let userCount = 0;
    let unchanged = true;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!;
      if (message.role !== "user") {
        continue;
      }
      if (unchanged && previous.userMessages[userCount] !== message) {
        unchanged = false;
      }
      userCount += 1;
    }
    if (unchanged && userCount === previous.userMessages.length) {
      return previous.turns;
    }

    const userMessages: TranscriptMessage[] = [];
    let isSorted = true;
    let previousTimestamp: string | undefined;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!;
      if (message.role !== "user") {
        continue;
      }
      if (previousTimestamp !== undefined && compareTranscriptTimestamps(previousTimestamp, message.timestamp) > 0) {
        isSorted = false;
      }
      previousTimestamp = message.timestamp;
      userMessages.push(message);
    }
    if (!isSorted) {
      userMessages.sort((left, right) => compareTranscriptTimestamps(left.timestamp, right.timestamp));
    }

    const nextTurns = userMessages.map((message, index) => ({
      id: message.id,
      index: index + 1,
      preview: summarizeTurnPreview(message),
      timestamp: message.timestamp,
    }));
    userTurnsCacheRef.current = { userMessages, turns: nextTurns };
    return nextTurns;
  }, [messages]);

  const turnsById = useMemo(() => {
    const map = new Map<string, MinimapTurn>();
    for (const turn of turns) {
      map.set(turn.id, turn);
    }
    return map;
  }, [turns]);

  const [visible, setVisible] = useState(() => shouldInitiallyShowMinimap(turns.length));
  const [activeTurnId, setActiveTurnId] = useState<string | null>(
    () => shouldInitiallyShowMinimap(turns.length) ? (turns[turns.length - 1]?.id ?? null) : null,
  );
  const [hoveredTurn, setHoveredTurn] = useState<{ turn: MinimapTurn; top: number } | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const touchScrubRef = useRef<TouchScrubState | null>(null);
  const scrubAutoScrollFrameRef = useRef(0);
  const suppressNextClickRef = useRef<{ turnId: string; until: number } | null>(null);
  const renderedEntryCountRef = useRef(renderedEntryCount);
  renderedEntryCountRef.current = renderedEntryCount;
  const pendingScrollRef = useRef<{ turnId: string; behavior: ScrollBehavior } | null>(null);

  const computeActiveTurn = useCallback((getAnchors: () => NodeListOf<HTMLElement>): void => {
    if (touchScrubRef.current) {
      return;
    }
    const container = containerRef.current;
    if (!container || turns.length === 0) {
      return;
    }

    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24;
    if (nearBottom) {
      setActiveTurnId(turns[turns.length - 1]?.id ?? null);
      return;
    }

    const anchors = getAnchors();
    const containerRect = container.getBoundingClientRect();
    const referenceY = containerRect.top + Math.min(120, containerRect.height * 0.25);
    if (!anchors.length) {
      setActiveTurnId((isHydrating ? turns[turns.length - 1] : turns[0])?.id ?? null);
      return;
    }
    if (anchors[0]!.getBoundingClientRect().top > referenceY) {
      const firstRenderedId = anchors[0]!.dataset["messageAnchor"];
      setActiveTurnId(firstRenderedId && turnsById.has(firstRenderedId) ? firstRenderedId : turns[0]!.id);
      return;
    }

    // Binary search rendered user anchors in DOM order to avoid O(N) layout reads per frame.
    let low = 0;
    let high = anchors.length - 1;
    let best = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (anchors[mid]!.getBoundingClientRect().top <= referenceY) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const activeId = anchors[best]!.dataset["messageAnchor"];
    setActiveTurnId(activeId && turnsById.has(activeId) ? activeId : turns[0]!.id);
  }, [containerRef, isHydrating, turns, turnsById]);

  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || turns.length < MIN_TURNS_FOR_MINIMAP) {
      setVisible(false);
      return;
    }

    let frame = 0;
    const shell = container.parentElement;
    let cachedAnchors: NodeListOf<HTMLElement> | null = null;
    let cachedAnchorEntryCount = renderedEntryCountRef.current;
    const getAnchors = () => {
      if (!cachedAnchors || cachedAnchorEntryCount !== renderedEntryCountRef.current) {
        cachedAnchors = container.querySelectorAll<HTMLElement>('[data-message-role="user"][data-message-anchor]');
        cachedAnchorEntryCount = renderedEntryCountRef.current;
      }
      return cachedAnchors;
    };
    const updateMetrics = () => {
      const shellWidth = shell?.clientWidth ?? container.clientWidth;
      const shouldShow = shellWidth >= MIN_SHELL_WIDTH_PX
        && container.clientHeight >= MIN_CONTAINER_HEIGHT_PX
        && container.scrollHeight > container.clientHeight + MIN_OVERFLOW_PX;
      setVisible(shouldShow);
      if (shouldShow) {
        computeActiveTurn(getAnchors);
      }
    };

    const scheduleUpdate = () => {
      if (frame) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateMetrics();
      });
    };

    updateMetrics();
    container.addEventListener("scroll", scheduleUpdate, { passive: true });
    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(scheduleUpdate)
      : null;
    if (observer) {
      observer.observe(shell ?? container);
      observer.observe(container);
      if (content) {
        observer.observe(content);
      }
    }

    return () => {
      if (frame) {
        cancelAnimationFrame(frame);
      }
      container.removeEventListener("scroll", scheduleUpdate);
      observer?.disconnect();
    };
  }, [computeActiveTurn, containerRef, contentRef, turns.length]);

  const stopScrubAutoScroll = useCallback(() => {
    if (scrubAutoScrollFrameRef.current) {
      cancelAnimationFrame(scrubAutoScrollFrameRef.current);
      scrubAutoScrollFrameRef.current = 0;
    }
  }, []);

  useEffect(() => stopScrubAutoScroll, [stopScrubAutoScroll]);

  useEffect(() => {
    if (!visible || !activeTurnId || touchScrubRef.current) {
      return;
    }
    const track = trackRef.current;
    if (!track || track.scrollHeight <= track.clientHeight) {
      return;
    }
    const activeTick = track.querySelector<HTMLButtonElement>(
      `[data-minimap-turn-id="${CSS.escape(activeTurnId)}"]`,
    );
    if (!activeTick) {
      return;
    }
    const trackRect = track.getBoundingClientRect();
    const tickRect = activeTick.getBoundingClientRect();
    if (tickRect.top < trackRect.top) {
      track.scrollTop -= trackRect.top - tickRect.top;
    } else if (tickRect.bottom > trackRect.bottom) {
      track.scrollTop += tickRect.bottom - trackRect.bottom;
    }
  }, [activeTurnId, visible]);

  const scrollToTurn = useCallback((turnId: string, behavior: ScrollBehavior) => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const anchor = container.querySelector<HTMLElement>(
      `[data-message-anchor="${CSS.escape(turnId)}"]`,
    );
    if (!anchor) {
      if (onEnsureTurnRendered?.(turnId)) {
        pendingScrollRef.current = { turnId, behavior };
        onBeforeJump();
        setActiveTurnId(turnId);
      }
      return;
    }

    pendingScrollRef.current = null;
    onBeforeJump();
    setActiveTurnId(turnId);

    const containerRect = container.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const targetScrollTop = Math.max(0, container.scrollTop + anchorRect.top - containerRect.top - 12);
    const prefersReducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    container.scrollTo({
      top: targetScrollTop,
      // Use immediate jumps while background history hydration is active so
      // subsequent prepend scrollTop adjustments cannot cancel native smooth scroll.
      behavior: behavior === "smooth" && (prefersReducedMotion || isHydrating) ? "auto" : behavior,
    });
  }, [containerRef, isHydrating, onBeforeJump, onEnsureTurnRendered]);

  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending) {
      return;
    }
    if (!turnsById.has(pending.turnId)) {
      pendingScrollRef.current = null;
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const anchor = container.querySelector<HTMLElement>(
      `[data-message-anchor="${CSS.escape(pending.turnId)}"]`,
    );
    if (!anchor) {
      return;
    }
    pendingScrollRef.current = null;
    // Land immediately on newly demand-mounted turns instead of animating across
    // tens of thousands of newly prepended pixels (which background batches could interrupt).
    scrollToTurn(pending.turnId, "auto");
  }, [containerRef, renderedEntryCount, scrollToTurn, turnsById]);

  const showTooltipForTick = useCallback((turn: MinimapTurn, element: HTMLButtonElement) => {
    const rail = railRef.current;
    if (!rail) {
      setHoveredTurn({ turn, top: 0 });
      return;
    }
    const railRect = rail.getBoundingClientRect();
    const tickRect = element.getBoundingClientRect();
    const centerY = tickRect.top - railRect.top + tickRect.height / 2;
    const clampedTop = Math.max(48, Math.min(railRect.height - 48, centerY));
    setHoveredTurn({ turn, top: clampedTop });
  }, []);

  const resolveTurnAtPoint = useCallback((clientX: number, clientY: number): {
    turn: MinimapTurn;
    element: HTMLButtonElement;
  } | null => {
    const rail = railRef.current;
    const track = trackRef.current;
    if (!rail || !track) {
      return null;
    }
    const railRect = rail.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    if (
      clientX < railRect.left - SCRUB_LEFT_TOLERANCE_PX
      || clientX > railRect.right + SCRUB_RIGHT_TOLERANCE_PX
      || clientY < trackRect.top - SCRUB_VERTICAL_TOLERANCE_PX
      || clientY > trackRect.bottom + SCRUB_VERTICAL_TOLERANCE_PX
    ) {
      return null;
    }

    const tickElements = track.querySelectorAll<HTMLButtonElement>("[data-minimap-turn-id]");
    const trackOverflows = track.scrollHeight > track.clientHeight;
    let closestElement: HTMLButtonElement | null = null;
    let closestDistance = Number.POSITIVE_INFINITY;
    for (const element of tickElements) {
      const rect = element.getBoundingClientRect();
      if (trackOverflows && (rect.bottom < trackRect.top || rect.top > trackRect.bottom)) {
        continue;
      }
      const distance = Math.abs(clientY - (rect.top + rect.height / 2));
      if (distance < closestDistance) {
        closestDistance = distance;
        closestElement = element;
      }
    }
    if (!closestElement) {
      return null;
    }
    const turnId = closestElement.getAttribute("data-minimap-turn-id");
    if (!turnId) {
      return null;
    }
    const turn = turnsById.get(turnId);
    if (!turn) {
      return null;
    }
    return { turn, element: closestElement };
  }, [turnsById]);

  const clearTouchScrub = useCallback(() => {
    stopScrubAutoScroll();
    const wasScrubbing = touchScrubRef.current !== null;
    touchScrubRef.current = null;
    setIsScrubbing(false);
    setHoveredTurn(null);
    if (wasScrubbing) {
      onScrubbingChange?.(false);
    }
  }, [onScrubbingChange, stopScrubAutoScroll]);

  useEffect(() => () => {
    if (touchScrubRef.current !== null) {
      onScrubbingChange?.(false);
    }
  }, [onScrubbingChange]);

  useEffect(() => {
    if (!visible) {
      clearTouchScrub();
    }
  }, [clearTouchScrub, visible]);

  const applyTouchScrubPoint = useCallback((scrub: TouchScrubState, clientX: number, clientY: number) => {
    const hit = resolveTurnAtPoint(clientX, clientY);
    if (!hit) {
      scrub.targetTurnId = null;
      setHoveredTurn(null);
      return;
    }

    const previousTargetId = scrub.targetTurnId;
    if (hit.turn.id !== previousTargetId) {
      showTooltipForTick(hit.turn, hit.element);
      if (scrub.didLiveNavigate || hit.turn.id !== scrub.initialTurnId) {
        scrub.didLiveNavigate = true;
        scrollToTurn(hit.turn.id, "auto");
      }
      scrub.targetTurnId = hit.turn.id;
    }
  }, [resolveTurnAtPoint, scrollToTurn, showTooltipForTick]);

  const computeTrackEdgeAutoScrollDelta = useCallback((clientY: number): number => {
    const track = trackRef.current;
    if (!track || track.scrollHeight <= track.clientHeight) {
      return 0;
    }
    const trackRect = track.getBoundingClientRect();
    const topThreshold = trackRect.top + SCRUB_AUTOSCROLL_EDGE_PX;
    const bottomThreshold = trackRect.bottom - SCRUB_AUTOSCROLL_EDGE_PX;

    if (clientY < topThreshold && track.scrollTop > 0) {
      const ratio = Math.min(1, (topThreshold - clientY) / SCRUB_AUTOSCROLL_EDGE_PX);
      return -Math.max(2, Math.round(ratio * SCRUB_AUTOSCROLL_MAX_SPEED_PX));
    }
    if (clientY > bottomThreshold && track.scrollTop + track.clientHeight < track.scrollHeight) {
      const ratio = Math.min(1, (clientY - bottomThreshold) / SCRUB_AUTOSCROLL_EDGE_PX);
      return Math.max(2, Math.round(ratio * SCRUB_AUTOSCROLL_MAX_SPEED_PX));
    }
    return 0;
  }, []);

  const syncScrubAutoScroll = useCallback(() => {
    const scrub = touchScrubRef.current;
    if (!scrub || scrub.targetTurnId === null) {
      stopScrubAutoScroll();
      return;
    }
    if (computeTrackEdgeAutoScrollDelta(scrub.lastClientY) === 0) {
      stopScrubAutoScroll();
      return;
    }
    if (scrubAutoScrollFrameRef.current) {
      return;
    }

    const step = () => {
      scrubAutoScrollFrameRef.current = 0;
      const activeScrub = touchScrubRef.current;
      const track = trackRef.current;
      if (!activeScrub || !track || activeScrub.targetTurnId === null) {
        return;
      }
      const delta = computeTrackEdgeAutoScrollDelta(activeScrub.lastClientY);
      if (delta === 0) {
        return;
      }
      const previousScrollTop = track.scrollTop;
      track.scrollTop += delta;
      if (track.scrollTop === previousScrollTop) {
        return;
      }
      applyTouchScrubPoint(activeScrub, activeScrub.lastClientX, activeScrub.lastClientY);
      if (
        touchScrubRef.current === activeScrub
        && activeScrub.targetTurnId !== null
        && computeTrackEdgeAutoScrollDelta(activeScrub.lastClientY) !== 0
      ) {
        scrubAutoScrollFrameRef.current = requestAnimationFrame(step);
      }
    };

    scrubAutoScrollFrameRef.current = requestAnimationFrame(step);
  }, [applyTouchScrubPoint, computeTrackEdgeAutoScrollDelta, stopScrubAutoScroll]);

  const handleRailPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse") {
      suppressNextClickRef.current = null;
      return;
    }
    if (touchScrubRef.current) {
      return;
    }

    let hit: { turn: MinimapTurn; element: HTMLButtonElement } | null = null;
    const directTick = (event.target as Element | null)?.closest?.<HTMLButtonElement>("[data-minimap-turn-id]");
    if (directTick) {
      const turnId = directTick.getAttribute("data-minimap-turn-id");
      const turn = turnId ? turnsById.get(turnId) : undefined;
      if (turn) {
        hit = { turn, element: directTick };
      }
    }
    if (!hit) {
      hit = resolveTurnAtPoint(event.clientX, event.clientY);
    }
    if (!hit) {
      return;
    }

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support pointer capture.
    }

    touchScrubRef.current = {
      pointerId: event.pointerId,
      initialTurnId: hit.turn.id,
      targetTurnId: hit.turn.id,
      didLiveNavigate: false,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
    };
    setIsScrubbing(true);
    onScrubbingChange?.(true);
    showTooltipForTick(hit.turn, hit.element);
  }, [onScrubbingChange, resolveTurnAtPoint, showTooltipForTick, turnsById]);

  const handleRailPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const scrub = touchScrubRef.current;
    if (!scrub || scrub.pointerId !== event.pointerId) {
      return;
    }

    scrub.lastClientX = event.clientX;
    scrub.lastClientY = event.clientY;
    applyTouchScrubPoint(scrub, event.clientX, event.clientY);
    syncScrubAutoScroll();
  }, [applyTouchScrubPoint, syncScrubAutoScroll]);

  const handleRailPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const scrub = touchScrubRef.current;
    if (!scrub || scrub.pointerId !== event.pointerId) {
      return;
    }

    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore capture release errors on synthetic events.
    }

    const hit = resolveTurnAtPoint(event.clientX, event.clientY);
    const { didLiveNavigate, initialTurnId, targetTurnId } = scrub;
    clearTouchScrub();
    suppressNextClickRef.current = {
      turnId: hit?.turn.id ?? initialTurnId,
      until: Date.now() + SYNTHETIC_CLICK_SUPPRESS_MS,
    };

    if (hit) {
      if (!didLiveNavigate) {
        scrollToTurn(hit.turn.id, "smooth");
      } else if (hit.turn.id !== targetTurnId) {
        scrollToTurn(hit.turn.id, "auto");
      }
    }
  }, [clearTouchScrub, resolveTurnAtPoint, scrollToTurn]);

  const handleRailPointerCancel = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const scrub = touchScrubRef.current;
    if (!scrub || scrub.pointerId !== event.pointerId) {
      return;
    }
    clearTouchScrub();
  }, [clearTouchScrub]);

  if (!visible || turns.length < MIN_TURNS_FOR_MINIMAP) {
    return null;
  }

  const dense = turns.length > 30;

  return (
    <nav
      ref={railRef}
      aria-label="Conversation turns"
      data-testid="conversation-minimap"
      className={`clanky-minimap ${isScrubbing ? "is-scrubbing" : ""}`.trim()}
      onPointerDown={handleRailPointerDown}
      onPointerMove={handleRailPointerMove}
      onPointerUp={handleRailPointerUp}
      onPointerCancel={handleRailPointerCancel}
      onLostPointerCapture={handleRailPointerCancel}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") {
          setHoveredTurn(null);
        }
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div ref={trackRef} className="clanky-minimap-track hide-scrollbar">
        {turns.map((turn) => {
          const isActive = turn.id === activeTurnId;
          const isPreview = hoveredTurn?.turn.id === turn.id;
          return (
            <button
              key={turn.id}
              type="button"
              className={`clanky-minimap-tick ${dense ? "clanky-minimap-tick-dense" : ""} ${isPreview ? "is-preview" : ""} ${isActive ? "is-active" : ""}`.trim()}
              aria-label={`Jump to turn ${turn.index}: ${turn.preview}`}
              aria-current={isActive ? "location" : undefined}
              data-minimap-turn-id={turn.id}
              onClick={() => {
                const suppressed = suppressNextClickRef.current;
                if (suppressed && suppressed.turnId === turn.id && Date.now() < suppressed.until) {
                  suppressNextClickRef.current = null;
                  return;
                }
                suppressNextClickRef.current = null;
                scrollToTurn(turn.id, "smooth");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  suppressNextClickRef.current = null;
                }
              }}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") {
                  showTooltipForTick(turn, event.currentTarget);
                }
              }}
              onFocus={(event) => {
                if (isFocusVisible(event.currentTarget)) {
                  showTooltipForTick(turn, event.currentTarget);
                }
              }}
              onBlur={() => setHoveredTurn((current) => current?.turn.id === turn.id ? null : current)}
            >
              <span className="clanky-minimap-bar" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      {hoveredTurn && (
        <div
          role="tooltip"
          className="clanky-minimap-tooltip"
          style={{ top: `${hoveredTurn.top}px` }}
          data-testid="conversation-minimap-tooltip"
        >
          <div className="clanky-minimap-tooltip-meta">
            <span>Turn {hoveredTurn.turn.index} / {turns.length}</span>
            <span>{formatTime(
              hoveredTurn.turn.timestamp,
              getLocalDateKey(new Date(hoveredTurn.turn.timestamp)) < localDayKey,
            )}</span>
          </div>
          <p className="clanky-minimap-tooltip-preview">
            {hoveredTurn.turn.preview}
          </p>
        </div>
      )}
    </nav>
  );
});
