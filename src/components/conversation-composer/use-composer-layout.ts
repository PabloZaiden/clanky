import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

function lineLimit(): number {
  const { innerWidth, innerHeight } = window;
  if (window.matchMedia("(pointer: coarse)").matches) {
    return Math.min(innerWidth, innerHeight) >= 540 ? 6 : 4;
  }
  return innerWidth <= 800 ? 4 : 10;
}

export function useComposerLayout(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  message: string,
  editing: boolean,
) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLTextAreaElement>(null);

  const fit = useCallback(() => {
    const field = textareaRef.current;
    const surface = surfaceRef.current;
    const mirror = measureRef.current;
    if (!field || !surface || !mirror || !field.clientWidth) return;

    // The two flex siblings share the room left after pending cards, permissions
    // and any other footer content. Standalone composers (like Home) have no
    // reading area sibling and cap against the visible viewport instead.
    // Never collapse the live field to measure it.
    const readingArea = surface.parentElement?.querySelector(":scope > [data-chat-reading-area]");
    const available = readingArea
      ? readingArea.clientHeight + surface.offsetHeight
      : (window.visualViewport?.height ?? window.innerHeight);
    const reserved = surface.scrollHeight - field.offsetHeight;
    const line = Number.parseFloat(getComputedStyle(field).lineHeight);
    if (!Number.isFinite(line) || line <= 0) return;
    // The attachment tray may take the editor past half the pane. Prefer two
    // visible lines to scrolling after the first wrap when both still fit.
    const minimum = available - reserved >= 2 * line ? 2 : 1;
    const cap = Math.max(minimum, Math.min(lineLimit(), Math.floor((available / 2 - reserved) / line)));
    mirror.value = field.value;
    const rows = Math.round(mirror.scrollHeight / line);
    const height = Math.min(cap, Math.max(2, rows)) * line;
    if (height !== field.offsetHeight) field.style.height = `${height}px`;

    if (rows <= cap) return;
    const caret = field.selectionDirection === "backward" ? field.selectionStart : field.selectionEnd;
    if (caret !== field.value.length) mirror.value = field.value.slice(0, caret);
    const bottom = mirror.scrollHeight;
    if (bottom > field.scrollTop + height) field.scrollTop = bottom - height;
    else if (bottom - line < field.scrollTop) field.scrollTop = bottom - line;
  }, [textareaRef]);

  useLayoutEffect(fit, [fit, message, editing]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!editing || !surface) return;
    const readingArea = surface.parentElement?.querySelector(":scope > [data-chat-reading-area]");
    // Fitting the field resizes both observed siblings. Write outside observer delivery.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(surface, { box: "border-box" });
    if (readingArea) observer.observe(readingArea);
    const viewport = window.visualViewport;
    window.addEventListener("resize", fit);
    viewport?.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", fit);
      viewport?.removeEventListener("resize", fit);
    };
  }, [editing, fit]);

  return { surfaceRef, measureRef };
}
