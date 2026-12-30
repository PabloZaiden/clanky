/**
 * One tab-wide owner for Live, recording/transcription, and local speech playback.
 */

import { useSyncExternalStore } from "react";

type AudioKind = "live" | "talk" | "speech";
interface AudioOwner { kind: AudioKind; token: symbol; stop?: () => void }
let owner: AudioOwner | null = null;
const listeners = new Set<() => void>();
function emit(): void { for (const listener of listeners) listener(); }

function acquireScreenWakeLock(token: symbol): () => void {
  if (typeof navigator === "undefined" || typeof document === "undefined" || !navigator.wakeLock?.request) {
    return () => {};
  }
  let released = false;
  let sentinel: WakeLockSentinel | null = null;
  let requestInFlight = false;
  let retryOnSettle = false;

  const releaseSentinel = (): void => {
    const current = sentinel;
    sentinel = null;
    if (current && !current.released) {
      void current.release().catch(() => {});
    }
  };

  const requestLock = (): void => {
    if (released || owner?.token !== token || requestInFlight || (sentinel && !sentinel.released)) return;
    if (document.visibilityState !== "visible") return;
    retryOnSettle = false;
    requestInFlight = true;
    try {
      void navigator.wakeLock.request("screen").then(
        (acquired) => {
          requestInFlight = false;
          if (released || owner?.token !== token) {
            retryOnSettle = false;
            void acquired.release().catch(() => {});
            return;
          }
          if (acquired.released) {
            if (retryOnSettle) {
              retryOnSettle = false;
              requestLock();
            }
            return;
          }
          retryOnSettle = false;
          sentinel = acquired;
          acquired.addEventListener("release", () => {
            if (sentinel === acquired) sentinel = null;
          }, { once: true });
        },
        () => {
          requestInFlight = false;
          if (retryOnSettle) {
            retryOnSettle = false;
            requestLock();
          }
        },
      );
    } catch {
      requestInFlight = false;
      retryOnSettle = false;
    }
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState !== "visible") return;
    if (requestInFlight) {
      retryOnSettle = true;
      return;
    }
    requestLock();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  requestLock();

  return () => {
    released = true;
    retryOnSettle = false;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    releaseSentinel();
  };
}

export function acquireVoiceAudio(kind: AudioKind, stop?: () => void): () => void {
  if (kind === "live" && owner?.kind === "speech") owner.stop?.();
  if (owner) {
    throw new Error(owner.kind === "live"
      ? "End Live voice before starting Talk or read aloud."
      : owner.kind === "talk" ? "Finish or cancel Talk before starting Live voice."
        : "Another audio operation is still active.");
  }
  const token = Symbol(kind);
  owner = { kind, token, stop };
  const releaseWakeLock = kind === "live" || kind === "talk" ? acquireScreenWakeLock(token) : () => {};
  emit();
  return () => {
    if (owner?.token !== token) return;
    owner = null;
    releaseWakeLock();
    emit();
  };
}

export function useVoiceAudioOwner(): AudioKind | undefined {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => owner?.kind,
    () => undefined,
  );
}

export function useLiveVoiceBusy(): boolean {
  return useVoiceAudioOwner() === "live";
}
