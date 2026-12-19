/**
 * App-shell-owned Live media, lifecycle and revisioned originating UI context.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { LiveVoiceCallState, LiveVoiceMode } from "@/shared";
import type { ControlClientContext } from "@/shared/control-interactions";
import { apiRequest } from "../lib/api-client";
import { INITIAL_CAMERA_STATE, LiveVoiceBrowser } from "../lib/live-voice-browser";
import { acquireVoiceAudio } from "../lib/voice-audio-ownership";
import { getClankyClientId } from "../lib/clanky-client-id";
import { useRealtime } from "@pablozaiden/webapp/web";
import type { LiveVoiceActivityEvent, LiveVoiceSnapshotRequestEvent } from "@/shared/live-voice";

interface LiveVoiceUiState {
  mode: LiveVoiceMode;
  chatId: string | null;
  chatName: string | null;
  status: "idle" | "connecting" | "active" | "closing";
  restarting: boolean;
  muted: boolean;
  speaking: boolean;
  processing: boolean;
  paused: boolean;
  playbackBlocked: boolean;
  intention: string | null;
  videoSupported: boolean;
  cameraActive: boolean;
  cameraSwitching: boolean;
  cameraStream: MediaStream | null;
  cameraLabel: string | null;
  canSwitchCamera: boolean;
  cameraMirrored: boolean;
  cameraPreviewMinimized: boolean;
}
const INITIAL_STATE: LiveVoiceUiState = {
  mode: "global", chatId: null, chatName: null,
  status: "idle", restarting: false, muted: false, speaking: false, processing: false, paused: false, playbackBlocked: false, intention: null,
  videoSupported: INITIAL_CAMERA_STATE.supported,
  cameraActive: INITIAL_CAMERA_STATE.active,
  cameraSwitching: INITIAL_CAMERA_STATE.switching,
  cameraStream: INITIAL_CAMERA_STATE.stream,
  cameraLabel: INITIAL_CAMERA_STATE.label,
  canSwitchCamera: INITIAL_CAMERA_STATE.canSwitch,
  cameraMirrored: INITIAL_CAMERA_STATE.mirrored,
  cameraPreviewMinimized: false,
};
interface BrowserCall {
  browser: LiveVoiceBrowser;
  controller: AbortController;
  activityGeneration: number;
  desiredCameraActive: boolean;
  acknowledgedCameraActive: boolean;
  cameraSyncInFlight: boolean;
  cameraSyncRetryTimer?: ReturnType<typeof setTimeout>;
  timer?: ReturnType<typeof setTimeout>;
  ending?: Promise<void>;
  starting?: Promise<void>;
  releaseAudio: () => void;
  heartbeat?: () => Promise<void>;
  failed?: string;
}
export interface UseLiveVoiceResult extends LiveVoiceUiState {
  available: boolean;
  busy: boolean;
  callId: string | null;
  start: () => Promise<void>;
  startNewConversation: () => Promise<void>;
  end: () => Promise<void>;
  toggleMute: () => void;
  toggleCamera: () => Promise<void>;
  switchCamera: () => Promise<void>;
  toggleCameraPreviewMinimized: () => void;
  playAudio: () => Promise<void>;
  getContext: () => ControlClientContext;
}

export function useLiveVoice(options: { enabled: boolean; route: WebAppRoute }): UseLiveVoiceResult {
  const toast = useToast();
  const [state, setState] = useState<LiveVoiceUiState>(INITIAL_STATE);
  const [callId, setCallId] = useState<string | null>(null);
  const active = useRef<BrowserCall | null>(null);
  const mounted = useRef(true);
  const endRef = useRef<() => Promise<void>>(async () => {});
  const context = useRef<ControlClientContext>({ revision: 0, route: { view: "home" } });
  const safeRoute = Object.fromEntries(Object.entries(options.route).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const routeJson = JSON.stringify(safeRoute);
  const currentRouteJson = JSON.stringify(context.current.route);
  if (currentRouteJson !== routeJson) {
    context.current = { revision: context.current.revision + 1, route: safeRoute };
  }
  const getContext = useCallback((): ControlClientContext => {
    const { revision, ...previous } = context.current;
    const next = {
      route: context.current.route,
    };
    if (JSON.stringify(previous) !== JSON.stringify(next)) context.current = { revision: revision + 1, ...next };
    return context.current;
  }, []);

  const end = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call) return;
    if (call.ending) return await call.ending;
    call.controller.abort();
    clearTimeout(call.timer);
    clearTimeout(call.cameraSyncRetryTimer);
    call.cameraSyncRetryTimer = undefined;
    if (mounted.current) setState((current) => ({ ...current, status: "closing", speaking: false, paused: false, intention: null }));
    call.ending = (async () => {
      let failure = call.failed;
      try {
        await call.browser.releaseMicrophone();
        try { await call.starting; }
        catch (error) {
          if (!(error instanceof Error && error.name === "AbortError")) failure ??= String(error);
        }
        if (call.browser.callId) {
          const result = await apiRequest<LiveVoiceCallState>(
            `/api/voice/live/${encodeURIComponent(call.browser.callId)}/close`,
            { method: "POST", keepalive: true, signal: AbortSignal.timeout(15_000),
              body: JSON.stringify({ clientId: getClankyClientId() }),
              headers: { "Content-Type": "application/json" }, action: "End Live voice" },
          );
          failure ??= result.error ?? undefined;
        }
      } catch (error) { failure ??= String(error); }
      finally {
        try { await call.browser.dispose(); } catch (error) { failure ??= String(error); }
        call.releaseAudio();
        if (active.current === call) {
          active.current = null;
          if (mounted.current) { setState(INITIAL_STATE); setCallId(null); }
        }
        if (failure && mounted.current) toast.error(failure);
      }
    })();
    return await call.ending;
  }, [toast]);
  endRef.current = end;

  const syncCameraActive = useCallback((call: BrowserCall): void => {
    if (call.ending || call.starting || active.current !== call || !call.browser.callId) return;
    if (call.cameraSyncInFlight) return;
    clearTimeout(call.cameraSyncRetryTimer);
    call.cameraSyncRetryTimer = undefined;
    if (call.acknowledgedCameraActive === call.desiredCameraActive) return;
    call.cameraSyncInFlight = true;
    void (async () => {
      try {
        while (
          !call.ending
          && !call.starting
          && active.current === call
          && call.browser.callId
          && call.acknowledgedCameraActive !== call.desiredCameraActive
        ) {
          const targetCallId = call.browser.callId;
          const targetActive = call.desiredCameraActive;
          try {
            await apiRequest<LiveVoiceCallState>(
              `/api/voice/live/${encodeURIComponent(targetCallId)}/camera`,
              {
                method: "POST",
                signal: AbortSignal.any([call.controller.signal, AbortSignal.timeout(5_000)]),
                body: JSON.stringify({ clientId: getClankyClientId(), active: targetActive }),
                headers: { "Content-Type": "application/json" },
                action: "Update Live camera state",
              },
            );
            if (call.browser.callId === targetCallId) {
              call.acknowledgedCameraActive = targetActive;
            }
          } catch {
            break;
          }
        }
      } finally {
        call.cameraSyncInFlight = false;
        if (
          !call.ending
          && !call.starting
          && active.current === call
          && call.browser.callId
          && call.acknowledgedCameraActive !== call.desiredCameraActive
        ) {
          call.cameraSyncRetryTimer = setTimeout(() => {
            call.cameraSyncRetryTimer = undefined;
            syncCameraActive(call);
          }, 1_500);
        }
      }
    })();
  }, []);

  const start = useCallback(async (): Promise<void> => {
    if (!options.enabled || active.current) return;
    let releaseAudio: (() => void) | undefined;
    try {
      releaseAudio = acquireVoiceAudio("live");
      let call!: BrowserCall;
      const browser = new LiveVoiceBrowser({
        speaking: (speaking) => { if (mounted.current) setState((current) => ({ ...current, speaking })); },
        paused: (paused) => {
          if (active.current !== call || call.ending) return;
          call.activityGeneration += 1;
          if (mounted.current) setState((current) => ({ ...current, paused }));
        },
        playbackBlocked: (playbackBlocked) => { if (mounted.current) setState((current) => ({ ...current, playbackBlocked })); },
        camera: (camera) => {
          if (active.current !== call) return;
          if (mounted.current) {
            setState((current) => ({
              ...current,
              videoSupported: camera.supported,
              cameraActive: camera.active,
              cameraSwitching: camera.switching,
              cameraStream: camera.stream,
              cameraLabel: camera.label,
              canSwitchCamera: camera.canSwitch,
              cameraMirrored: camera.mirrored,
              cameraPreviewMinimized: camera.active ? current.cameraPreviewMinimized : false,
            }));
          }
          call.desiredCameraActive = camera.active;
          if (browser.callId && !call.starting && !call.ending && call.acknowledgedCameraActive !== camera.active) {
            syncCameraActive(call);
          }
        },
        cameraError: (message) => {
          if (active.current === call && !call.ending && mounted.current) toast.error(message);
        },
        failure: (message) => { if (active.current) active.current.failed = message; void endRef.current(); },
        closed: () => { void endRef.current(); },
      });
      call = {
        browser,
        controller: new AbortController(),
        activityGeneration: 0,
        desiredCameraActive: false,
        acknowledgedCameraActive: false,
        cameraSyncInFlight: false,
        releaseAudio,
      };
      active.current = call;
      setState({ ...INITIAL_STATE, status: "connecting" });
      call.starting = browser.connect(getContext, call.controller.signal);
      try { await call.starting; }
      catch (error) {
        if (!call.controller.signal.aborted) call.failed = String(error);
        call.starting = undefined;
        await endRef.current();
        return;
      }
      call.starting = undefined;
      if (active.current !== call || call.ending || !mounted.current) return;
      setCallId(browser.callId!);
      setState((current) => ({
        ...current,
        status: "active",
        mode: browser.callState?.mode ?? "global",
        chatId: browser.callState?.chatId ?? null,
        chatName: browser.callState?.chatName ?? null,
        paused: call.activityGeneration === 0 ? (browser.callState?.paused ?? false) : current.paused,
      }));
      let heartbeatInFlight = false;
      let heartbeatDirty = false;
      call.heartbeat = async (): Promise<void> => {
        if (call.ending || call.starting || active.current !== call) return;
        if (heartbeatInFlight) { heartbeatDirty = true; return; }
        clearTimeout(call.timer);
        heartbeatInFlight = true;
        const heartbeatCallId = browser.callId!;
        try {
          do {
            heartbeatDirty = false;
            const activityGeneration = call.activityGeneration;
            const result = await apiRequest<LiveVoiceCallState>(
              `/api/voice/live/${encodeURIComponent(heartbeatCallId)}/heartbeat`,
              { method: "POST", signal: AbortSignal.any([call.controller.signal, AbortSignal.timeout(5_000)]),
                body: JSON.stringify({ clientId: getClankyClientId(), context: getContext() }),
                headers: { "Content-Type": "application/json" }, action: "Check Live voice" },
            );
            if (call.ending || call.starting || active.current !== call || browser.callId !== heartbeatCallId) return;
            if (call.activityGeneration === activityGeneration) {
              setState((current) => ({
                ...current,
                mode: result.mode,
                chatId: result.chatId,
                chatName: result.chatName,
                processing: result.processing,
                paused: result.paused,
                intention: result.intention,
              }));
            } else {
              setState((current) => ({
                ...current,
                mode: result.mode,
                chatId: result.chatId,
                chatName: result.chatName,
              }));
            }
            if (["closed", "failed"].includes(result.status)) {
              call.failed = result.error ?? undefined;
              await endRef.current();
              return;
            }
            if (call.acknowledgedCameraActive !== call.desiredCameraActive) {
              syncCameraActive(call);
            }
          } while (heartbeatDirty);
        } catch (error) {
          if (!call.controller.signal.aborted && !call.starting && browser.callId === heartbeatCallId) {
            call.failed = String(error); await endRef.current();
          }
        } finally {
          heartbeatInFlight = false;
          if (!call.ending && !call.starting && active.current === call) call.timer = setTimeout(() => void call.heartbeat?.(), 10_000);
        }
      };
      await call.heartbeat();
    } catch (error) {
      releaseAudio?.();
      toast.error(String(error));
    }
  }, [options.enabled, getContext, syncCameraActive, toast]);

  const startNewConversation = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending || !call.browser.callId) return;
    clearTimeout(call.timer);
    clearTimeout(call.cameraSyncRetryTimer);
    call.cameraSyncRetryTimer = undefined;
    setCallId(null);
    setState((current) => ({ ...current, restarting: true, processing: false, paused: false, intention: null }));
    call.starting = call.browser.startNewConversation(getContext, call.controller.signal);
    try { await call.starting; }
    catch (error) {
      if (!call.controller.signal.aborted) call.failed = String(error);
      call.starting = undefined;
      await endRef.current();
      return;
    }
    call.starting = undefined;
    if (active.current !== call || call.ending || !mounted.current) return;
    setCallId(call.browser.callId!);
    call.acknowledgedCameraActive = false;
    setState((current) => ({ ...current, restarting: false, paused: call.browser.callState?.paused ?? false }));
    if (call.desiredCameraActive) syncCameraActive(call);
    await call.heartbeat?.();
  }, [getContext, syncCameraActive]);

  useEffect(() => { void active.current?.heartbeat?.(); }, [routeJson]);
  useEffect(() => {
    mounted.current = true;
    const pagehide = (): void => { void endRef.current(); };
    window.addEventListener("pagehide", pagehide);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", pagehide);
      void endRef.current();
    };
  }, []);
  useRealtime<LiveVoiceActivityEvent | LiveVoiceSnapshotRequestEvent>({
    enabled: options.enabled || callId !== null,
    targets: { clientId: getClankyClientId() },
    types: ["voice.activity", "voice.snapshot_request"],
    trackLastEvent: false,
    predicate: (event) =>
      (event.type === "voice.activity" || event.type === "voice.snapshot_request") && event.callId === callId,
    onEvent: (event) => {
      const call = active.current;
      if (!call || call.ending || call.starting || call.browser.callId !== event.callId) return;
      if (event.type === "voice.activity") {
        call.activityGeneration += 1;
        setState((current) => ({ ...current, processing: event.processing, paused: event.paused, intention: event.intention }));
        return;
      }
      if (event.type === "voice.snapshot_request") {
        void (async () => {
          const frame = await call.browser.captureVideoFrame();
          if (!frame || call.ending || call.browser.callId !== event.callId) return;
          await apiRequest<{ accepted: boolean }>(
            `/api/voice/live/${encodeURIComponent(event.callId)}/snapshot`,
            {
              method: "POST",
              signal: AbortSignal.any([call.controller.signal, AbortSignal.timeout(4_000)]),
              body: JSON.stringify({
                clientId: getClankyClientId(),
                requestId: event.requestId,
                mimeType: frame.mimeType,
                data: frame.data,
              }),
              headers: { "Content-Type": "application/json" },
              action: "Send Live camera frame",
            },
          );
        })().catch(() => {});
      }
    },
    onSubscribed: () => { void active.current?.heartbeat?.(); },
  });
  const toggleMute = useCallback((): void => {
    setState((current) => {
      const muted = !current.muted;
      active.current?.browser.mute(muted);
      return { ...current, muted };
    });
  }, []);
  const toggleCamera = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    if (state.cameraActive) {
      await call.browser.disableCamera();
    } else {
      await call.browser.enableCamera();
    }
  }, [state.cameraActive]);
  const switchCamera = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.switchCamera();
  }, []);
  const toggleCameraPreviewMinimized = useCallback((): void => {
    setState((current) => ({ ...current, cameraPreviewMinimized: !current.cameraPreviewMinimized }));
  }, []);
  const playAudio = useCallback(async (): Promise<void> => { await active.current?.browser.playAudio(); }, []);
  return {
    ...state,
    available: options.enabled,
    busy: state.status !== "idle",
    callId,
    start,
    startNewConversation,
    end,
    toggleMute,
    toggleCamera,
    switchCamera,
    toggleCameraPreviewMinimized,
    playAudio,
    getContext,
  };
}
