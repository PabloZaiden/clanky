export const NATIVE_SCROLL_TO_TOP_EVENT = "clanky:status-bar-scroll-to-top";

interface ScrollToTopTarget {
  getContainer: () => HTMLElement | null;
  scrollToTop: () => void;
}

const registeredTargets = new Set<ScrollToTopTarget>();
let listening = false;

function isContainerUnobscured(container: HTMLElement): boolean {
  if (!container.isConnected) {
    return false;
  }
  if (container.closest("[inert], [aria-hidden='true']")) {
    return false;
  }
  const style = window.getComputedStyle(container);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  const rect = container.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const right = Math.min(window.innerWidth, rect.right);
  const top = Math.max(0, rect.top);
  const bottom = Math.min(window.innerHeight, rect.bottom);
  const visibleWidth = right - left;
  const visibleHeight = bottom - top;
  if (visibleWidth < 8 || visibleHeight < 8) {
    return false;
  }
  const sampleX = left + visibleWidth * 0.5;
  const samplePoints: Array<[number, number]> = [
    [sampleX, top + visibleHeight * 0.5],
    [sampleX, top + visibleHeight * 0.25],
  ];
  for (const [x, y] of samplePoints) {
    const hit = document.elementFromPoint(x, y);
    if (hit !== null && container.contains(hit)) {
      return true;
    }
  }
  return false;
}

function selectActiveTarget(): ScrollToTopTarget | null {
  let selected: ScrollToTopTarget | null = null;
  let selectedInDialog = false;

  for (const target of registeredTargets) {
    const container = target.getContainer();
    if (!container || !isContainerUnobscured(container)) {
      continue;
    }
    const inDialog = Boolean(container.closest("[role='dialog'], [aria-modal='true']"));
    if (!selected || (inDialog && !selectedInDialog) || inDialog === selectedInDialog) {
      selected = target;
      selectedInDialog = inDialog;
    }
  }

  return selected;
}

function handleNativeScrollToTop(): void {
  if (typeof document === "undefined" || document.visibilityState === "hidden") {
    return;
  }
  selectActiveTarget()?.scrollToTop();
}

export function registerNativeScrollToTopTarget(
  getContainer: () => HTMLElement | null,
  scrollToTop: () => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const target: ScrollToTopTarget = { getContainer, scrollToTop };
  registeredTargets.add(target);
  if (!listening) {
    window.addEventListener(NATIVE_SCROLL_TO_TOP_EVENT, handleNativeScrollToTop);
    listening = true;
  }
  return () => {
    registeredTargets.delete(target);
    if (listening && registeredTargets.size === 0) {
      window.removeEventListener(NATIVE_SCROLL_TO_TOP_EVENT, handleNativeScrollToTop);
      listening = false;
    }
  };
}
