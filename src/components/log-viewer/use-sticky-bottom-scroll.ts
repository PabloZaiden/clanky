import { useCallback, useLayoutEffect, useRef, type DependencyList } from "react";
import { isDocumentVisible, useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { isEditableShortcutTarget } from "../app-shell/shell-shortcuts";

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

export function useStickyBottomScroll(dependencies: DependencyList, chatId?: string) {
  const visible = useDocumentVisibility();
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const wasVisibleRef = useRef(visible);
  const lastVisibleScrollTopRef = useRef(0);
  const pendingPrependScrollRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const preserveScrollPosition = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    pendingPrependScrollRef.current = {
      scrollHeight: container.scrollHeight,
      scrollTop: container.scrollTop,
    };
  }, []);

  const releaseBottomPin = useCallback(() => {
    isPinnedToBottomRef.current = false;
    if (containerRef.current) {
      lastVisibleScrollTopRef.current = containerRef.current.scrollTop;
    }
  }, []);

  const cancelPreservedScrollPosition = useCallback(() => {
    pendingPrependScrollRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !chatId) return;
    fitTranscript(container);
    const followLatest = () => {
      isPinnedToBottomRef.current = true;
      container.scrollTop = container.scrollHeight;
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
  }, [chatId]);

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
    const startScrollingUp = () => {
      if (container.scrollHeight > container.clientHeight) releaseBottomPin();
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.deltaY) return;
      userScrolling = true;
      if (event.deltaY < 0) startScrollingUp();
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
        startScrollingUp();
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
        if (currentY > touchY) startScrollingUp();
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
      // Only allow for fractional scrollTop rounding, not the start of a swipe.
      isPinnedToBottomRef.current = container.scrollHeight - container.clientHeight - container.scrollTop <= 1;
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
        if (chatId) fitTranscript(container);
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
  }, [visible, chatId, releaseBottomPin]);

  useLayoutEffect(() => {
    const resuming = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible || !isDocumentVisible()) return;
    const container = containerRef.current;
    if (!container) return;
    const pendingPrependScroll = pendingPrependScrollRef.current;
    if (pendingPrependScroll) {
      pendingPrependScrollRef.current = null;
      container.scrollTop = pendingPrependScroll.scrollTop
        + container.scrollHeight
        - pendingPrependScroll.scrollHeight;
    } else if (isPinnedToBottomRef.current) {
      container.scrollTop = container.scrollHeight;
    } else if (resuming && container.scrollTop !== lastVisibleScrollTopRef.current) {
      container.scrollTop = lastVisibleScrollTopRef.current;
    }
  }, [...dependencies, visible]);

  return {
    containerRef,
    contentRef,
    preserveScrollPosition,
    cancelPreservedScrollPosition,
    releaseBottomPin,
  };
}
