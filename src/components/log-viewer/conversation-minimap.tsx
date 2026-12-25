import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TranscriptMessage } from "@/shared";
import { formatTime } from "./utils";

const MIN_TURNS_FOR_MINIMAP = 3;
const MIN_SHELL_WIDTH_PX = 640;
const MIN_CONTAINER_HEIGHT_PX = 240;
const MIN_OVERFLOW_PX = 120;
const PREVIEW_MAX_CHARS = 120;

interface MinimapTurn {
  id: string;
  index: number;
  preview: string;
  timestamp: string;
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
  containerRef,
  contentRef,
  onBeforeJump,
}: {
  messages: TranscriptMessage[];
  containerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  onBeforeJump: () => void;
}) {
  const turns = useMemo<MinimapTurn[]>(() => {
    const userMessages = messages
      .filter((message) => message.role === "user")
      .slice()
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    return userMessages.map((message, index) => ({
      id: message.id,
      index: index + 1,
      preview: summarizeTurnPreview(message),
      timestamp: message.timestamp,
    }));
  }, [messages]);

  const [visible, setVisible] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [hoveredTurn, setHoveredTurn] = useState<{ turn: MinimapTurn; top: number } | null>(null);
  const railRef = useRef<HTMLElement>(null);

  const computeActiveTurn = useCallback((): void => {
    const container = containerRef.current;
    if (!container || turns.length === 0) {
      return;
    }

    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24;
    if (nearBottom) {
      setActiveTurnId(turns[turns.length - 1]?.id ?? null);
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const referenceY = containerRect.top + Math.min(120, containerRect.height * 0.25);

    let nextActiveId = turns[0]!.id;
    for (const turn of turns) {
      const anchor = container.querySelector<HTMLElement>(
        `[data-message-anchor="${CSS.escape(turn.id)}"]`,
      );
      if (!anchor) {
        continue;
      }
      if (anchor.getBoundingClientRect().top <= referenceY) {
        nextActiveId = turn.id;
      } else {
        break;
      }
    }
    setActiveTurnId(nextActiveId);
  }, [containerRef, turns]);

  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || turns.length < MIN_TURNS_FOR_MINIMAP) {
      setVisible(false);
      return;
    }

    let frame = 0;
    const shell = container.parentElement;
    const updateMetrics = () => {
      const shellWidth = shell?.clientWidth ?? container.clientWidth;
      const shouldShow = shellWidth >= MIN_SHELL_WIDTH_PX
        && container.clientHeight >= MIN_CONTAINER_HEIGHT_PX
        && container.scrollHeight > container.clientHeight + MIN_OVERFLOW_PX;
      setVisible(shouldShow);
      if (shouldShow) {
        computeActiveTurn();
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

  const handleSelectTurn = useCallback((turnId: string) => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const anchor = container.querySelector<HTMLElement>(
      `[data-message-anchor="${CSS.escape(turnId)}"]`,
    );
    if (!anchor) {
      return;
    }

    onBeforeJump();
    setActiveTurnId(turnId);

    const containerRect = container.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const targetScrollTop = Math.max(0, container.scrollTop + anchorRect.top - containerRect.top - 12);
    const prefersReducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    container.scrollTo({
      top: targetScrollTop,
      behavior: prefersReducedMotion ? "auto" : "smooth",
    });
  }, [containerRef, onBeforeJump]);

  const handleTickHover = useCallback((turn: MinimapTurn, element: HTMLButtonElement) => {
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

  if (!visible || turns.length < MIN_TURNS_FOR_MINIMAP) {
    return null;
  }

  const dense = turns.length > 30;

  return (
    <nav
      ref={railRef}
      aria-label="Conversation turns"
      data-testid="conversation-minimap"
      className="clanky-minimap"
      onMouseLeave={() => setHoveredTurn(null)}
    >
      <div className="clanky-minimap-track hide-scrollbar">
        {turns.map((turn) => {
          const isActive = turn.id === activeTurnId;
          return (
            <button
              key={turn.id}
              type="button"
              className={`clanky-minimap-tick ${dense ? "clanky-minimap-tick-dense" : ""} ${isActive ? "is-active" : ""}`.trim()}
              aria-label={`Jump to turn ${turn.index}: ${turn.preview}`}
              aria-current={isActive ? "location" : undefined}
              data-minimap-turn-id={turn.id}
              onClick={() => handleSelectTurn(turn.id)}
              onMouseEnter={(event) => handleTickHover(turn, event.currentTarget)}
              onFocus={(event) => handleTickHover(turn, event.currentTarget)}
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
            <span>{formatTime(hoveredTurn.turn.timestamp, false)}</span>
          </div>
          <p className="clanky-minimap-tooltip-preview">
            {hoveredTurn.turn.preview}
          </p>
        </div>
      )}
    </nav>
  );
});
