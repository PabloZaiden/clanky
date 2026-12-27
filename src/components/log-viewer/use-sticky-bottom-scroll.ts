import { useCallback, useContext, useLayoutEffect, useRef, type DependencyList } from "react";
import { ChatReadingPositions } from "../../hooks/chat-state-context";
import type { ConversationViewerProps } from "./types";
import { isDocumentVisible, useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { isEditableShortcutTarget } from "../app-shell/shell-shortcuts";

const BOTTOM_THRESHOLD_PX = 48;

function isNearBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD_PX;
}

// A size query around the history makes WebKit restyle every message on every
// frame of a sidebar toggle. Only the breakpoint and scrollbar affect the CSS.
// Measure the parent shell for data-narrow so mounting or resizing the sibling
// minimap rail cannot oscillate the 600px breakpoint.
function fitTranscript(container: HTMLElement) {
  const width = container.offsetWidth;
  const shellWidth = container.parentElement?.offsetWidth || width;
  const scrollbar = `${width - container.clientWidth}px`;
  container.toggleAttribute("data-narrow", shellWidth < 600);
  if (container.style.getPropertyValue("--thread-scrollbar") !== scrollbar) {
    container.style.setProperty("--thread-scrollbar", scrollbar);
  }
}

function isRenderSentinel(element: Element): boolean {
  return element.hasAttribute("data-render-sentinel");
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
  while (start < rows.length && isRenderSentinel(rows[start]!)) {
    start += 1;
  }
  let row = rows.item(start);
  if (!row) {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (!isRenderSentinel(rows[index]!)) {
        row = rows[index]!;
        break;
      }
    }
  }
  return row && { row, offset: row.getBoundingClientRect().top - top };
}

export function useStickyBottomScroll(
  dependencies: DependencyList,
  readingWindow?: ConversationViewerProps["readingWindow"],
  canPinToBottom = true,
) {
  const visible = useDocumentVisibility();
  const positions = useContext(ChatReadingPositions);
  const scrollKey = readingWindow?.chatId;
  const cursor = useRef(readingWindow?.nextCursor);
  useLayoutEffect(() => { cursor.current = readingWindow?.nextCursor; }, [readingWindow?.nextCursor]);
  const canPinToBottomRef = useRef(canPinToBottom);
  useLayoutEffect(() => {
    canPinToBottomRef.current = canPinToBottom;
    if (!canPinToBottom) {
      isPinnedToBottomRef.current = false;
    }
  }, [canPinToBottom]);
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const wasVisibleRef = useRef(visible);
  const lastVisibleScrollTopRef = useRef(0);
  const animationFrameRef = useRef<number | null>(null);
  const scheduledScrollTopRef = useRef(0);
  const pendingPrependScrollRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const pendingAnchorScrollRef = useRef<{ row: Element; offset: number } | null>(null);

  const cancelScheduledScroll = useCallback(() => {
    if (animationFrameRef.current === null) {
      return;
    }
    cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
  }, []);

  const scrollToBottomIfPinned = useCallback(() => {
    if (!wasVisibleRef.current || !isDocumentVisible()) {
      return;
    }
    const currentContainer = containerRef.current;
    if (!currentContainer) {
      return;
    }
    const wasPinnedWhenScheduled = isPinnedToBottomRef.current;
    const scheduledScrollTop = currentContainer.scrollTop;
    if (!wasPinnedWhenScheduled) {
      return;
    }
    scheduledScrollTopRef.current = scheduledScrollTop;

    cancelScheduledScroll();
    animationFrameRef.current = requestAnimationFrame(() => {
      animationFrameRef.current = null;
      if (!wasVisibleRef.current || !isDocumentVisible()) {
        return;
      }
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const stayedNearScheduledPosition = container.scrollTop >= scheduledScrollTop - BOTTOM_THRESHOLD_PX;
      if (!isPinnedToBottomRef.current && !isNearBottom(container) && !stayedNearScheduledPosition) {
        return;
      }

      isPinnedToBottomRef.current = true;
      container.scrollTop = container.scrollHeight;
      isPinnedToBottomRef.current = isNearBottom(container);
    });
  }, [cancelScheduledScroll]);

  const preserveScrollPosition = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    pendingAnchorScrollRef.current = null;
    pendingPrependScrollRef.current = {
      scrollHeight: container.scrollHeight,
      scrollTop: container.scrollTop,
    };
  }, []);

  const preserveAnchorScrollPosition = useCallback(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) {
      return;
    }
    const anchor = readingAnchor(container, content);
    if (anchor) {
      pendingPrependScrollRef.current = null;
      pendingAnchorScrollRef.current = anchor;
      return;
    }
    preserveScrollPosition();
  }, [preserveScrollPosition]);

  const releaseBottomPin = useCallback(() => {
    isPinnedToBottomRef.current = false;
    if (containerRef.current) {
      lastVisibleScrollTopRef.current = containerRef.current.scrollTop;
    }
    cancelScheduledScroll();
  }, [cancelScheduledScroll]);

  const cancelPreservedScrollPosition = useCallback(() => {
    pendingPrependScrollRef.current = null;
    pendingAnchorScrollRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !scrollKey) return;
    fitTranscript(container);
    if (!positions) return;
    const position = positions.get(scrollKey);
    const anchor = position && container.querySelector<HTMLElement>(`[data-message-anchor="${CSS.escape(position.message)}"]`);
    isPinnedToBottomRef.current = true;
    if (position && anchor) {
      container.scrollTop += anchor.getBoundingClientRect().top - container.getBoundingClientRect().top - position.offset;
      lastVisibleScrollTopRef.current = container.scrollTop;
      isPinnedToBottomRef.current = false;
    }
    return () => {
      positions.delete(scrollKey);
      if (isPinnedToBottomRef.current) return;
      const top = container.getBoundingClientRect().top;
      const message = Array.from(container.querySelectorAll<HTMLElement>("[data-message-anchor]"))
        .find((node) => node.getBoundingClientRect().bottom > top);
      if (!message?.dataset["messageAnchor"]) return;
      positions.set(scrollKey, {
        message: message.dataset["messageAnchor"],
        offset: message.getBoundingClientRect().top - top,
        nextCursor: cursor.current,
      });
      if (positions.size > 50) positions.delete(positions.keys().next().value!);
    };
  }, [positions, scrollKey]);

  useLayoutEffect(() => {
    // WebKit can deliver a resumed scroll before its visibility event.
    if (!visible) {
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
      anchor = content && !isPinnedToBottomRef.current ? readingAnchor(container, content) : null;
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.deltaY) return;
      userScrolling = true;
      if (event.deltaY < 0) releaseBottomPin();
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
        releaseBottomPin();
      } else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || event.key === " ") {
        userScrolling = true;
      }
    };
    let touchY: number | null = null;
    const handleTouchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const currentY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
      if (touchY !== null && currentY !== null && currentY !== touchY) {
        userScrolling = true;
        if (currentY > touchY) releaseBottomPin();
      }
      touchY = currentY;
    };
    const handleScrollEnd = () => { userScrolling = false; };

    const updatePinnedState = () => {
      if (!isDocumentVisible()) {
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
      const isCurrentlyNearBottom = canPinToBottomRef.current && isNearBottom(container);
      if (
        animationFrameRef.current !== null &&
        !isCurrentlyNearBottom &&
        Math.abs(container.scrollTop - scheduledScrollTopRef.current) > BOTTOM_THRESHOLD_PX
      ) {
        cancelScheduledScroll();
      }
      isPinnedToBottomRef.current = isCurrentlyNearBottom;
      recordLayout();
    };

    container.addEventListener("scroll", updatePinnedState, { passive: true });
    container.addEventListener("scrollend", handleScrollEnd);
    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("keydown", handleKeyDown);
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" && content
      ? new ResizeObserver(() => {
        if (scrollKey) fitTranscript(container);
        // Correct the position before paint. Waiting for another animation
        // frame exposes earlier messages throughout a sidebar transition.
        if (isPinnedToBottomRef.current) {
          container.scrollTop = container.scrollHeight;
        } else if (anchor && clientWidth !== container.clientWidth && anchor.row.parentElement === content) {
          container.scrollTop += anchor.row.getBoundingClientRect().top
            - container.getBoundingClientRect().top - anchor.offset;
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
      container.removeEventListener("scroll", updatePinnedState);
      container.removeEventListener("scrollend", handleScrollEnd);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("keydown", handleKeyDown);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      observer?.disconnect();
    };
  }, [visible, scrollKey, cancelScheduledScroll, releaseBottomPin]);

  useLayoutEffect(() => {
    const resuming = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible) {
      return cancelScheduledScroll;
    }
    const container = containerRef.current;
    if (!container) {
      return cancelScheduledScroll;
    }
    const pendingAnchorScroll = pendingAnchorScrollRef.current;
    if (pendingAnchorScroll) {
      pendingAnchorScrollRef.current = null;
      const content = contentRef.current;
      if (content && pendingAnchorScroll.row.parentElement === content) {
        container.scrollTop += pendingAnchorScroll.row.getBoundingClientRect().top
          - container.getBoundingClientRect().top
          - pendingAnchorScroll.offset;
        lastVisibleScrollTopRef.current = container.scrollTop;
        return cancelScheduledScroll;
      }
    }
    const pendingPrependScroll = pendingPrependScrollRef.current;
    if (pendingPrependScroll) {
      pendingPrependScrollRef.current = null;
      container.scrollTop = pendingPrependScroll.scrollTop
        + container.scrollHeight
        - pendingPrependScroll.scrollHeight;
      return cancelScheduledScroll;
    }
    if (resuming && !isPinnedToBottomRef.current) {
      if (container.scrollTop !== lastVisibleScrollTopRef.current) {
        container.scrollTop = lastVisibleScrollTopRef.current;
      }
      return cancelScheduledScroll;
    }
    scrollToBottomIfPinned();
    return cancelScheduledScroll;
  }, [...dependencies, visible, scrollToBottomIfPinned, cancelScheduledScroll]);

  return {
    containerRef,
    contentRef,
    isPinnedToBottomRef,
    preserveScrollPosition,
    preserveAnchorScrollPosition,
    cancelPreservedScrollPosition,
    releaseBottomPin,
  };
}
