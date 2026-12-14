/**
 * One tab-wide owner for Live, recording/transcription, and Piper playback.
 */

import { useSyncExternalStore } from "react";

type AudioKind = "live" | "talk" | "piper";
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
    requestInFlight = true;
    try {
      void navigator.wakeLock.request("screen").then(
        (acquired) => {
          requestInFlight = false;
          if (released || owner?.token !== token) {
            void acquired.release().catch(() => {});
            return;
          }
          sentinel = acquired;
          acquired.addEventListener("release", () => {
            if (sentinel === acquired) sentinel = null;
          }, { once: true });
        },
        () => {
          requestInFlight = false;
        },
      );
    } catch {
      requestInFlight = false;
    }
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") requestLock();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  requestLock();

  return () => {
    released = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    releaseSentinel();
  };
}

export function acquireVoiceAudio(kind: AudioKind, stop?: () => void): () => void {
  if (kind === "live" && owner?.kind === "piper") owner.stop?.();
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

export function useLiveVoiceBusy(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => owner?.kind === "live",
    () => false,
  );
}
