/**
 * App-shell-owned Live media, lifecycle and revisioned originating UI context.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createLogger, useRealtime, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Chat, LiveVoiceCallState, LiveVoiceMode } from "@/shared";
import type { ControlClientContext } from "@/shared/control-interactions";
import { apiRequest } from "../lib/api-client";
import {
  INITIAL_APP_AUDIO_STATE,
  INITIAL_CAMERA_STATE,
  LiveVoiceBrowser,
  type LiveVoiceVideoSource,
} from "../lib/live-voice-browser";
import {
  getNativeLiveVoiceMediaBridge,
  type LiveVoiceNativePermissionStatus,
  type LiveVoiceNativeScreenTarget,
  type LiveVoiceShareableSources,
} from "../lib/live-voice-native-bridge";
import {
  cancelLiveVoiceCues,
  playLiveVoiceCue,
  primeLiveVoiceCues,
} from "../lib/live-voice-cues";
import { acquireVoiceAudio } from "../lib/voice-audio-ownership";
import { getClankyClientId } from "../lib/clanky-client-id";
import type { LiveVoiceActivityEvent, LiveVoiceSnapshotRequestEvent } from "@/shared/live-voice";

const log = createLogger("live-voice");

export interface LastSessionAppAudio {
  label: string;
}

export type LastSessionVideo =
  | { kind: "camera"; deviceId?: string; label: string }
  | { kind: "display"; displayId: number; label: string }
  | { kind: "window"; windowId: number; bundleId?: string; appName: string; label: string; iconDataUrl?: string };

interface SessionMediaMemory {
  appAudio: LastSessionAppAudio | null;
  video: LastSessionVideo | null;
}

// Session-scoped (in-memory only): survives restarting Live Voice without auto-reattaching.
const sessionMediaMemory: SessionMediaMemory = {
  appAudio: null,
  video: null,
};

interface LiveVoiceUiState {
  mode: LiveVoiceMode;
  chatId: string | null;
  chatName: string | null;
  status: "idle" | "connecting" | "active";
  restarting: boolean;
  muted: boolean;
  speaking: boolean;
  inputLevel: number;
  processing: boolean;
  paused: boolean;
  playbackBlocked: boolean;
  intention: string | null;
  videoSupported: boolean;
  screenShareSupported: boolean;
  cameraActive: boolean;
  videoSource: LiveVoiceVideoSource;
  cameraSwitching: boolean;
  cameraStream: MediaStream | null;
  cameraLabel: string | null;
  canSwitchCamera: boolean;
  cameraMirrored: boolean;
  cameraPreviewMinimized: boolean;
  appAudioSupported: boolean;
  appAudioNative: boolean;
  appAudioActive: boolean;
  appAudioSwitching: boolean;
  appAudioLabel: string | null;
  lastSessionAppAudio: LastSessionAppAudio | null;
  lastSessionVideo: LastSessionVideo | null;
}
function createInitialState(): LiveVoiceUiState {
  return {
    mode: "global", chatId: null, chatName: null,
    status: "idle", restarting: false, muted: false, speaking: false, inputLevel: 0, processing: false, paused: false, playbackBlocked: false, intention: null,
    videoSupported: INITIAL_CAMERA_STATE.supported,
    screenShareSupported: INITIAL_CAMERA_STATE.screenShareSupported,
    cameraActive: INITIAL_CAMERA_STATE.active,
    videoSource: INITIAL_CAMERA_STATE.source,
    cameraSwitching: INITIAL_CAMERA_STATE.switching,
    cameraStream: INITIAL_CAMERA_STATE.stream,
    cameraLabel: INITIAL_CAMERA_STATE.label,
    canSwitchCamera: INITIAL_CAMERA_STATE.canSwitch,
    cameraMirrored: INITIAL_CAMERA_STATE.mirrored,
    cameraPreviewMinimized: false,
    appAudioSupported: INITIAL_APP_AUDIO_STATE.supported,
    appAudioNative: INITIAL_APP_AUDIO_STATE.native,
    appAudioActive: INITIAL_APP_AUDIO_STATE.active,
    appAudioSwitching: INITIAL_APP_AUDIO_STATE.switching,
    appAudioLabel: INITIAL_APP_AUDIO_STATE.label,
    lastSessionAppAudio: sessionMediaMemory.appAudio,
    lastSessionVideo: sessionMediaMemory.video,
  };
}
interface DesiredMediaState {
  videoSource: LiveVoiceVideoSource;
  videoLabel: string | null;
  appAudioActive: boolean;
  appAudioLabel: string | null;
}
const INITIAL_DESIRED_MEDIA: DesiredMediaState = {
  videoSource: "off",
  videoLabel: null,
  appAudioActive: false,
  appAudioLabel: null,
};
function normalizeMediaLabel(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  const cleaned = label.replace(/[\r\n]+/gu, " ").trim();
  return cleaned ? cleaned.slice(0, 120) : null;
}
function mediaStateKey(media: DesiredMediaState): string {
  return JSON.stringify([media.videoSource, media.videoLabel, media.appAudioActive, media.appAudioLabel]);
}
function closeServerCall(callId: string, onError: (message: string) => void): Promise<void> {
  return apiRequest<LiveVoiceCallState>(
    `/api/voice/live/${encodeURIComponent(callId)}/close`,
    {
      method: "POST",
      keepalive: true,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ clientId: getClankyClientId() }),
      headers: { "Content-Type": "application/json" },
      action: "End Live voice",
    },
  ).then((result) => {
    if (result.error) {
      log.warn("Background Live voice close completed with error", { callId, error: result.error });
      onError(result.error);
    }
  }).catch((error) => {
    const message = String(error);
    log.warn("Background Live voice close failed", { callId, error: message });
    onError(message);
  });
}
interface BrowserCall {
  browser: LiveVoiceBrowser;
  controller: AbortController;
  promoteController?: AbortController;
  promoting?: boolean;
  providerClosedDuringPromotion?: boolean;
  activityGeneration: number;
  desiredMedia: DesiredMediaState;
  acknowledgedMediaKey: string | null;
  mediaSyncInFlight: boolean;
  mediaSyncRetryTimer?: ReturnType<typeof setTimeout>;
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
  promoteToQuickChat: () => Promise<{ chatId: string; workspaceId: string; chat: Chat } | null>;
  end: () => Promise<void>;
  toggleMute: () => void;
  toggleCamera: () => Promise<void>;
  enableCamera: () => Promise<void>;
  enableNativeScreenShare: (target: LiveVoiceNativeScreenTarget, remember?: LastSessionVideo) => Promise<void>;
  enableBrowserScreenShare: () => Promise<void>;
  disableVideo: () => Promise<void>;
  switchCamera: () => Promise<void>;
  toggleCameraPreviewMinimized: () => void;
  enableNativeSystemAudio: () => Promise<void>;
  disableAppAudio: () => Promise<void>;
  resumeLastVideo: () => Promise<void>;
  resumeLastSessionMedia: () => Promise<void>;
  checkNativeScreenPermission: () => Promise<LiveVoiceNativePermissionStatus | null>;
  requestNativeScreenPermission: () => Promise<void>;
  openNativeScreenSettings: () => Promise<void>;
  listNativeMediaSources: () => Promise<LiveVoiceShareableSources | null>;
  playAudio: () => Promise<void>;
  getContext: () => ControlClientContext;
}

export function useLiveVoice(options: {
  enabled: boolean;
  route: WebAppRoute;
  onConversationReplaced?: (previousChatId: string | null, nextChatId: string | null) => void;
}): UseLiveVoiceResult {
  const toast = useToast();
  const [state, setState] = useState<LiveVoiceUiState>(createInitialState);
  const [callId, setCallId] = useState<string | null>(null);
  const active = useRef<BrowserCall | null>(null);
  const mounted = useRef(true);
  const endRef = useRef<(endOptions?: {
    playCue?: boolean;
    skipServerClose?: boolean;
    suppressBackgroundErrors?: boolean;
    targetCall?: BrowserCall;
  }) => Promise<void>>(async () => {});
  const onConversationReplacedRef = useRef(options.onConversationReplaced);
  onConversationReplacedRef.current = options.onConversationReplaced;
  const context = useRef<ControlClientContext>({ revision: 0, route: { view: "home" } });
  const safeRoute = Object.fromEntries(Object.entries(options.route).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const routeJson = JSON.stringify(safeRoute);
  const currentRouteJson = JSON.stringify(context.current.route);
  if (currentRouteJson !== routeJson) {
    context.current = { revision: context.current.revision + 1, route: safeRoute };
  }
  const getContext = useCallback((): ControlClientContext => {
    return context.current;
  }, []);

  const endSession = useCallback(async (endOptions?: {
    playCue?: boolean;
    skipServerClose?: boolean;
    suppressBackgroundErrors?: boolean;
    targetCall?: BrowserCall;
  }): Promise<void> => {
    const call = endOptions?.targetCall ?? active.current;
    if (!call) {
      if (endOptions?.playCue === false) cancelLiveVoiceCues();
      return;
    }
    if (endOptions?.targetCall && active.current !== endOptions.targetCall) return;
    if (call.ending) return;
    if (endOptions?.playCue === false) {
      cancelLiveVoiceCues();
    } else {
      playLiveVoiceCue("close");
    }

    active.current = null;
    call.controller.abort();
    clearTimeout(call.timer);
    clearTimeout(call.mediaSyncRetryTimer);
    call.mediaSyncRetryTimer = undefined;

    const shownErrors = new Set<string>(call.failed ? [call.failed] : []);
    const reportBackgroundError = (message: string): void => {
      if (endOptions?.suppressBackgroundErrors || !mounted.current || shownErrors.has(message)) return;
      shownErrors.add(message);
      toast.error(message);
    };

    const starting = call.starting;
    const initialCallId = !endOptions?.skipServerClose ? call.browser.callId : undefined;
    const initialServerClose = initialCallId ? closeServerCall(initialCallId, reportBackgroundError) : null;
    const mediaCleanup = call.browser.dispose();

    call.releaseAudio();
    if (mounted.current) {
      setState(createInitialState());
      setCallId(null);
      if (call.failed) toast.error(call.failed);
    }

    call.ending = (async () => {
      try { await starting; }
      catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          const message = String(error);
          log.warn("Live voice startup rejected during close", { error: message });
          reportBackgroundError(message);
        }
      }
      const lateCallId = !endOptions?.skipServerClose && call.browser.callId && call.browser.callId !== initialCallId
        ? call.browser.callId
        : undefined;
      await Promise.allSettled([
        initialServerClose,
        lateCallId ? closeServerCall(lateCallId, reportBackgroundError) : null,
        mediaCleanup,
      ]);
    })();
  }, [toast]);
  const end = useCallback((): Promise<void> => endSession({ playCue: true }), [endSession]);
  endRef.current = endSession;

  const syncMediaState = useCallback((call: BrowserCall): void => {
    if (call.ending || call.starting || active.current !== call || !call.browser.callId) return;
    if (call.mediaSyncInFlight) return;
    clearTimeout(call.mediaSyncRetryTimer);
    call.mediaSyncRetryTimer = undefined;
    if (call.acknowledgedMediaKey === mediaStateKey(call.desiredMedia)) return;
    call.mediaSyncInFlight = true;
    let deterministicFailure = false;
    void (async () => {
      try {
        while (
          !call.ending
          && !call.starting
          && active.current === call
          && call.browser.callId
          && call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)
        ) {
          const targetCallId = call.browser.callId;
          const targetMedia = { ...call.desiredMedia };
          const targetKey = mediaStateKey(targetMedia);
          try {
            await apiRequest<LiveVoiceCallState>(
              `/api/voice/live/${encodeURIComponent(targetCallId)}/media`,
              {
                method: "POST",
                signal: AbortSignal.any([call.controller.signal, AbortSignal.timeout(5_000)]),
                body: JSON.stringify({
                  clientId: getClankyClientId(),
                  videoSource: targetMedia.videoSource,
                  videoLabel: targetMedia.videoLabel,
                  appAudioActive: targetMedia.appAudioActive,
                  appAudioLabel: targetMedia.appAudioLabel,
                }),
                headers: { "Content-Type": "application/json" },
                action: "Update Live media state",
              },
            );
            if (call.browser.callId === targetCallId) {
              call.acknowledgedMediaKey = targetKey;
            }
          } catch (error) {
            // An ambiguous transport/timeout failure may have been applied server-side;
            // clear acknowledgedMediaKey so reverting to the prior state still re-syncs.
            const status = typeof (error as { status?: unknown })?.status === "number"
              ? (error as { status: number }).status
              : null;
            if (status === 400 || status === 404 || status === 409) {
              deterministicFailure = true;
            } else {
              call.acknowledgedMediaKey = null;
            }
            break;
          }
        }
      } finally {
        call.mediaSyncInFlight = false;
        if (
          !deterministicFailure
          && !call.ending
          && !call.starting
          && active.current === call
          && call.browser.callId
          && call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)
        ) {
          call.mediaSyncRetryTimer = setTimeout(() => {
            call.mediaSyncRetryTimer = undefined;
            syncMediaState(call);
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
      primeLiveVoiceCues();
      let call!: BrowserCall;
      let prevCameraActive = false;
      let prevAppAudioActive = false;
      let latestPaused = false;
      const browser = new LiveVoiceBrowser({
        speaking: (speaking) => { if (active.current === call && mounted.current) setState((current) => ({ ...current, speaking })); },
        inputLevel: (levels) => {
          if (active.current !== call || !mounted.current) return;
          setState((current) => (current.inputLevel === levels.combined ? current : { ...current, inputLevel: levels.combined }));
        },
        paused: (paused) => {
          if (active.current !== call || call.ending) return;
          call.activityGeneration += 1;
          latestPaused = paused;
          if (mounted.current) setState((current) => ({ ...current, paused }));
        },
        playbackBlocked: (playbackBlocked) => { if (active.current === call && mounted.current) setState((current) => ({ ...current, playbackBlocked })); },
        camera: (camera) => {
          if (active.current !== call) return;
          const endedMidCall = prevCameraActive
            && !camera.active
            && !camera.switching
            && !call.ending
            && !call.controller.signal.aborted;
          prevCameraActive = camera.active;
          if (camera.active && camera.source === "camera") {
            sessionMediaMemory.video = {
              kind: "camera",
              deviceId: camera.deviceId ?? undefined,
              label: normalizeMediaLabel(camera.label) ?? "Camera",
            };
          } else if (camera.active && camera.source === "screen" && !getNativeLiveVoiceMediaBridge()) {
            sessionMediaMemory.video = null;
          } else if (endedMidCall) {
            sessionMediaMemory.video = null;
          }
          if (mounted.current) {
            setState((current) => ({
              ...current,
              videoSupported: camera.supported,
              screenShareSupported: camera.screenShareSupported,
              cameraActive: camera.active,
              videoSource: camera.source,
              cameraSwitching: camera.switching,
              cameraStream: camera.stream,
              cameraLabel: camera.label,
              canSwitchCamera: camera.canSwitch,
              cameraMirrored: camera.mirrored,
              cameraPreviewMinimized: camera.active ? current.cameraPreviewMinimized : false,
              lastSessionVideo: sessionMediaMemory.video,
            }));
          }
          call.desiredMedia = {
            ...call.desiredMedia,
            videoSource: camera.active ? camera.source : "off",
            videoLabel: camera.active ? normalizeMediaLabel(camera.label) : null,
          };
          if (browser.callId && !call.starting && !call.ending && call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)) {
            syncMediaState(call);
          }
        },
        appAudio: (appAudio) => {
          if (active.current !== call) return;
          const endedMidCall = prevAppAudioActive
            && !appAudio.active
            && !appAudio.switching
            && !call.ending
            && !call.controller.signal.aborted;
          prevAppAudioActive = appAudio.active;
          if (endedMidCall) sessionMediaMemory.appAudio = null;
          if (mounted.current) {
            setState((current) => ({
              ...current,
              appAudioSupported: appAudio.supported,
              appAudioNative: appAudio.native,
              appAudioActive: appAudio.active,
              appAudioSwitching: appAudio.switching,
              appAudioLabel: appAudio.label,
              lastSessionAppAudio: endedMidCall ? null : current.lastSessionAppAudio,
            }));
          }
          call.desiredMedia = {
            ...call.desiredMedia,
            appAudioActive: appAudio.active,
            appAudioLabel: appAudio.active ? normalizeMediaLabel(appAudio.label) : null,
          };
          if (browser.callId && !call.starting && !call.ending && call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)) {
            syncMediaState(call);
          }
        },
        cameraError: (message) => {
          if (active.current === call && !call.ending && mounted.current) toast.error(message);
        },
        failure: (message) => {
          if (active.current !== call) return;
          if (call.promoting) {
            call.providerClosedDuringPromotion = true;
            return;
          }
          call.failed = message;
          void endRef.current({ targetCall: call });
        },
        closed: () => {
          if (active.current !== call) return;
          if (call.promoting) {
            call.providerClosedDuringPromotion = true;
            return;
          }
          void endRef.current({ targetCall: call });
        },
      });
      call = {
        browser,
        controller: new AbortController(),
        activityGeneration: 0,
        desiredMedia: { ...INITIAL_DESIRED_MEDIA },
        acknowledgedMediaKey: mediaStateKey(INITIAL_DESIRED_MEDIA),
        mediaSyncInFlight: false,
        releaseAudio,
      };
      active.current = call;
      setState({ ...createInitialState(), status: "connecting" });
      call.starting = browser.connect(getContext, call.controller.signal);
      try { await call.starting; }
      catch (error) {
        if (!call.controller.signal.aborted) call.failed = String(error);
        call.starting = undefined;
        await endRef.current({ targetCall: call });
        return;
      }
      call.starting = undefined;
      if (active.current !== call || call.ending || !mounted.current) return;
      const initialPaused = call.activityGeneration === 0 ? (browser.callState?.paused ?? false) : latestPaused;
      setCallId(browser.callId!);
      setState((current) => ({
        ...current,
        status: "active",
        mode: browser.callState?.mode ?? "global",
        chatId: browser.callState?.chatId ?? null,
        chatName: browser.callState?.chatName ?? null,
        paused: call.activityGeneration === 0 ? (browser.callState?.paused ?? false) : current.paused,
      }));
      if (!initialPaused) {
        playLiveVoiceCue("start");
      }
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
            const activityUnchanged = call.activityGeneration === activityGeneration;
            setState((current) => ({
              ...current,
              mode: result.mode,
              chatId: result.chatId,
              chatName: result.chatName,
              ...(activityUnchanged ? {
                processing: result.processing,
                paused: result.paused,
                intention: result.intention,
              } : {}),
            }));
            if (["closed", "failed"].includes(result.status)) {
              call.failed = result.error ?? undefined;
              await endRef.current({ targetCall: call });
              return;
            }
            if (call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)) {
              syncMediaState(call);
            }
          } while (heartbeatDirty);
        } catch (error) {
          if (active.current === call && !call.controller.signal.aborted && !call.starting && browser.callId === heartbeatCallId) {
            call.failed = String(error); await endRef.current({ targetCall: call });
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
  }, [options.enabled, getContext, syncMediaState, toast]);

  const startNewConversation = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending || !call.browser.callId) return;
    const previousChatId = call.browser.callState?.chatId ?? null;
    clearTimeout(call.timer);
    clearTimeout(call.mediaSyncRetryTimer);
    call.mediaSyncRetryTimer = undefined;
    setCallId(null);
    setState((current) => ({ ...current, restarting: true, processing: false, paused: false, intention: null }));
    call.starting = call.browser.startNewConversation(getContext, call.controller.signal);
    try { await call.starting; }
    catch (error) {
      if (!call.controller.signal.aborted) call.failed = String(error);
      call.starting = undefined;
      await endRef.current({ targetCall: call });
      return;
    }
    call.starting = undefined;
    if (active.current !== call || call.ending || !mounted.current) return;
    setCallId(call.browser.callId!);
    call.acknowledgedMediaKey = mediaStateKey(INITIAL_DESIRED_MEDIA);
    const nextChatId = call.browser.callState?.chatId ?? null;
    setState((current) => ({
      ...current,
      restarting: false,
      mode: call.browser.callState?.mode ?? current.mode,
      chatId: nextChatId,
      chatName: call.browser.callState?.chatName ?? null,
      paused: call.browser.callState?.paused ?? false,
    }));
    onConversationReplacedRef.current?.(previousChatId, nextChatId);
    if (call.acknowledgedMediaKey !== mediaStateKey(call.desiredMedia)) syncMediaState(call);
    await call.heartbeat?.();
  }, [getContext, syncMediaState]);

  const promoteToQuickChat = useCallback(async (): Promise<{ chatId: string; workspaceId: string; chat: Chat } | null> => {
    const call = active.current;
    if (!call || call.starting || call.ending || call.promoting || !call.browser.callId) return null;
    const targetCallId = call.browser.callId;
    const promoteController = new AbortController();
    call.promoting = true;
    call.providerClosedDuringPromotion = false;
    call.promoteController = promoteController;
    clearTimeout(call.timer);
    clearTimeout(call.mediaSyncRetryTimer);
    call.mediaSyncRetryTimer = undefined;
    try {
      const promoted = await apiRequest<{ chatId: string; workspaceId: string; chat: Chat }>(
        `/api/voice/live/${encodeURIComponent(targetCallId)}/promote`,
        {
          method: "POST",
          signal: AbortSignal.any([promoteController.signal, AbortSignal.timeout(30_000)]),
          body: JSON.stringify({ clientId: getClankyClientId() }),
          headers: { "Content-Type": "application/json" },
          action: "Continue Live conversation in chat",
          fallbackMessage: "Could not continue this Live conversation in chat.",
        },
      );
      call.promoting = false;
      call.promoteController = undefined;
      await endSession({ playCue: false, skipServerClose: true, targetCall: call });
      return promoted;
    } catch (error) {
      const providerClosed = Boolean(call.providerClosedDuringPromotion);
      call.promoting = false;
      call.promoteController = undefined;
      call.providerClosedDuringPromotion = false;
      if (mounted.current && !promoteController.signal.aborted) {
        toast.error(String(error));
      }
      if (providerClosed) {
        await endSession({ playCue: false, targetCall: call });
      } else if (!call.ending && !call.starting && active.current === call) {
        call.timer = setTimeout(() => void call.heartbeat?.(), 10_000);
      }
      return null;
    }
  }, [endSession, toast]);

  useEffect(() => { void active.current?.heartbeat?.(); }, [routeJson]);
  useEffect(() => {
    mounted.current = true;
    const pagehide = (): void => {
      active.current?.promoteController?.abort();
      void endRef.current({ playCue: false, suppressBackgroundErrors: true });
    };
    window.addEventListener("pagehide", pagehide);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", pagehide);
      active.current?.promoteController?.abort();
      void endRef.current({ playCue: false, suppressBackgroundErrors: true });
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
  const enableCamera = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.enableCamera();
  }, []);
  const enableNativeScreenShare = useCallback(async (
    target: LiveVoiceNativeScreenTarget,
    remember?: LastSessionVideo,
  ): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    const ok = await call.browser.enableNativeScreenShare(target);
    if (ok && remember && active.current === call && !call.ending && !call.controller.signal.aborted) {
      sessionMediaMemory.video = remember;
      if (mounted.current) setState((current) => ({ ...current, lastSessionVideo: remember }));
    }
  }, []);
  const enableBrowserScreenShare = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.enableBrowserScreenShare();
  }, []);
  const disableVideo = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.disableCamera();
  }, []);
  const switchCamera = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.switchCamera();
  }, []);
  const toggleCameraPreviewMinimized = useCallback((): void => {
    setState((current) => ({ ...current, cameraPreviewMinimized: !current.cameraPreviewMinimized }));
  }, []);
  const enableNativeSystemAudio = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    const ok = await call.browser.enableNativeSystemAudio();
    if (ok && active.current === call && !call.ending && !call.controller.signal.aborted) {
      const remembered: LastSessionAppAudio = { label: "System audio" };
      sessionMediaMemory.appAudio = remembered;
      if (mounted.current) setState((current) => ({ ...current, lastSessionAppAudio: remembered }));
    }
  }, []);
  const disableAppAudio = useCallback(async (): Promise<void> => {
    const call = active.current;
    if (!call || call.starting || call.ending) return;
    await call.browser.disableAppAudio();
  }, []);
  const listNativeMediaSources = useCallback(async (): Promise<LiveVoiceShareableSources | null> => {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge) return null;
    try { return await bridge.listSources(); } catch { return null; }
  }, []);
  const resumeLastVideo = useCallback(async (): Promise<void> => {
    const saved = sessionMediaMemory.video;
    const call = active.current;
    if (!saved || !call || call.starting || call.ending) return;
    const signal = call.controller.signal;
    const isStillCurrentCall = (): boolean =>
      active.current === call && !call.starting && !call.ending && !signal.aborted;
    const clearStaleVideo = (): void => {
      sessionMediaMemory.video = null;
      if (mounted.current) setState((current) => ({ ...current, lastSessionVideo: null }));
    };
    if (saved.kind === "camera") {
      const ok = await call.browser.enableCamera(
        saved.deviceId ? { deviceId: saved.deviceId, exact: true } : undefined,
      );
      if (!isStillCurrentCall()) return;
      if (!ok) clearStaleVideo();
      return;
    }
    const sources = await listNativeMediaSources();
    if (!isStillCurrentCall()) return;
    if (!sources || sources.permission !== "granted") {
      toast.error("Screen Recording permission is required to resume screen sharing.");
      return;
    }
    if (saved.kind === "display") {
      const display = sources.displays.find((item) => item.id === saved.displayId);
      if (!display) {
        clearStaleVideo();
        toast.error(`${saved.label} is no longer available. Select a display to share.`);
        return;
      }
      await enableNativeScreenShare(
        { kind: "display", displayId: display.id },
        { kind: "display", displayId: display.id, label: display.name },
      );
      return;
    }
    const exactWindow = sources.windows.find(
      (item) => item.id === saved.windowId && (
        (saved.bundleId && item.bundleId === saved.bundleId) || item.appName === saved.appName
      ),
    );
    if (!exactWindow) {
      clearStaleVideo();
      toast.error(`${saved.label} is no longer open. Select a window to share.`);
      return;
    }
    await enableNativeScreenShare(
      { kind: "window", windowId: exactWindow.id },
      {
        kind: "window",
        windowId: exactWindow.id,
        bundleId: exactWindow.bundleId,
        appName: exactWindow.appName,
        label: `${exactWindow.appName} — ${exactWindow.title}`,
        iconDataUrl: exactWindow.iconDataUrl ?? saved.iconDataUrl,
      },
    );
  }, [enableNativeScreenShare, listNativeMediaSources, toast]);
  const resumeLastSessionMedia = useCallback(async (): Promise<void> => {
    const tasks: Promise<void>[] = [];
    if (sessionMediaMemory.appAudio && !state.appAudioActive && state.appAudioNative && state.appAudioSupported) {
      tasks.push(enableNativeSystemAudio());
    }
    if (sessionMediaMemory.video && !state.cameraActive) {
      if (sessionMediaMemory.video.kind === "camera" ? state.videoSupported : state.appAudioNative) {
        tasks.push(resumeLastVideo());
      }
    }
    await Promise.all(tasks);
  }, [enableNativeSystemAudio, resumeLastVideo, state.appAudioActive, state.appAudioNative, state.appAudioSupported, state.cameraActive, state.videoSupported]);
  const checkNativeScreenPermission = useCallback(async (): Promise<LiveVoiceNativePermissionStatus | null> => {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge) return null;
    try { return await bridge.getPermission(); } catch { return null; }
  }, []);
  const requestNativeScreenPermission = useCallback(async (): Promise<void> => {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge) return;
    try { await bridge.requestPermission(); } catch { /* The source menu checks permission after the request. */ }
  }, []);
  const openNativeScreenSettings = useCallback(async (): Promise<void> => {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge) return;
    try { await bridge.openScreenRecordingSettings(); } catch { /* Best effort. */ }
  }, []);
  const playAudio = useCallback(async (): Promise<void> => {
    primeLiveVoiceCues();
    await active.current?.browser.playAudio();
  }, []);
  return {
    ...state,
    available: options.enabled,
    busy: state.status !== "idle",
    callId,
    start,
    startNewConversation,
    promoteToQuickChat,
    end,
    toggleMute,
    toggleCamera,
    enableCamera,
    enableNativeScreenShare,
    enableBrowserScreenShare,
    disableVideo,
    switchCamera,
    toggleCameraPreviewMinimized,
    enableNativeSystemAudio,
    disableAppAudio,
    resumeLastVideo,
    resumeLastSessionMedia,
    checkNativeScreenPermission,
    requestNativeScreenPermission,
    openNativeScreenSettings,
    listNativeMediaSources,
    playAudio,
    getContext,
  };
}
