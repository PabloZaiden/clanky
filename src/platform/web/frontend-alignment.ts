import { isDemoControllerEndpoint } from "@/client-sdk/demo/storage";

export const FRONTEND_ALIGNMENT_READY_ATTRIBUTE = "data-clanky-frontend-alignment-ready";
export const FRONTEND_ALIGNMENT_READY_EVENT = "clanky:frontend-alignment-ready";

export interface ClankyFrontendAlignmentBridge {
  /** Inform the native shell of the active controller endpoint (or null when none / demo). */
  setEndpoint(endpoint: string | null): void | Promise<void>;
  /** Query whether a controller-aligned frontend package is staged and awaiting activation. */
  isReady?: () => boolean | Promise<boolean>;
  /** Optional native activation trigger; defaults to reloading the current document. */
  activate?: () => void | Promise<void>;
}

declare global {
  interface Window {
    clankyFrontendAlignment?: ClankyFrontendAlignmentBridge;
    clankySetFrontendAlignmentReady?: (ready: boolean) => void;
  }
}

let initialized = false;
let pendingAlignmentReady = false;
let lastReportedEndpoint: string | null | undefined = undefined;
const listeners = new Set<() => void>();

export function subscribeFrontendAlignment(listener: () => void): () => void {
  initializeFrontendAlignment();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setFrontendAlignmentReady(ready: boolean): void {
  pendingAlignmentReady = Boolean(ready);
  if (typeof document === "undefined") return;
  if (pendingAlignmentReady) {
    document.documentElement.setAttribute(FRONTEND_ALIGNMENT_READY_ATTRIBUTE, "true");
  } else {
    document.documentElement.removeAttribute(FRONTEND_ALIGNMENT_READY_ATTRIBUTE);
  }
  for (const listener of listeners) listener();
}

export function hasPendingFrontendAlignment(): boolean {
  if (pendingAlignmentReady) return true;
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute(FRONTEND_ALIGNMENT_READY_ATTRIBUTE) === "true";
}

export function initializeFrontendAlignment(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  if (document.documentElement.getAttribute(FRONTEND_ALIGNMENT_READY_ATTRIBUTE) === "true") {
    pendingAlignmentReady = true;
  }

  window.clankySetFrontendAlignmentReady = setFrontendAlignmentReady;
  window.addEventListener(FRONTEND_ALIGNMENT_READY_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<{ ready?: unknown }>).detail;
    if (detail && typeof detail.ready === "boolean") {
      setFrontendAlignmentReady(detail.ready);
    }
  });

  const bridge = window.clankyFrontendAlignment;
  if (bridge?.isReady) {
    void Promise.resolve(bridge.isReady())
      .then(ready => {
        if (typeof ready === "boolean") setFrontendAlignmentReady(ready);
      })
      .catch(() => {
        // Ignore bridge query failures so frontend alignment stays silent.
      });
  }
}

export function reportFrontendAlignmentEndpoint(
  endpoint: string | undefined,
  options?: { demo?: boolean },
): void {
  if (typeof window === "undefined") return;
  initializeFrontendAlignment();
  const bridge = window.clankyFrontendAlignment;
  if (!bridge) return;

  const target = !options?.demo && endpoint && !isDemoControllerEndpoint(endpoint)
    ? endpoint
    : null;
  if (target === lastReportedEndpoint) return;
  lastReportedEndpoint = target;

  void Promise.resolve(bridge.setEndpoint(target)).catch(() => {
    // Frontend alignment is silent and must not disrupt the active session.
  });
}

export function activatePendingFrontendAlignment(options?: { navigateHome?: boolean }): boolean {
  if (typeof window === "undefined" || !hasPendingFrontendAlignment()) {
    return false;
  }
  if (options?.navigateHome && window.location.hash) {
    const homeUrl = new URL(window.location.href);
    homeUrl.hash = "";
    window.history.replaceState(null, "", homeUrl.href);
  }
  const bridge = window.clankyFrontendAlignment;
  if (bridge?.activate) {
    void Promise.resolve(bridge.activate()).catch(() => {
      window.location.reload();
    });
  } else {
    window.location.reload();
  }
  return true;
}
