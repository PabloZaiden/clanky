import { useCallback, useLayoutEffect, useRef, useState, type DependencyList } from "react";
import { isDocumentVisible, useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { isEditableShortcutTarget } from "../app-shell/shell-shortcuts";

export interface CatchUpScrollRequest {
  firstNewRowIndex: number | null;
  hasGrownMessage: boolean;
}

interface ActiveSmoothScroll {
  rafId: number;
  startTop: number;
  targetTop: number;
  pinOnFinish: boolean;
  followBottom: boolean;
}

const SHORT_CATCH_UP_VIEWPORT_RATIO = 0.85;
const GROWN_MESSAGE_TOP_OFFSET_RATIO = 0.25;
const NEW_ENTRY_TOP_MARGIN_PX = 16;
const JUMP_BUTTON_THRESHOLD_PX = 24;

let cachedScrollbarWidth: number | null = null;
let cachedNarrowViewport: { innerWidth: number; isNarrow: boolean } | null = null;

function measurePlatformScrollbarWidth(): number {
  if (cachedScrollbarWidth !== null) {
    return cachedScrollbarWidth;
  }
  if (typeof document === "undefined" || !document.body) {
    return 0;
  }
  const probe = document.createElement("div");
  probe.className = "dark-scrollbar";
  probe.style.cssText =
    "position:fixed;top:-9999px;left:-9999px;width:50px;height:50px;overflow-y:scroll;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const width = Math.max(0, probe.offsetWidth - probe.clientWidth);
  probe.remove();
  cachedScrollbarWidth = width;
  return width;
}

function estimateInitialIsNarrow(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (cachedNarrowViewport && cachedNarrowViewport.innerWidth === window.innerWidth) {
    return cachedNarrowViewport.isNarrow;
  }
  return window.innerWidth < 600;
}

function applyInitialThreadLayout(container: HTMLElement, expectOverflow: boolean, isNarrow: boolean) {
  if (container.hasAttribute("data-narrow") !== isNarrow) {
    container.toggleAttribute("data-narrow", isNarrow);
  }
  const scrollbarWidth = expectOverflow ? (cachedScrollbarWidth ?? 0) : 0;
  const scrollbar = scrollbarWidth > 0 ? `${scrollbarWidth}px` : "";
  if (container.style.getPropertyValue("--thread-scrollbar") !== scrollbar) {
    if (scrollbar) {
      container.style.setProperty("--thread-scrollbar", scrollbar);
    } else {
      container.style.removeProperty("--thread-scrollbar");
    }
  }
}

// A size query around the history makes WebKit restyle every message on every
// frame of a sidebar toggle. Only the breakpoint and scrollbar affect the CSS.
// Measure the parent shell for data-narrow so mounting or resizing the sibling
// minimap rail cannot oscillate the 600px breakpoint.
function fitTranscript(container: HTMLElement) {
  const width = container.offsetWidth;
  const shellWidth = container.parentElement?.offsetWidth || width;
  const scrollbarWidth = width - container.clientWidth;
  if (container.scrollHeight > container.clientHeight) {
    cachedScrollbarWidth = scrollbarWidth;
  }
  const scrollbar = scrollbarWidth > 0 ? `${scrollbarWidth}px` : "";
  const isNarrow = shellWidth < 600;
  if (typeof window !== "undefined") {
    cachedNarrowViewport = { innerWidth: window.innerWidth, isNarrow };
  }
  if (container.hasAttribute("data-narrow") !== isNarrow) {
    container.toggleAttribute("data-narrow", isNarrow);
  }
  if (container.style.getPropertyValue("--thread-scrollbar") !== scrollbar) {
    if (scrollbar) {
      container.style.setProperty("--thread-scrollbar", scrollbar);
    } else {
      container.style.removeProperty("--thread-scrollbar");
    }
  }
}

function readingAnchor(container: HTMLElement, content: HTMLElement) {
  const top = container.getBoundingClientRect().top;
  const rows = content.children;
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (rows[mid]!.getBoundingClientRect().bottom <= top) start = mid + 1;
    else end = mid;
  }
  const row = rows.item(start);
  return row && { row, offset: row.getBoundingClientRect().top - top };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useStickyBottomScroll(
  dependencies: DependencyList,
  chatId?: string,
  catchUpScroll?: CatchUpScrollRequest | null,
  expectOverflow = false,
) {
  const visible = useDocumentVisibility();
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const expectOverflowRef = useRef(expectOverflow);
  expectOverflowRef.current = expectOverflow;
  // Probe scrollbar width and viewport breakpoint during render — before React
  // attaches the transcript DOM — so setContainerNode never reads window.innerWidth
  // on a dirty 20k-node tree and fitTranscript avoids a second full layout.
  const initialIsNarrowRef = useRef(false);
  if (chatId) {
    initialIsNarrowRef.current = estimateInitialIsNarrow();
    if (expectOverflow && cachedScrollbarWidth === null) {
      measurePlatformScrollbarWidth();
    }
  }
  const setContainerNode = useCallback((node: HTMLDivElement | null) => {
    const previous = containerRef.current;
    containerRef.current = node;
    if (node && node !== previous && chatId) {
      applyInitialThreadLayout(node, expectOverflowRef.current, initialIsNarrowRef.current);
    }
  }, [chatId]);
  const isPinnedToBottomRef = useRef(true);
  const wasVisibleRef = useRef(visible);
  const lastVisibleScrollTopRef = useRef(0);
  const lastCommittedScrollHeightRef = useRef(0);
  const pendingPrependScrollRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const pendingAnchorPrependRef = useRef<{
    element: HTMLElement;
    prevTopInContent: number;
    prevScrollTop: number;
  } | null>(null);
  const lastProgrammaticPrependScrollRef = useRef<{ scrollTop: number; expiresAt: number } | null>(null);
  const prependScrollRemainderRef = useRef(0);
  const prependSubpixelPadRef = useRef(0);
  const syncRecordedLayoutRef = useRef<(() => void) | null>(null);
  const smoothScrollRef = useRef<ActiveSmoothScroll | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const isSmoothScrolling = useCallback(() => smoothScrollRef.current !== null, []);

  const consumeProgrammaticPrependScroll = useCallback((currentScrollTop: number): boolean => {
    const entry = lastProgrammaticPrependScrollRef.current;
    if (!entry) {
      return false;
    }
    lastProgrammaticPrependScrollRef.current = null;
    if (performance.now() > entry.expiresAt) {
      return false;
    }
    return Math.abs(currentScrollTop - entry.scrollTop) <= 2;
  }, []);

  const cancelSmoothScroll = useCallback(() => {
    const active = smoothScrollRef.current;
    if (!active) return;
    cancelAnimationFrame(active.rafId);
    smoothScrollRef.current = null;
  }, []);

  const startSmoothScroll = useCallback((
    container: HTMLElement,
    targetTop: number,
    options: { pinOnFinish: boolean; followBottom: boolean; duration: number },
  ) => {
    cancelSmoothScroll();
    const resolveTarget = (currentTargetTop: number) => {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const raw = options.followBottom ? maxTop : currentTargetTop;
      return Math.max(0, Math.min(raw, maxTop));
    };
    const finalTarget = resolveTarget(targetTop);
    if (prefersReducedMotion() || options.duration <= 0 || Math.abs(finalTarget - container.scrollTop) < 2) {
      container.scrollTop = finalTarget;
      lastVisibleScrollTopRef.current = container.scrollTop;
      isPinnedToBottomRef.current = options.pinOnFinish;
      if (options.pinOnFinish) setShowJumpToLatest(false);
      syncRecordedLayoutRef.current?.();
      return;
    }

    const startedAt = performance.now();
    const state: ActiveSmoothScroll = {
      rafId: 0,
      startTop: container.scrollTop,
      targetTop: finalTarget,
      pinOnFinish: options.pinOnFinish,
      followBottom: options.followBottom,
    };

    const step = (now: number) => {
      if (smoothScrollRef.current !== state) return;
      if (!isDocumentVisible()) {
        smoothScrollRef.current = null;
        return;
      }
      const nextTarget = resolveTarget(state.targetTop);
      state.targetTop = nextTarget;
      const progress = Math.min(1, (now - startedAt) / options.duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      container.scrollTop = state.startTop + (nextTarget - state.startTop) * eased;
      lastVisibleScrollTopRef.current = container.scrollTop;
      if (progress < 1) {
        state.rafId = requestAnimationFrame(step);
      } else {
        smoothScrollRef.current = null;
        container.scrollTop = nextTarget;
        lastVisibleScrollTopRef.current = container.scrollTop;
        isPinnedToBottomRef.current = options.pinOnFinish;
        if (options.pinOnFinish) setShowJumpToLatest(false);
        syncRecordedLayoutRef.current?.();
      }
    };

    smoothScrollRef.current = state;
    state.rafId = requestAnimationFrame(step);
  }, [cancelSmoothScroll]);

  const preserveScrollPosition = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    cancelSmoothScroll();
    pendingPrependScrollRef.current = {
      scrollHeight: container.scrollHeight,
      scrollTop: container.scrollTop,
    };
  }, [cancelSmoothScroll]);

  const anchorPrependBeforeUpdate = useCallback(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) {
      return;
    }
    const firstChild = content.firstElementChild;
    if (!(firstChild instanceof HTMLElement)) {
      return;
    }
    // Suppress browser scroll anchoring while we shift scrollTop manually by the
    // exact subpixel prepended delta so Chromium/WebKit cannot double-adjust scrollTop.
    container.style.overflowAnchor = "none";
    pendingAnchorPrependRef.current = {
      element: firstChild,
      prevTopInContent: firstChild.getBoundingClientRect().top - content.getBoundingClientRect().top,
      prevScrollTop: container.scrollTop,
    };
  }, []);

  const cancelAnchorPrepend = useCallback(() => {
    pendingAnchorPrependRef.current = null;
    prependScrollRemainderRef.current = 0;
    const container = containerRef.current;
    if (container && container.style.overflowAnchor === "none") {
      container.style.overflowAnchor = "";
    }
  }, []);

  const releaseBottomPin = useCallback(() => {
    cancelSmoothScroll();
    isPinnedToBottomRef.current = false;
    if (containerRef.current) {
      lastVisibleScrollTopRef.current = containerRef.current.scrollTop;
    }
  }, [cancelSmoothScroll]);

  const cancelPreservedScrollPosition = useCallback(() => {
    pendingPrependScrollRef.current = null;
  }, []);

  const jumpToLatest = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    setShowJumpToLatest(false);
    isPinnedToBottomRef.current = true;
    startSmoothScroll(container, container.scrollHeight, {
      pinOnFinish: true,
      followBottom: true,
      duration: 280,
    });
  }, [startSmoothScroll]);

  const jumpToTop = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    if (container.scrollTop <= 0 && !smoothScrollRef.current) {
      return;
    }
    isPinnedToBottomRef.current = false;
    if (maxTop > JUMP_BUTTON_THRESHOLD_PX) {
      setShowJumpToLatest(true);
    }
    const duration = Math.min(450, Math.max(240, Math.round(container.scrollTop * 0.12)));
    startSmoothScroll(container, 0, {
      pinOnFinish: false,
      followBottom: false,
      duration,
    });
  }, [startSmoothScroll]);

  useLayoutEffect(() => () => cancelSmoothScroll(), [cancelSmoothScroll]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    pendingAnchorPrependRef.current = null;
    lastProgrammaticPrependScrollRef.current = null;
    prependScrollRemainderRef.current = 0;
    prependSubpixelPadRef.current = 0;
    contentRef.current?.style.removeProperty("--prepend-subpixel-pad");
    if (container && container.style.overflowAnchor === "none") {
      container.style.overflowAnchor = "";
    }
    if (!container || !chatId) return;
    container.style.overflowAnchor = "";
    fitTranscript(container);
    const followLatest = () => {
      cancelSmoothScroll();
      setShowJumpToLatest(false);
      isPinnedToBottomRef.current = true;
      container.scrollTop = container.scrollHeight;
      lastVisibleScrollTopRef.current = container.scrollTop;
      lastCommittedScrollHeightRef.current = container.scrollHeight;
    };
    followLatest();
    // Selecting the current chat does not change the route or remount the transcript.
    const handleSelection = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const button = event.composedPath().find((node) => node instanceof HTMLButtonElement);
      if (button?.ariaCurrent !== "page") return;
      const selection = button.querySelector<HTMLElement>("[data-clanky-chat-selection]");
      if (selection?.dataset["clankyChatSelection"] === chatId) followLatest();
    };
    document.addEventListener("click", handleSelection);
    return () => document.removeEventListener("click", handleSelection);
  }, [cancelSmoothScroll, chatId]);

  useLayoutEffect(() => {
    // WebKit can deliver a resumed scroll before its visibility event.
    if (!visible) {
      cancelSmoothScroll();
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    let scrollHeight = container.scrollHeight;
    let clientHeight = container.clientHeight;
    let clientWidth = container.clientWidth;
    let scrollTop = container.scrollTop;
    const content = contentRef.current;
    let userScrolling = false;
    let anchor = content && !isPinnedToBottomRef.current ? readingAnchor(container, content) : null;
    const recordLayout = () => {
      scrollHeight = container.scrollHeight;
      clientHeight = container.clientHeight;
      clientWidth = container.clientWidth;
      scrollTop = container.scrollTop;
      lastCommittedScrollHeightRef.current = scrollHeight;
      anchor = content && !isPinnedToBottomRef.current ? readingAnchor(container, content) : null;
    };
    syncRecordedLayoutRef.current = recordLayout;
    const interruptSmoothScroll = () => {
      if (!smoothScrollRef.current) return;
      cancelSmoothScroll();
      const remaining = container.scrollHeight - container.clientHeight - container.scrollTop;
      isPinnedToBottomRef.current = remaining <= 1;
      lastVisibleScrollTopRef.current = container.scrollTop;
      if (remaining > JUMP_BUTTON_THRESHOLD_PX) {
        setShowJumpToLatest(true);
      }
    };
    const startScrollingUp = () => {
      if (
        container.scrollHeight > container.clientHeight
        && (isPinnedToBottomRef.current || smoothScrollRef.current)
      ) {
        releaseBottomPin();
      }
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.deltaY) return;
      userScrolling = true;
      interruptSmoothScroll();
      if (event.deltaY < 0) startScrollingUp();
    };
    const handlePointerDown = () => {
      interruptSmoothScroll();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isEditableShortcutTarget(event.target)) {
        return;
      }
      if (
        event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home"
        || event.key === " " && event.shiftKey
      ) {
        userScrolling = true;
        interruptSmoothScroll();
        startScrollingUp();
      } else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || event.key === " ") {
        userScrolling = true;
        interruptSmoothScroll();
      }
    };
    let touchY: number | null = null;
    const handleTouchStart = (event: TouchEvent) => {
      interruptSmoothScroll();
      touchY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const currentY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
      if (touchY !== null && currentY !== null && currentY !== touchY) {
        userScrolling = true;
        interruptSmoothScroll();
        if (currentY > touchY) startScrollingUp();
      }
      touchY = currentY;
    };
    const handleScrollEnd = () => { userScrolling = false; };

    const updatePinnedState = () => {
      if (!isDocumentVisible()) {
        return;
      }
      if (smoothScrollRef.current && !userScrolling) {
        scrollTop = container.scrollTop;
        lastVisibleScrollTopRef.current = container.scrollTop;
        return;
      }
      lastVisibleScrollTopRef.current = container.scrollTop;
      const layoutChanged = scrollHeight !== container.scrollHeight
        || clientHeight !== container.clientHeight
        || clientWidth !== container.clientWidth;
      const scrollChanged = scrollTop !== container.scrollTop;
      // Reflow alone can move the scroll. When a gesture overlaps it, record
      // the new reading position before the resize observer restores the old one.
      if (!scrollChanged) return;
      if (layoutChanged) {
        if (!userScrolling || isPinnedToBottomRef.current) return;
        // A shorter transcript can clamp the old position to its new end.
        if (container.scrollTop === Math.min(scrollTop, container.scrollHeight - container.clientHeight)) return;
      }
      // Only allow for fractional scrollTop rounding, not the start of a swipe.
      const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop <= 1;
      isPinnedToBottomRef.current = atBottom;
      if (atBottom) setShowJumpToLatest(false);
      recordLayout();
    };

    container.addEventListener("scroll", updatePinnedState, { passive: true });
    container.addEventListener("scrollend", handleScrollEnd);
    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("pointerdown", handlePointerDown, { passive: true });
    container.addEventListener("keydown", handleKeyDown);
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" && content
      ? new ResizeObserver(() => {
        if (chatId) fitTranscript(container);
        const widthChanged = clientWidth !== container.clientWidth;
        if (widthChanged && smoothScrollRef.current) {
          cancelSmoothScroll();
        }
        // Correct the position before paint. Waiting for another animation
        // frame exposes earlier messages throughout a sidebar transition.
        if (!smoothScrollRef.current) {
          if (isPinnedToBottomRef.current) {
            container.scrollTop = container.scrollHeight;
          } else if (anchor && widthChanged && anchor.row.parentElement === content) {
            container.scrollTop += anchor.row.getBoundingClientRect().top
              - container.getBoundingClientRect().top - anchor.offset;
          }
        }
        recordLayout();
      })
      : null;
    if (observer && content) {
      observer.observe(content);
      observer.observe(container);
      if (container.parentElement) {
        observer.observe(container.parentElement);
      }
    }

    return () => {
      syncRecordedLayoutRef.current = null;
      container.removeEventListener("scroll", updatePinnedState);
      container.removeEventListener("scrollend", handleScrollEnd);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("pointerdown", handlePointerDown);
      container.removeEventListener("keydown", handleKeyDown);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      observer?.disconnect();
    };
  }, [cancelSmoothScroll, visible, chatId, releaseBottomPin]);

  useLayoutEffect(() => {
    const resuming = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible || !isDocumentVisible()) return;
    const container = containerRef.current;
    if (!container) return;

    const prevScrollHeight = lastCommittedScrollHeightRef.current;
    const nextScrollHeight = container.scrollHeight;
    const clientHeight = container.clientHeight;
    const maxScrollTop = Math.max(0, nextScrollHeight - clientHeight);
    const addedHeight = prevScrollHeight > 0 ? nextScrollHeight - prevScrollHeight : 0;

    const pendingAnchorPrepend = pendingAnchorPrependRef.current;
    if (pendingAnchorPrepend) {
      const content = contentRef.current;
      const stillAttached = Boolean(content && pendingAnchorPrepend.element.parentElement === content);
      // Keep the anchor armed if an unrelated render committed before the prepend inserted nodes.
      if (!stillAttached || content!.firstElementChild !== pendingAnchorPrepend.element) {
        pendingAnchorPrependRef.current = null;
        try {
          if (stillAttached && content) {
            const nextTopInContent = pendingAnchorPrepend.element.getBoundingClientRect().top
              - content.getBoundingClientRect().top;
            const deltaY = nextTopInContent - pendingAnchorPrepend.prevTopInContent;
            let adjustedDelta = deltaY;
            if (deltaY !== 0) {
              // Absorb fractional prepended height in top padding ([0, 1) CSS px) so every
              // batch shifts content by an exact integer CSS pixel and integer-quantized
              // scrollTop (e.g. WebKit / 3x Retina) never vibrates visible text by ±1px.
              const frac = deltaY - Math.floor(deltaY);
              let nextExtraPad = ((prependSubpixelPadRef.current - frac) % 1 + 1) % 1;
              if (nextExtraPad < 1e-4 || 1 - nextExtraPad < 1e-4) {
                nextExtraPad = 0;
              }
              const padDelta = nextExtraPad - prependSubpixelPadRef.current;
              prependSubpixelPadRef.current = nextExtraPad;
              if (nextExtraPad > 0) {
                content.style.setProperty("--prepend-subpixel-pad", `${nextExtraPad}px`);
              } else {
                content.style.removeProperty("--prepend-subpixel-pad");
              }
              adjustedDelta = Math.round(deltaY + padDelta);
            }
            if (isPinnedToBottomRef.current && !smoothScrollRef.current) {
              container.scrollTop = container.scrollHeight;
              prependScrollRemainderRef.current = 0;
              lastProgrammaticPrependScrollRef.current = {
                scrollTop: container.scrollTop,
                expiresAt: performance.now() + 120,
              };
            } else if (adjustedDelta !== 0) {
              // Guard against double-shifting if the browser applied native scroll anchoring
              // despite overflow-anchor: none.
              const actualScrollChange = container.scrollTop - pendingAnchorPrepend.prevScrollTop;
              const nativeAnchorHandled = adjustedDelta > 0 && Math.abs(actualScrollChange - adjustedDelta) <= 2;
              const adjustment = nativeAnchorHandled ? adjustedDelta - actualScrollChange : adjustedDelta;
              if (smoothScrollRef.current) {
                smoothScrollRef.current.startTop += adjustment;
                smoothScrollRef.current.targetTop += adjustment;
              }
              const desiredScrollTop = container.scrollTop + adjustment + prependScrollRemainderRef.current;
              container.scrollTop = desiredScrollTop;
              // Carry any residual subpixel rounding error forward so drift stays bounded.
              prependScrollRemainderRef.current = desiredScrollTop - container.scrollTop;
              lastProgrammaticPrependScrollRef.current = {
                scrollTop: container.scrollTop,
                expiresAt: performance.now() + 120,
              };
            }
            lastVisibleScrollTopRef.current = container.scrollTop;
            lastCommittedScrollHeightRef.current = container.scrollHeight;
            syncRecordedLayoutRef.current?.();
            return;
          }
        } finally {
          // Restore browser scroll anchoring immediately after the synchronous prepend
          // adjustment so async height changes (images/Mermaid) between batches stay anchored.
          if (container.style.overflowAnchor === "none") {
            container.style.overflowAnchor = "";
          }
        }
      }
    }

    const pendingPrependScroll = pendingPrependScrollRef.current;
    if (pendingPrependScroll) {
      pendingPrependScrollRef.current = null;
      container.scrollTop = pendingPrependScroll.scrollTop
        + nextScrollHeight
        - pendingPrependScroll.scrollHeight;
      lastVisibleScrollTopRef.current = container.scrollTop;
      lastCommittedScrollHeightRef.current = nextScrollHeight;
      return;
    }

    if (catchUpScroll && addedHeight > 1) {
      if (isPinnedToBottomRef.current) {
        const content = contentRef.current;
        const firstNewRow = catchUpScroll.firstNewRowIndex !== null
          ? content?.children.item(catchUpScroll.firstNewRowIndex)
          : null;
        const firstNewTop = firstNewRow instanceof HTMLElement
          ? container.scrollTop + firstNewRow.getBoundingClientRect().top - container.getBoundingClientRect().top
          : null;
        const fitsInViewport = addedHeight <= clientHeight * SHORT_CATCH_UP_VIEWPORT_RATIO
          && (firstNewTop === null || maxScrollTop <= firstNewTop);

        if (fitsInViewport) {
          setShowJumpToLatest(false);
          startSmoothScroll(container, maxScrollTop, {
            pinOnFinish: true,
            followBottom: true,
            duration: 260,
          });
        } else {
          isPinnedToBottomRef.current = false;
          const prevScrollTop = container.scrollTop;
          const targetTop = firstNewTop !== null
            && (!catchUpScroll.hasGrownMessage || firstNewTop - prevScrollHeight <= clientHeight * 0.5)
            ? Math.max(prevScrollTop, Math.min(maxScrollTop, firstNewTop - NEW_ENTRY_TOP_MARGIN_PX))
            : Math.max(prevScrollTop, Math.min(maxScrollTop, prevScrollHeight - clientHeight * GROWN_MESSAGE_TOP_OFFSET_RATIO));
          startSmoothScroll(container, targetTop, {
            pinOnFinish: false,
            followBottom: false,
            duration: 300,
          });
          setShowJumpToLatest(maxScrollTop - targetTop > JUMP_BUTTON_THRESHOLD_PX);
        }
      } else {
        if (resuming && container.scrollTop !== lastVisibleScrollTopRef.current) {
          container.scrollTop = lastVisibleScrollTopRef.current;
        }
        if (maxScrollTop - container.scrollTop > JUMP_BUTTON_THRESHOLD_PX) {
          setShowJumpToLatest(true);
        }
      }
      lastCommittedScrollHeightRef.current = nextScrollHeight;
      return;
    }

    if (isPinnedToBottomRef.current) {
      if (!smoothScrollRef.current) {
        container.scrollTop = nextScrollHeight;
        lastVisibleScrollTopRef.current = container.scrollTop;
      }
    } else if (resuming && container.scrollTop !== lastVisibleScrollTopRef.current) {
      container.scrollTop = lastVisibleScrollTopRef.current;
    }
    lastCommittedScrollHeightRef.current = nextScrollHeight;
  }, [...dependencies, visible, catchUpScroll, startSmoothScroll]);

  return {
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
  };
}
