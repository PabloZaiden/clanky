import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DataList, type DataListVariant } from "@pablozaiden/webapp/web";
import { useDocumentVisibility } from "../../hooks/useDocumentVisibility";

const LIST_FLIP_DURATION_MS = 240;
const LIST_ENTER_DURATION_MS = 220;
const LIST_ENTER_STAGGER_MS = 30;
const LIST_ENTER_MAX_DELAY_MS = 120;
const MAX_ANIMATED_ENTER_ROWS = 8;
const MAX_FLIP_DISTANCE_PX = 640;
const MOTION_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const SECTION_COLLAPSE_MS = 240;

interface SmoothListContextValue {
  notifyCommit: () => void;
}

const SmoothListContext = createContext<SmoothListContextValue | null>(null);

export function useSmoothListCommit(): void {
  const context = useContext(SmoothListContext);
  useLayoutEffect(() => {
    context?.notifyCommit();
  });
}

export function useIsInsideSmoothList(): boolean {
  return useContext(SmoothListContext) !== null;
}

function getCurrentTranslateY(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") return 0;
  const matrix = new DOMMatrixReadOnly(transform);
  return Number.isFinite(matrix.m42) ? matrix.m42 : 0;
}

function isExitingRow(element: HTMLElement): boolean {
  return element.dataset["wappMotion"] === "exit" || element.classList.contains("wapp-motion-exit");
}

function cancelSmoothAnimations(element: HTMLElement): void {
  for (const animation of element.getAnimations()) {
    if (animation.id === "clanky-list-flip" || animation.id === "clanky-list-enter") {
      animation.cancel();
    }
  }
}

export function SmoothDataList({
  children,
  empty,
  variant = "divided",
  className = "",
}: {
  children?: ReactNode;
  empty?: ReactNode;
  variant?: DataListVariant;
  className?: string;
}) {
  const visible = useDocumentVisibility();
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const containerRef = useRef<HTMLDivElement>(null);
  const previousTopsRef = useRef<Map<HTMLElement, number>>(new Map());
  const mountedOnceRef = useRef(false);
  const flushedThisTickRef = useRef(false);
  const activeAnimationsRef = useRef<Set<Animation>>(new Set());

  const cancelAllActive = useCallback(() => {
    for (const animation of activeAnimationsRef.current) {
      animation.cancel();
    }
    activeAnimationsRef.current.clear();
  }, []);

  useEffect(() => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (): void => {
      if (reducedMotion.matches) cancelAllActive();
    };
    reducedMotion.addEventListener("change", onChange);
    return () => {
      reducedMotion.removeEventListener("change", onChange);
      cancelAllActive();
    };
  }, [cancelAllActive]);

  const flushFlip = useCallback(() => {
    const container = containerRef.current;
    const listElement = container?.firstElementChild;
    if (!container || !(listElement instanceof HTMLElement)) {
      return;
    }

    const presentRows = Array.from(listElement.children).filter(
      (child): child is HTMLElement => child instanceof HTMLElement && !isExitingRow(child),
    );

    if (!visibleRef.current) {
      return;
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const shouldAnimate = mountedOnceRef.current && !reducedMotion;

    // Reconstruct each row's previous visual top from its stored layout top plus any active FLIP offset.
    const previousTops = previousTopsRef.current;
    const visualTops = new Map<HTMLElement, number>();
    for (const row of presentRows) {
      const priorLayoutTop = previousTops.get(row);
      if (shouldAnimate && priorLayoutTop !== undefined) {
        const runningFlip = row.getAnimations().some((animation) => animation.id === "clanky-list-flip");
        if (runningFlip) {
          visualTops.set(row, priorLayoutTop + getCurrentTranslateY(row));
        }
      }
      cancelSmoothAnimations(row);
    }

    const containerTop = listElement.getBoundingClientRect().top;
    const nextTops = new Map<HTMLElement, number>();
    const newlyInserted: HTMLElement[] = [];

    for (const row of presentRows) {
      const rect = row.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) continue;
      const nextTop = rect.top - containerTop;
      nextTops.set(row, nextTop);

      if (!shouldAnimate) continue;

      const priorTop = visualTops.get(row) ?? previousTops.get(row);
      if (priorTop === undefined) {
        newlyInserted.push(row);
        continue;
      }

      const deltaY = priorTop - nextTop;
      if (Math.abs(deltaY) < 1 || Math.abs(deltaY) > MAX_FLIP_DISTANCE_PX) {
        continue;
      }

      const animation = row.animate(
        [
          { transform: `translate3d(0, ${deltaY}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        {
          id: "clanky-list-flip",
          duration: LIST_FLIP_DURATION_MS,
          easing: MOTION_EASE,
        },
      );
      activeAnimationsRef.current.add(animation);
      animation.onfinish = () => activeAnimationsRef.current.delete(animation);
      animation.oncancel = () => activeAnimationsRef.current.delete(animation);
    }

    if (shouldAnimate && newlyInserted.length > 0 && newlyInserted.length <= MAX_ANIMATED_ENTER_ROWS) {
      newlyInserted.forEach((row, index) => {
        const animation = row.animate(
          [
            { opacity: 0, transform: "translateY(6px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          {
            id: "clanky-list-enter",
            duration: LIST_ENTER_DURATION_MS,
            delay: Math.min(index * LIST_ENTER_STAGGER_MS, LIST_ENTER_MAX_DELAY_MS),
            easing: MOTION_EASE,
            fill: "backwards",
          },
        );
        activeAnimationsRef.current.add(animation);
        animation.onfinish = () => activeAnimationsRef.current.delete(animation);
        animation.oncancel = () => activeAnimationsRef.current.delete(animation);
      });
    }

    previousTopsRef.current = nextTops;
    mountedOnceRef.current = true;
  }, []);

  const notifyCommit = useCallback(() => {
    if (flushedThisTickRef.current) return;
    flushedThisTickRef.current = true;
    flushFlip();
    queueMicrotask(() => {
      flushedThisTickRef.current = false;
    });
  }, [flushFlip]);

  useLayoutEffect(() => {
    notifyCommit();
  }, [children, visible, notifyCommit]);

  useEffect(() => {
    const listElement = containerRef.current?.firstElementChild;
    if (!(listElement instanceof HTMLElement)) {
      return;
    }
    const observer = new MutationObserver(() => {
      notifyCommit();
    });
    observer.observe(listElement, { childList: true });
    return () => observer.disconnect();
  }, [notifyCommit]);

  const contextValue = useMemo<SmoothListContextValue>(() => ({ notifyCommit }), [notifyCommit]);

  return (
    <SmoothListContext.Provider value={contextValue}>
      <div ref={containerRef} className={className ? `clanky-smooth-list ${className}` : "clanky-smooth-list"}>
        <DataList variant={variant} empty={empty}>
          {children}
        </DataList>
      </div>
    </SmoothListContext.Provider>
  );
}

export function SmoothSectionPresence({
  show,
  children,
  onPresenceChange,
}: {
  show: boolean;
  children: ReactNode;
  onPresenceChange?: (rendered: boolean) => void;
}) {
  const visible = useDocumentVisibility();
  const [rendered, setRendered] = useState(show);
  const [expanded, setExpanded] = useState(show);
  const [settled, setSettled] = useState(show);
  const lastChildrenRef = useRef<ReactNode>(show ? children : null);
  if (show) {
    lastChildrenRef.current = children;
  }

  useEffect(() => {
    onPresenceChange?.(rendered);
  }, [onPresenceChange, rendered]);

  useEffect(() => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (show) {
      setRendered(true);
      if (!visible || reducedMotion) {
        setExpanded(true);
        setSettled(true);
        return;
      }
      // Defer expanding one animation frame so freshly mounted sections transition from 0fr -> 1fr.
      let innerFrame = 0;
      let settleTimer = 0;
      const outerFrame = window.requestAnimationFrame(() => {
        innerFrame = window.requestAnimationFrame(() => {
          setExpanded(true);
          settleTimer = window.setTimeout(() => setSettled(true), SECTION_COLLAPSE_MS);
        });
      });
      return () => {
        window.cancelAnimationFrame(outerFrame);
        if (innerFrame) window.cancelAnimationFrame(innerFrame);
        if (settleTimer) window.clearTimeout(settleTimer);
      };
    }

    if (!rendered) {
      return;
    }
    setSettled(false);
    if (!visible || reducedMotion) {
      setExpanded(false);
      setRendered(false);
      return;
    }
    setExpanded(false);
    const timer = window.setTimeout(() => setRendered(false), SECTION_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [rendered, show, visible]);

  if (!rendered) {
    return null;
  }

  return (
    <div
      className="clanky-section-presence"
      data-open={expanded ? "true" : "false"}
      data-settled={settled ? "true" : "false"}
      aria-hidden={!show || undefined}
      inert={!show || undefined}
    >
      <div className="clanky-section-presence-inner">
        {show ? children : lastChildrenRef.current}
      </div>
    </div>
  );
}
