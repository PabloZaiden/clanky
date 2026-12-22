/**
 * Browser-owned microphone, WebRTC media and deterministic media disposal.
 */

import type { LiveVoiceCallState, LiveVoiceSessionResponse } from "@/shared";
import { LIVE_VOICE_MAX_SNAPSHOT_BYTES } from "@/shared/live-voice";
import { getBase64DecodedByteLength } from "@/shared/message-attachments";
import { getClankyClientId } from "./clanky-client-id";
import { parseApiError } from "./api-error";
import { appFetch } from "./public-path";
import type { ControlClientContext } from "@/shared/control-interactions";
import { createLogger } from "@pablozaiden/webapp/web";
import { LiveVoiceAudioMixer, type LiveVoiceInputLevels } from "./live-voice-audio-mixer";
import {
  decodeInt16PcmBase64ToFloat32,
  getNativeLiveVoiceMediaBridge,
  type LiveVoiceNativeScreenTarget,
} from "./live-voice-native-bridge";

const log = createLogger("live-voice-browser");
const CONNECT_FETCH_TIMEOUT_MS = 30_000;
const TEARDOWN_TIMEOUT_MS = 1_500;
const CAMERA_SNAPSHOT_MAX_EDGE = 1024;
const SCREEN_SNAPSHOT_MAX_EDGE = 1440;
const CAMERA_ON_INSTRUCTIONS = "Sharing has resumed with the user's camera. Use new frames to describe the current view. Don't announce this change.";
const SCREEN_ON_INSTRUCTIONS = "Screen sharing is active. Use new frames to read and describe the user's shared screen, code, UI, or errors accurately. Don't announce this change.";
const VIDEO_OFF_INSTRUCTIONS = "Live video is off. Treat earlier images as history. If asked what's visible now, say you have no live view. Don't announce this change.";

export type LiveVoiceVideoSource = "off" | "camera" | "screen";

export interface LiveVoiceCameraState {
  supported: boolean;
  screenShareSupported: boolean;
  active: boolean;
  source: LiveVoiceVideoSource;
  switching: boolean;
  stream: MediaStream | null;
  deviceId: string | null;
  label: string | null;
  canSwitch: boolean;
  mirrored: boolean;
}

export interface LiveVoiceAppAudioState {
  supported: boolean;
  native: boolean;
  active: boolean;
  switching: boolean;
  label: string | null;
}

export function isScreenShareCapable(): boolean {
  if (getNativeLiveVoiceMediaBridge()) return true;
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

export function isAppAudioCapable(): { supported: boolean; native: boolean } {
  const bridge = getNativeLiveVoiceMediaBridge();
  if (bridge) {
    return {
      supported: Boolean(bridge.systemAudioSupported && typeof bridge.startSystemAudio === "function"),
      native: true,
    };
  }
  if (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function") {
    return { supported: true, native: false };
  }
  return { supported: false, native: false };
}

export const INITIAL_CAMERA_STATE: LiveVoiceCameraState = {
  supported: false,
  screenShareSupported: false,
  active: false,
  source: "off",
  switching: false,
  stream: null,
  deviceId: null,
  label: null,
  canSwitch: false,
  mirrored: true,
};

export const INITIAL_APP_AUDIO_STATE: LiveVoiceAppAudioState = {
  supported: false,
  native: false,
  active: false,
  switching: false,
  label: null,
};

function cleanCameraLabel(label: string): string {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/iu, "").trim();
}

function inferFacingMode(track: MediaStreamTrack, label?: string): "user" | "environment" | null {
  const raw = track.getSettings().facingMode;
  if (raw === "user" || raw === "environment") return raw;
  const text = `${label ?? ""} ${track.label}`.toLowerCase();
  if (/\b(back|rear|environment|world)\b/u.test(text)) return "environment";
  if (/\b(front|user|facetime|selfie|integrated|built-in)\b/u.test(text)) return "user";
  return null;
}

function formatCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      return "Camera permission was denied.";
    }
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      return "No camera was found on this device.";
    }
    if (error.name === "NotReadableError" || error.name === "TrackStartError") {
      return "The camera is already in use by another app.";
    }
  }
  return error instanceof Error && error.message ? error.message : "Could not access the camera.";
}

function createAbortError(): DOMException {
  return new DOMException("Voice call cancelled.", "AbortError");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function getErrorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error
    ? String((error as { name?: unknown }).name)
    : "";
}

function isMissingMicrophoneError(error: unknown): boolean {
  const name = getErrorName(error);
  return name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError";
}

async function waitForIce(peer: RTCPeerConnection, signal: AbortSignal, allowEarlySrflx = false): Promise<void> {
  if (peer.iceGatheringState === "complete") return;
  await new Promise<void>((resolve, reject) => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
      peer.removeEventListener("icegatheringstatechange", changed);
      peer.removeEventListener("icecandidate", onCandidate);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve();
    };
    const changed = (): void => { if (peer.iceGatheringState === "complete") finish(); };
    const onCandidate = (event: RTCPeerConnectionIceEvent): void => {
      if (!event.candidate) {
        finish();
        return;
      }
      if (allowEarlySrflx && !settleTimer && /\btyp (?:srflx|relay)\b/u.test(event.candidate.candidate)) {
        settleTimer = setTimeout(() => finish(), 1_000);
      }
    };
    const aborted = (): void => finish(createAbortError());
    const timer = setTimeout(() => finish(new Error("Voice network negotiation timed out.")), 10_000);
    peer.addEventListener("icegatheringstatechange", changed);
    peer.addEventListener("icecandidate", onCandidate);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted(); else changed();
  });
}

async function createAndGatherOffer(
  peer: RTCPeerConnection,
  signal: AbortSignal,
  allowEarlySrflx = false,
): Promise<string> {
  if (signal.aborted) throw createAbortError();
  const offer = await raceWithAbort(peer.createOffer(), signal);
  if (signal.aborted) throw createAbortError();
  await raceWithAbort(peer.setLocalDescription(offer), signal);
  await waitForIce(peer, signal, allowEarlySrflx);
  const sdp = peer.localDescription?.sdp;
  if (!sdp) throw new Error("The voice connection could not be prepared.");
  return sdp;
}

export async function createLiveVoiceValidationOffer(signal: AbortSignal): Promise<string> {
  const peer = new RTCPeerConnection();
  try {
    peer.addTransceiver("audio", { direction: "sendrecv" });
    peer.createDataChannel("oai-events");
    return await createAndGatherOffer(peer, signal);
  } finally {
    peer.close();
  }
}

export class LiveVoiceBrowser {
  callId?: string;
  callState?: LiveVoiceCallState;
  private miclessMode = false;
  private peer = this.createPeer();
  private readonly audio = new Audio();
  private readonly audioContext = new AudioContext();
  private microphone?: MediaStream;
  private audioMixer?: LiveVoiceAudioMixer;
  private videoTransceiver?: RTCRtpTransceiver;
  private cameraStream?: MediaStream;
  private captureVideo?: HTMLVideoElement;
  private screenCanvas?: HTMLCanvasElement;
  private latestNativeScreenJpeg: string | null = null;
  private nativeScreenFrameUnsub?: () => void;
  private pendingNativeScreenShare = false;
  private nativeAppAudioUnsub?: () => void;
  private nativeSourceEndedUnsub?: () => void;
  private browserExternalAudioStream?: MediaStream;
  private videoDevices: MediaDeviceInfo[] = [];
  private activeDeviceId: string | null = null;
  private preferredDeviceId: string | null = null;
  private activeFacingMode: "user" | "environment" | null = null;
  private cameraState: LiveVoiceCameraState = {
    ...INITIAL_CAMERA_STATE,
    screenShareSupported: isScreenShareCapable(),
  };
  private appAudioState: LiveVoiceAppAudioState = {
    ...INITIAL_APP_AUDIO_STATE,
    ...isAppAudioCapable(),
  };
  private cameraOpInFlight = false;
  private cameraDisableRequested = false;
  private cameraTransitioning = false;
  private appAudioOpInFlight = false;
  private sessionPaused = false;
  private visualContextDirty = false;
  private readonly handleDeviceChange = (): void => { void this.refreshVideoDevices(); };
  private events?: RTCDataChannel;
  private volumeTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private releasing = false;
  private muted = false;
  private lastSpeaking = false;
  private silentInput?: MediaStream;
  private oscillator?: OscillatorNode;
  private volumeSource?: MediaStreamAudioSourceNode;
  private remoteStream?: MediaStream;

  constructor(private readonly update: {
    speaking: (speaking: boolean) => void;
    inputLevel?: (levels: LiveVoiceInputLevels) => void;
    paused: (paused: boolean) => void;
    playbackBlocked: (blocked: boolean) => void;
    camera: (camera: LiveVoiceCameraState) => void;
    appAudio?: (appAudio: LiveVoiceAppAudioState) => void;
    cameraError: (message: string) => void;
    failure: (message: string) => void;
    closed: () => void;
  }) {
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
    navigator.mediaDevices?.addEventListener?.("devicechange", this.handleDeviceChange);
    const nativeBridge = getNativeLiveVoiceMediaBridge();
    if (nativeBridge) {
      this.nativeSourceEndedUnsub = nativeBridge.onSourceEnded((event) => {
        if (this.stopped || this.releasing) return;
        if (event.kind === "systemAudio" && this.appAudioState.active) {
          void this.disableAppAudio().then(() => {
            if (!this.stopped && !this.releasing) {
              this.update.cameraError(event.reason || "System audio capture stopped.");
            }
          });
        } else if (event.kind === "screen" && (this.cameraState.source === "screen" || this.pendingNativeScreenShare)) {
          void this.disableCamera().then(() => {
            if (!this.stopped && !this.releasing) {
              this.update.cameraError(event.reason || "Screen sharing stopped.");
            }
          });
        }
      });
    }
  }

  private emitCameraState(patch: Partial<LiveVoiceCameraState>): void {
    this.cameraState = { ...this.cameraState, ...patch };
    if (!this.stopped) this.update.camera(this.cameraState);
  }

  private emitAppAudioState(patch: Partial<LiveVoiceAppAudioState>): void {
    this.appAudioState = { ...this.appAudioState, ...patch };
    if (!this.stopped) this.update.appAudio?.(this.appAudioState);
  }

  private currentVisualInstructions(): string {
    if (!this.cameraState.active || this.cameraState.source === "off") return VIDEO_OFF_INSTRUCTIONS;
    return this.cameraState.source === "screen" ? SCREEN_ON_INSTRUCTIONS : CAMERA_ON_INSTRUCTIONS;
  }

  private sendVisualContextUpdate(content: string): void {
    if (this.events?.readyState === "open" && !this.sessionPaused) {
      this.events.send(JSON.stringify({
        event_id: `evt_cam_${crypto.randomUUID().slice(0, 12)}`,
        type: "session.instructions.append",
        delegation_id: null,
        content,
      }));
      this.visualContextDirty = false;
    } else {
      this.visualContextDirty = true;
    }
  }

  private createPeer(): RTCPeerConnection {
    const peer = this.miclessMode
      ? new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] })
      : new RTCPeerConnection();
    peer.ontrack = (event) => {
      if (this.stopped || this.peer !== peer) return;
      const stream = new MediaStream([event.track]);
      this.remoteStream?.getTracks().forEach((track) => track.stop());
      this.remoteStream = stream;
      this.audio.srcObject = stream;
      this.audioMixer?.attachReferenceStream(stream);
      void this.playAudio();
      this.monitorVolume(stream);
    };
    peer.onconnectionstatechange = () => {
      if (!this.stopped && !this.releasing && this.peer === peer && ["failed", "disconnected"].includes(peer.connectionState)) {
        this.update.failure("The voice connection was interrupted. Start a new call to reconnect.");
      }
    };
    return peer;
  }

  async connect(getContext: () => ControlClientContext, signal: AbortSignal, previousCallId?: string): Promise<void> {
    if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume().catch((error) => {
        log.warn("Optional speaking analyser could not resume", {
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    let microphone: MediaStream | null = this.microphone ?? null;
    if (!microphone && !this.miclessMode) {
      try {
        microphone = await this.acquireMicrophone(signal);
      } catch (error) {
        if (isMissingMicrophoneError(error) && isAppAudioCapable().native) {
          this.miclessMode = true;
          this.peer.close();
          this.peer = this.createPeer();
          log.info("No physical microphone found; starting Live Voice in macOS app-audio-capable mode.");
        } else {
          throw error;
        }
      }
    }
    if (this.stopped || this.releasing || signal.aborted) {
      microphone?.getTracks().forEach((track) => track.stop());
      throw createAbortError();
    }
    this.microphone = microphone ?? undefined;
    if (!this.audioMixer) {
      this.audioMixer = new LiveVoiceAudioMixer({
        micStream: microphone,
        onInputLevel: (levels) => {
          if (!this.stopped) this.update.inputLevel?.(levels);
        },
      });
      this.audioMixer.setMuted(this.muted);
    } else {
      this.audioMixer.resume();
    }
    if (microphone) {
      for (const track of microphone.getAudioTracks()) {
        track.onended = () => {
          if (!this.stopped) this.update.failure("The microphone is no longer available.");
        };
      }
    }
    const mixedTrack = this.audioMixer.outputTrack;
    if (mixedTrack) {
      this.peer.addTrack(mixedTrack, this.audioMixer.outputStream);
    } else if (microphone) {
      for (const track of microphone.getAudioTracks()) {
        this.peer.addTrack(track, microphone);
      }
    } else {
      throw new Error("Audio mixer could not create an outbound track.");
    }
    this.videoTransceiver = this.peer.addTransceiver("video", { direction: "sendonly" });
    const channel = this.events = this.peer.createDataChannel("oai-events");
    const ready = Promise.withResolvers<void>();
    void ready.promise.catch(() => { /* The connect path consumes this rejection after SDP exchange. */ });
    let channelOpen = false;
    channel.onopen = () => {
      if (this.stopped || this.events !== channel) return;
      channelOpen = true;
      if (this.callState?.paused) ready.resolve();
    };
    channel.onmessage = (message) => {
      if (this.stopped || this.events !== channel) return;
      try {
        if (typeof message.data !== "string" || message.data.length > 1_000_000) throw new Error("Invalid Live event.");
        const event: unknown = JSON.parse(message.data);
        if (!event || typeof event !== "object" || !("type" in event)) throw new Error("Invalid Live event.");
        if (event.type === "session.started") {
          this.sessionPaused = false;
          ready.resolve();
          return;
        }
        if (event.type === "session.paused") {
          this.sessionPaused = true;
          this.update.paused(true);
          return;
        }
        if (event.type === "session.resumed") {
          this.sessionPaused = false;
          ready.resolve();
          this.update.paused(false);
          if (this.visualContextDirty) {
            this.sendVisualContextUpdate(this.currentVisualInstructions());
          }
          return;
        }
        if (event.type === "session.closed") { this.update.closed(); return; }
        if (event.type === "error") { this.update.failure("Live reported a call error."); return; }
        // Functions have one executor: Clanky's sideband. No captions are retained.
      } catch {
        this.update.failure("The voice connection returned invalid data.");
      }
    };
    channel.onclose = () => {
      if (this.events !== channel) return;
      ready.reject(new Error("The Live event channel closed."));
      if (!this.stopped && !this.releasing) this.update.failure("The voice connection ended.");
    };
    const sdp = await createAndGatherOffer(this.peer, signal, this.miclessMode);
    const fetchTimeout = AbortSignal.timeout(CONNECT_FETCH_TIMEOUT_MS);
    const fetchSignal = AbortSignal.any([signal, fetchTimeout]);
    let session: LiveVoiceSessionResponse;
    try {
      const response = await raceWithAbort(appFetch(previousCallId
        ? `/api/voice/live/${encodeURIComponent(previousCallId)}/conversation`
        : "/api/voice/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp, clientId: getClankyClientId(), context: getContext() }),
        signal: fetchSignal,
      }), fetchSignal);
      if (!response.ok) {
        const error = await raceWithAbort(parseApiError(response, "The Live call could not be started."), fetchSignal);
        if (response.status === 429) {
          const retryAfter = response.headers.get("retry-after");
          const seconds = retryAfter && Number.isFinite(Number(retryAfter))
            ? Math.max(1, Math.ceil(Number(retryAfter)))
            : retryAfter && Number.isFinite(Date.parse(retryAfter)) ? Math.max(1, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1_000)) : 60;
          throw new Error(`Live is rate limited. Wait ${seconds} seconds before starting another call.`, { cause: error });
        }
        throw error;
      }
      session = await raceWithAbort(response.json() as Promise<LiveVoiceSessionResponse>, fetchSignal);
    } catch (error) {
      if (signal.aborted) throw createAbortError();
      if (fetchTimeout.aborted) throw new Error("Starting Live voice timed out. Please try again.");
      throw error;
    }
    this.callId = session.call.id;
    this.callState = session.call;
    if (channelOpen && this.callState.paused) ready.resolve();
    if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
    await raceWithAbort(this.peer.setRemoteDescription({ type: "answer", sdp: session.sdp }), signal);
    const videoSupported = this.videoTransceiver?.currentDirection === "sendonly";
    this.emitCameraState({
      supported: videoSupported,
      screenShareSupported: videoSupported && isScreenShareCapable(),
    });
    this.emitAppAudioState(isAppAudioCapable());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = (): void => ready.reject(createAbortError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      await Promise.race([
        ready.promise,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Live did not start in time.")), 10_000); }),
      ]);
      if (this.muted || (microphone && !microphone.getAudioTracks().some((track) => track.enabled))) this.mute(true);
      const liveVideoTrack = this.cameraStream?.getVideoTracks().find((track) => track.readyState === "live");
      if (liveVideoTrack) {
        if (videoSupported && this.videoTransceiver) {
          await this.videoTransceiver.sender.replaceTrack(liveVideoTrack);
          this.sendVisualContextUpdate(this.currentVisualInstructions());
        } else {
          await this.stopCameraTracks();
          this.emitCameraState({ active: false, source: "off", switching: false, stream: null, label: null, canSwitch: false });
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async startNewConversation(getContext: () => ControlClientContext, signal: AbortSignal): Promise<void> {
    const previousCallId = this.callId;
    const hasAudioSource = Boolean(this.microphone)
      || (this.miclessMode && Boolean(this.audioMixer?.outputTrack && this.audioMixer.outputTrack.readyState === "live"));
    if (!previousCallId || !hasAudioSource || this.stopped) throw new Error("The Live microphone is no longer available.");
    const previousPeer = this.peer;
    const previousEvents = this.events;
    const previousStream = this.remoteStream;
    previousPeer.ontrack = previousPeer.onconnectionstatechange = null;
    if (previousEvents) previousEvents.onopen = previousEvents.onmessage = previousEvents.onclose = null;
    this.events = undefined;
    this.videoTransceiver = undefined;
    this.remoteStream = undefined;
    this.sessionPaused = false;
    this.visualContextDirty = false;
    clearInterval(this.volumeTimer);
    this.volumeSource?.disconnect();
    this.audio.pause();
    this.lastSpeaking = false;
    this.update.speaking(false);
    this.update.paused(false);
    try {
      this.peer = this.createPeer();
      await this.connect(getContext, signal, previousCallId);
    } finally {
      previousEvents?.close();
      previousPeer.close();
      previousStream?.getTracks().forEach((track) => track.stop());
    }
  }

  private async acquireMicrophone(signal: AbortSignal): Promise<MediaStream> {
    const requestAudio = (audio: MediaTrackConstraints | boolean): Promise<MediaStream> =>
      navigator.mediaDevices.getUserMedia({ audio });
    const request = requestAudio({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
      .catch((error) => {
        if (getErrorName(error) === "OverconstrainedError") {
          return requestAudio(true);
        }
        throw error;
      });
    const guarded = request.then(
      (stream) => {
        if (this.stopped || this.releasing || signal.aborted) {
          stream.getTracks().forEach((track) => track.stop());
          throw createAbortError();
        }
        return stream;
      },
      (error) => { throw error; },
    );
    return await raceWithAbort(guarded, signal);
  }

  mute(muted: boolean): void {
    this.muted = muted;
    this.audioMixer?.setMuted(muted);
    this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
    if (this.events?.readyState === "open") {
      this.events.send(JSON.stringify({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" }));
    }
  }

  private async listVideoDevices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const seen = new Set<string>();
      return devices.filter((device) => {
        if (device.kind !== "videoinput" || !device.deviceId || seen.has(device.deviceId)) return false;
        seen.add(device.deviceId);
        return true;
      });
    } catch {
      return [];
    }
  }

  private async refreshVideoDevices(): Promise<void> {
    if (this.stopped || !this.cameraState.active) return;
    this.videoDevices = await this.listVideoDevices();
    const canSwitch = this.videoDevices.length > 1;
    if (canSwitch !== this.cameraState.canSwitch) {
      this.emitCameraState({ canSwitch });
    }
  }

  private resolveCameraMetadata(track: MediaStreamTrack, devices: MediaDeviceInfo[]): {
    deviceId: string | null;
    facingMode: "user" | "environment" | null;
    label: string;
    mirrored: boolean;
  } {
    const settings = track.getSettings();
    const deviceId = settings.deviceId || null;
    const matchIndex = deviceId ? devices.findIndex((device) => device.deviceId === deviceId) : -1;
    const matched = matchIndex >= 0 ? devices[matchIndex] : undefined;
    const rawLabel = cleanCameraLabel(matched?.label || track.label || "");
    const facingMode = inferFacingMode(track, rawLabel);
    const label = rawLabel || (facingMode === "environment" ? "Back camera" : facingMode === "user" ? "Front camera" : `Camera ${Math.max(1, matchIndex + 1)}`);
    return {
      deviceId,
      facingMode,
      label,
      mirrored: facingMode !== "environment",
    };
  }

  private attachCaptureVideo(stream: MediaStream | null): void {
    if (!stream) {
      if (this.captureVideo) {
        this.captureVideo.pause();
        this.captureVideo.srcObject = null;
      }
      return;
    }
    if (!this.captureVideo) {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      this.captureVideo = video;
    }
    this.captureVideo.srcObject = stream;
    void this.captureVideo.play().catch(() => {});
  }

  private async stopCameraTracks(): Promise<void> {
    this.cameraTransitioning = true;
    this.nativeScreenFrameUnsub?.();
    this.nativeScreenFrameUnsub = undefined;
    this.latestNativeScreenJpeg = null;
    this.screenCanvas = undefined;
    const bridge = getNativeLiveVoiceMediaBridge();
    if (bridge && this.cameraState.source === "screen") {
      await settleWithin(bridge.stopScreenShare().catch(() => {}), TEARDOWN_TIMEOUT_MS);
    }
    const stream = this.cameraStream;
    this.cameraStream = undefined;
    this.attachCaptureVideo(null);
    if (stream) {
      stream.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
    }
    this.cameraTransitioning = false;
  }

  private async stopAppAudioTracks(): Promise<void> {
    this.nativeAppAudioUnsub?.();
    this.nativeAppAudioUnsub = undefined;
    this.audioMixer?.detachExternalAudio();
    const browserStream = this.browserExternalAudioStream;
    this.browserExternalAudioStream = undefined;
    if (browserStream) {
      browserStream.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
    }
    const bridge = getNativeLiveVoiceMediaBridge();
    if (bridge && typeof bridge.stopSystemAudio === "function") {
      await settleWithin(bridge.stopSystemAudio().catch(() => {}), TEARDOWN_TIMEOUT_MS);
    }
  }

  private bindCameraTrackEnded(track: MediaStreamTrack, reason = "The camera is no longer available."): void {
    track.onended = () => {
      if (this.stopped || this.releasing || this.cameraTransitioning) return;
      if (this.cameraStream?.getVideoTracks().includes(track)) {
        void this.disableCamera().then(() => {
          if (!this.stopped && !this.releasing) {
            this.update.cameraError(reason);
          }
        });
      }
    };
  }

  private buildVideoConstraints(deviceId?: string | null, facingMode?: "user" | "environment"): MediaTrackConstraints {
    const base: MediaTrackConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 15, max: 30 },
    };
    if (deviceId) return { ...base, deviceId: { exact: deviceId } };
    if (facingMode) return { ...base, facingMode: { ideal: facingMode } };
    return base;
  }

  private shouldAbortCameraOp(): boolean {
    return this.stopped || this.releasing || this.cameraDisableRequested || !this.videoTransceiver;
  }

  private async cleanupAbortedCameraOp(
    stream: MediaStream | undefined,
    replacedTrack: boolean,
  ): Promise<void> {
    if (replacedTrack && this.videoTransceiver) {
      await settleWithin(this.videoTransceiver.sender.replaceTrack(null), TEARDOWN_TIMEOUT_MS);
    }
    stream?.getTracks().forEach((track) => track.stop());
    await this.stopCameraTracks();
    this.activeDeviceId = null;
    this.activeFacingMode = null;
    const disableRequested = this.cameraDisableRequested;
    this.cameraDisableRequested = false;
    if (!this.stopped && !this.releasing) {
      this.emitCameraState({
        active: false,
        source: "off",
        switching: false,
        stream: null,
        deviceId: null,
        label: null,
        canSwitch: this.videoDevices.length > 1,
      });
      if (disableRequested) {
        this.sendVisualContextUpdate(VIDEO_OFF_INSTRUCTIONS);
      }
    }
  }

  async enableCamera(options?: { deviceId?: string; exact?: boolean }): Promise<boolean> {
    if (this.stopped || this.releasing || !this.videoTransceiver || !this.cameraState.supported) return false;
    const requestedDeviceId = options?.deviceId ?? null;
    if (
      this.cameraState.active
      && this.cameraState.source === "camera"
      && !this.cameraDisableRequested
      && (!requestedDeviceId || this.activeDeviceId === requestedDeviceId)
    ) {
      return true;
    }
    if (this.cameraOpInFlight) return false;
    this.cameraOpInFlight = true;
    this.cameraDisableRequested = false;
    this.emitCameraState({ switching: true });
    let stream: MediaStream | undefined;
    let replacedTrack = false;
    try {
      if (this.cameraStream || this.cameraState.source === "screen") {
        await this.stopCameraTracks();
      }
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, false);
        return false;
      }
      const preferred = requestedDeviceId ?? this.preferredDeviceId;
      if (options?.exact && requestedDeviceId) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: this.buildVideoConstraints(requestedDeviceId),
            audio: false,
          });
        } catch (error) {
          const name = getErrorName(error);
          if (name === "OverconstrainedError" || name === "NotFoundError") {
            throw new Error("The previously selected camera is no longer available.");
          }
          throw error;
        }
      } else {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: preferred
              ? { ...this.buildVideoConstraints(), deviceId: { ideal: preferred } }
              : this.buildVideoConstraints(null, "user"),
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
      }
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(stream, false);
        return false;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error("No video track was returned by the camera.");
      }
      await this.videoTransceiver.sender.replaceTrack(track);
      replacedTrack = true;
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(stream, true);
        return false;
      }
      const devices = await this.listVideoDevices();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(stream, true);
        return false;
      }
      this.videoDevices = devices;
      this.cameraStream = stream;
      this.bindCameraTrackEnded(track);
      this.attachCaptureVideo(stream);
      const meta = this.resolveCameraMetadata(track, this.videoDevices);
      this.activeDeviceId = meta.deviceId ?? requestedDeviceId;
      this.preferredDeviceId = this.activeDeviceId ?? this.preferredDeviceId;
      this.activeFacingMode = meta.facingMode;
      this.emitCameraState({
        active: true,
        source: "camera",
        switching: false,
        stream,
        deviceId: this.activeDeviceId,
        label: meta.label,
        canSwitch: this.videoDevices.length > 1,
        mirrored: meta.mirrored,
      });
      this.sendVisualContextUpdate(CAMERA_ON_INSTRUCTIONS);
      return true;
    } catch (error) {
      const disableRequested = this.cameraDisableRequested;
      await this.cleanupAbortedCameraOp(stream, replacedTrack);
      if (!this.stopped && !this.releasing && !disableRequested) {
        this.update.cameraError(formatCameraError(error));
      }
      return false;
    } finally {
      this.cameraOpInFlight = false;
      if (!this.cameraState.active) {
        this.cameraDisableRequested = false;
      }
    }
  }

  async enableNativeScreenShare(target: LiveVoiceNativeScreenTarget): Promise<boolean> {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge || this.stopped || this.releasing || !this.videoTransceiver || !this.cameraState.supported) {
      return false;
    }
    if (this.cameraOpInFlight) return false;
    this.cameraOpInFlight = true;
    this.pendingNativeScreenShare = true;
    this.cameraDisableRequested = false;
    this.emitCameraState({ switching: true });
    let stream: MediaStream | undefined;
    let replacedTrack = false;
    let earlyFrameUnsub: (() => void) | undefined;
    const earlyState: { frame: { jpegBase64: string; width: number; height: number } | null } = { frame: null };
    let drawFrame: ((jpegBase64: string, width: number, height: number) => void) | null = null;
    try {
      await this.stopCameraTracks();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, false);
        return false;
      }
      // Subscribe BEFORE starting ScreenCaptureKit so static windows/displays never lose
      // their initial frame during startScreenShare() or replaceTrack().
      earlyFrameUnsub = bridge.onScreenFrame((jpegBase64, width, height) => {
        if (this.stopped || this.releasing) return;
        this.latestNativeScreenJpeg = jpegBase64;
        if (drawFrame) {
          drawFrame(jpegBase64, width, height);
        } else {
          earlyState.frame = { jpegBase64, width, height };
        }
      });
      const started = await bridge.startScreenShare(target);
      if (this.shouldAbortCameraOp()) {
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await bridge.stopScreenShare().catch(() => {});
        await this.cleanupAbortedCameraOp(undefined, false);
        return false;
      }
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(2, started.width);
      canvas.height = Math.max(2, started.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await bridge.stopScreenShare().catch(() => {});
        throw new Error("Unable to initialize screen share canvas.");
      }
      ctx.fillStyle = "#111";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let drawing = false;
      drawFrame = (jpegBase64, width, height) => {
        if (this.stopped || this.releasing || this.screenCanvas !== canvas) return;
        this.latestNativeScreenJpeg = jpegBase64;
        if (drawing) return;
        drawing = true;
        const img = new Image();
        img.onload = () => {
          drawing = false;
          if (this.stopped || this.releasing || this.screenCanvas !== canvas) return;
          const targetWidth = Math.max(2, width || img.naturalWidth || canvas.width);
          const targetHeight = Math.max(2, height || img.naturalHeight || canvas.height);
          if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
            canvas.width = targetWidth;
            canvas.height = targetHeight;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        };
        img.onerror = () => { drawing = false; };
        img.src = `data:image/jpeg;base64,${jpegBase64}`;
      };

      this.screenCanvas = canvas;
      if (earlyState.frame) {
        const pending = earlyState.frame;
        earlyState.frame = null;
        drawFrame(pending.jpegBase64, pending.width, pending.height);
      }

      stream = canvas.captureStream(2);
      const track = stream.getVideoTracks()[0];
      if (!track) {
        this.screenCanvas = undefined;
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await bridge.stopScreenShare().catch(() => {});
        stream.getTracks().forEach((item) => item.stop());
        throw new Error("No video track was created for screen sharing.");
      }
      await this.videoTransceiver.sender.replaceTrack(track);
      replacedTrack = true;
      if (this.shouldAbortCameraOp()) {
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await bridge.stopScreenShare().catch(() => {});
        await this.cleanupAbortedCameraOp(stream, true);
        return false;
      }
      this.cameraStream = stream;
      this.activeDeviceId = null;
      this.activeFacingMode = null;
      this.nativeScreenFrameUnsub = earlyFrameUnsub;
      earlyFrameUnsub = undefined;

      this.bindCameraTrackEnded(track, "Screen sharing stopped.");
      this.emitCameraState({
        active: true,
        source: "screen",
        switching: false,
        stream,
        deviceId: null,
        label: started.label,
        canSwitch: false,
        mirrored: false,
      });
      this.sendVisualContextUpdate(SCREEN_ON_INSTRUCTIONS);
      return true;
    } catch (error) {
      earlyFrameUnsub?.();
      earlyFrameUnsub = undefined;
      const disableRequested = this.cameraDisableRequested;
      await bridge.stopScreenShare().catch(() => {});
      await this.cleanupAbortedCameraOp(stream, replacedTrack);
      if (!this.stopped && !this.releasing && !disableRequested) {
        this.update.cameraError(error instanceof Error ? error.message : "Screen sharing could not be started.");
      }
      return false;
    } finally {
      this.cameraOpInFlight = false;
      this.pendingNativeScreenShare = false;
      if (!this.cameraState.active) {
        this.cameraDisableRequested = false;
      }
    }
  }

  async enableBrowserScreenShare(): Promise<boolean> {
    if (
      this.stopped ||
      this.releasing ||
      !this.videoTransceiver ||
      !this.cameraState.supported ||
      typeof navigator.mediaDevices?.getDisplayMedia !== "function"
    ) {
      return false;
    }
    if (this.cameraOpInFlight) return false;
    this.cameraOpInFlight = true;
    this.cameraDisableRequested = false;
    this.emitCameraState({ switching: true });
    let stream: MediaStream | undefined;
    let replacedTrack = false;
    try {
      await this.stopCameraTracks();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, false);
        return false;
      }
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1600 },
          height: { ideal: 1000 },
          frameRate: { ideal: 2, max: 5 },
        },
        audio: false,
      });
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(stream, false);
        return false;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach((item) => item.stop());
        throw new Error("No video track was returned for screen sharing.");
      }
      await this.videoTransceiver.sender.replaceTrack(track);
      replacedTrack = true;
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(stream, true);
        return false;
      }
      this.cameraStream = stream;
      this.activeDeviceId = null;
      this.activeFacingMode = null;
      this.bindCameraTrackEnded(track, "Screen sharing stopped.");
      this.attachCaptureVideo(stream);
      this.emitCameraState({
        active: true,
        source: "screen",
        switching: false,
        stream,
        deviceId: null,
        label: track.label.trim() || "Shared screen",
        canSwitch: false,
        mirrored: false,
      });
      this.sendVisualContextUpdate(SCREEN_ON_INSTRUCTIONS);
      return true;
    } catch (error) {
      const disableRequested = this.cameraDisableRequested;
      await this.cleanupAbortedCameraOp(stream, replacedTrack);
      const cancelled = error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");
      if (!this.stopped && !this.releasing && !disableRequested && !cancelled) {
        this.update.cameraError(error instanceof Error ? error.message : "Screen sharing could not be started.");
      }
      return false;
    } finally {
      this.cameraOpInFlight = false;
      if (!this.cameraState.active) {
        this.cameraDisableRequested = false;
      }
    }
  }

  async disableCamera(): Promise<void> {
    if (this.cameraOpInFlight) {
      this.cameraDisableRequested = true;
      return;
    }
    if (!this.cameraState.active && !this.cameraStream) return;
    this.cameraOpInFlight = true;
    this.cameraDisableRequested = false;
    try {
      if (this.videoTransceiver) {
        await settleWithin(this.videoTransceiver.sender.replaceTrack(null), TEARDOWN_TIMEOUT_MS);
      }
      await this.stopCameraTracks();
      this.activeDeviceId = null;
      this.activeFacingMode = null;
      this.emitCameraState({
        active: false,
        source: "off",
        switching: false,
        stream: null,
        deviceId: null,
        label: null,
        canSwitch: this.videoDevices.length > 1,
      });
      if (!this.stopped && !this.releasing) {
        this.sendVisualContextUpdate(VIDEO_OFF_INSTRUCTIONS);
      }
    } finally {
      this.cameraOpInFlight = false;
      this.cameraDisableRequested = false;
    }
  }

  async switchCamera(): Promise<boolean> {
    if (
      this.stopped ||
      this.releasing ||
      !this.videoTransceiver ||
      !this.cameraState.active ||
      this.cameraState.source !== "camera"
    ) {
      return false;
    }
    if (this.cameraOpInFlight) return false;
    this.cameraOpInFlight = true;
    this.cameraDisableRequested = false;
    this.emitCameraState({ switching: true });
    let nextStream: MediaStream | undefined;
    try {
      const devices = await this.listVideoDevices();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, true);
        return false;
      }
      this.videoDevices = devices;
      if (devices.length < 2) {
        this.emitCameraState({ switching: false, canSwitch: false });
        return false;
      }
      const currentTrack = this.cameraStream?.getVideoTracks()[0];
      const currentDeviceId = this.activeDeviceId ?? currentTrack?.getSettings().deviceId ?? null;
      const currentIndex = currentDeviceId
        ? devices.findIndex((device) => device.deviceId === currentDeviceId)
        : -1;
      const nextDevice = devices[(currentIndex + 1) % devices.length]!;
      const fallbackFacing: "user" | "environment" = this.activeFacingMode === "user" ? "environment" : "user";

      // Stop current camera track BEFORE opening the next camera so mobile hardware locks (iOS/WKWebView) succeed.
      await this.stopCameraTracks();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, true);
        return false;
      }

      try {
        nextStream = await navigator.mediaDevices.getUserMedia({
          video: this.buildVideoConstraints(nextDevice.deviceId),
          audio: false,
        });
      } catch {
        try {
          nextStream = await navigator.mediaDevices.getUserMedia({
            video: this.buildVideoConstraints(null, fallbackFacing),
            audio: false,
          });
        } catch {
          nextStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
      }

      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(nextStream, true);
        return false;
      }
      const nextTrack = nextStream.getVideoTracks()[0];
      if (!nextTrack) {
        nextStream.getTracks().forEach((track) => track.stop());
        throw new Error("No video track was returned by the selected camera.");
      }
      await this.videoTransceiver.sender.replaceTrack(nextTrack);
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(nextStream, true);
        return false;
      }
      const updatedDevices = await this.listVideoDevices();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(nextStream, true);
        return false;
      }
      if (updatedDevices.length > 0) this.videoDevices = updatedDevices;
      this.cameraStream = nextStream;
      this.bindCameraTrackEnded(nextTrack);
      this.attachCaptureVideo(nextStream);
      const meta = this.resolveCameraMetadata(nextTrack, this.videoDevices);
      this.activeDeviceId = meta.deviceId ?? nextDevice.deviceId;
      this.preferredDeviceId = this.activeDeviceId;
      this.activeFacingMode = meta.facingMode;
      this.emitCameraState({
        active: true,
        source: "camera",
        switching: false,
        stream: nextStream,
        deviceId: this.activeDeviceId,
        label: meta.label,
        canSwitch: this.videoDevices.length > 1,
        mirrored: meta.mirrored,
      });
      return true;
    } catch (error) {
      const disableRequested = this.cameraDisableRequested;
      await this.cleanupAbortedCameraOp(nextStream, true);
      if (!this.stopped && !this.releasing && !disableRequested) {
        this.sendVisualContextUpdate(VIDEO_OFF_INSTRUCTIONS);
        this.update.cameraError(formatCameraError(error));
      }
      return false;
    } finally {
      this.cameraOpInFlight = false;
      if (!this.cameraState.active) {
        this.cameraDisableRequested = false;
      }
    }
  }

  async enableNativeSystemAudio(): Promise<boolean> {
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge || !bridge.systemAudioSupported || this.stopped || this.releasing || !this.audioMixer) return false;
    if (this.appAudioOpInFlight) return false;
    this.appAudioOpInFlight = true;
    this.emitAppAudioState({ switching: true });
    let audioUnsub: (() => void) | undefined;
    try {
      await this.stopAppAudioTracks();
      if (this.stopped || this.releasing) return false;
      this.audioMixer.resume();
      audioUnsub = bridge.onSystemAudioPcm((sampleRate, pcmBase64) => {
        if (this.stopped || this.releasing || !this.audioMixer) return;
        const samples = decodeInt16PcmBase64ToFloat32(pcmBase64);
        if (samples.length > 0) {
          this.audioMixer.pushExternalPcm(samples, sampleRate);
        }
      });
      const started = await bridge.startSystemAudio();
      if (this.stopped || this.releasing) {
        audioUnsub();
        audioUnsub = undefined;
        await bridge.stopSystemAudio().catch(() => {});
        return false;
      }
      this.nativeAppAudioUnsub = audioUnsub;
      audioUnsub = undefined;
      this.emitAppAudioState({
        active: true,
        switching: false,
        label: started.label || "System audio",
      });
      return true;
    } catch (error) {
      audioUnsub?.();
      audioUnsub = undefined;
      await this.stopAppAudioTracks();
      if (!this.stopped && !this.releasing) {
        this.emitAppAudioState({ active: false, switching: false, label: null });
        this.update.cameraError(error instanceof Error ? error.message : "System audio could not be captured.");
      }
      return false;
    } finally {
      this.appAudioOpInFlight = false;
    }
  }

  async enableBrowserDisplayAudio(): Promise<boolean> {
    if (
      this.stopped ||
      this.releasing ||
      !this.audioMixer ||
      typeof navigator.mediaDevices?.getDisplayMedia !== "function"
    ) {
      return false;
    }
    if (this.appAudioOpInFlight) return false;
    this.appAudioOpInFlight = true;
    this.emitAppAudioState({ switching: true });
    let captured: MediaStream | undefined;
    try {
      await this.stopAppAudioTracks();
      if (this.stopped || this.releasing) return false;
      captured = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const audioTrack = captured.getAudioTracks()[0];
      // Discard video track from audio-only capture; screen video uses its own picker.
      captured.getVideoTracks().forEach((track) => track.stop());
      if (!audioTrack) {
        captured.getTracks().forEach((track) => track.stop());
        throw new Error("No audio track was shared. Enable \"Share audio\" in the browser prompt.");
      }
      if (this.stopped || this.releasing) {
        audioTrack.stop();
        return false;
      }
      const audioOnlyStream = new MediaStream([audioTrack]);
      this.browserExternalAudioStream = audioOnlyStream;
      this.audioMixer.resume();
      this.audioMixer.attachExternalAudioStream(audioOnlyStream);
      audioTrack.onended = () => {
        if (this.stopped || this.releasing) return;
        if (this.browserExternalAudioStream === audioOnlyStream) {
          void this.disableAppAudio();
        }
      };
      this.emitAppAudioState({
        active: true,
        switching: false,
        label: audioTrack.label.trim() || "Shared audio",
      });
      return true;
    } catch (error) {
      captured?.getTracks().forEach((track) => track.stop());
      await this.stopAppAudioTracks();
      const cancelled = error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");
      if (!this.stopped && !this.releasing) {
        this.emitAppAudioState({ active: false, switching: false, label: null });
        if (!cancelled) {
          this.update.cameraError(error instanceof Error ? error.message : "Shared audio could not be captured.");
        }
      }
      return false;
    } finally {
      this.appAudioOpInFlight = false;
    }
  }

  async disableAppAudio(): Promise<void> {
    if (this.appAudioOpInFlight && !this.releasing) return;
    this.appAudioOpInFlight = true;
    try {
      await this.stopAppAudioTracks();
      this.emitAppAudioState({ active: false, switching: false, label: null });
    } finally {
      this.appAudioOpInFlight = false;
    }
  }

  async captureVideoFrame(): Promise<{ mimeType: "image/jpeg"; data: string } | null> {
    if (this.stopped || this.releasing || !this.cameraState.active || !this.cameraStream) return null;
    const maxEdge = this.cameraState.source === "screen" ? SCREEN_SNAPSHOT_MAX_EDGE : CAMERA_SNAPSHOT_MAX_EDGE;
    if (
      this.cameraState.source === "screen" &&
      this.latestNativeScreenJpeg &&
      getBase64DecodedByteLength(this.latestNativeScreenJpeg) <= LIVE_VOICE_MAX_SNAPSHOT_BYTES
    ) {
      return { mimeType: "image/jpeg", data: this.latestNativeScreenJpeg };
    }
    if (this.cameraState.source === "screen" && this.screenCanvas) {
      const sourceCanvas = this.screenCanvas;
      const scale = Math.min(1, maxEdge / Math.max(sourceCanvas.width, sourceCanvas.height));
      const width = Math.max(1, Math.round(sourceCanvas.width * scale));
      const height = Math.max(1, Math.round(sourceCanvas.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(sourceCanvas, 0, 0, width, height);
      for (const quality of [0.85, 0.7, 0.55]) {
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const prefix = "data:image/jpeg;base64,";
        if (!dataUrl.startsWith(prefix)) continue;
        const data = dataUrl.slice(prefix.length);
        if (getBase64DecodedByteLength(data) <= LIVE_VOICE_MAX_SNAPSHOT_BYTES) {
          return { mimeType: "image/jpeg", data };
        }
      }
      return null;
    }
    const track = this.cameraStream.getVideoTracks().find((item) => item.readyState === "live" && item.enabled);
    if (!track || !this.captureVideo) return null;
    const video = this.captureVideo;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      await settleWithin(
        new Promise<void>((resolve) => {
          const onReady = (): void => {
            video.removeEventListener("loadeddata", onReady);
            video.removeEventListener("canplay", onReady);
            resolve();
          };
          video.addEventListener("loadeddata", onReady, { once: true });
          video.addEventListener("canplay", onReady, { once: true });
        }),
        450,
      );
    }
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;
    const scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    for (const quality of [0.82, 0.65, 0.5]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      const prefix = "data:image/jpeg;base64,";
      if (!dataUrl.startsWith(prefix)) continue;
      const data = dataUrl.slice(prefix.length);
      if (getBase64DecodedByteLength(data) <= LIVE_VOICE_MAX_SNAPSHOT_BYTES) {
        return { mimeType: "image/jpeg", data };
      }
    }
    return null;
  }

  async playAudio(): Promise<void> {
    if (this.stopped) return;
    this.audioMixer?.resume();
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume().catch((error) => {
        log.warn("Optional speaking analyser could not resume", {
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    if (this.stopped) return;
    try {
      await this.audio.play();
      if (!this.stopped) this.update.playbackBlocked(false);
    } catch {
      if (!this.stopped) this.update.playbackBlocked(true);
    }
  }

  async releaseMicrophone(): Promise<void> {
    this.releasing = true;
    this.audio.pause();

    // Immediately silence outbound audio and release the physical microphone BEFORE
    // awaiting any asynchronous video or native ScreenCaptureKit teardown.
    const microphone = this.microphone;
    this.microphone = undefined;
    const mixer = this.audioMixer;
    this.audioMixer = undefined;
    if (mixer) {
      mixer.setMuted(true);
      mixer.outputStream.getAudioTracks().forEach((track) => { track.enabled = false; });
    }
    if (microphone) {
      microphone.getTracks().forEach((input) => { input.onended = null; input.enabled = false; input.stop(); });
    }

    const teardownTasks: Array<Promise<unknown>> = [];
    if (!this.stopped && this.callId && (microphone || mixer)) {
      try {
        const destination = this.audioContext.createMediaStreamDestination();
        const oscillator = this.audioContext.createOscillator();
        this.oscillator = oscillator;
        oscillator.frequency.value = 0;
        oscillator.connect(destination);
        oscillator.start();
        this.silentInput = destination.stream;
        const track = destination.stream.getAudioTracks()[0]!;
        const senders = this.peer.getSenders().filter((sender) => sender.track?.kind === "audio");
        if (senders.length > 0) {
          teardownTasks.push(settleWithin(
            Promise.all(senders.map((sender) => sender.replaceTrack(track))),
            TEARDOWN_TIMEOUT_MS,
          ));
        }
      } catch {
        // Peer or audio context already closing.
      }
    }

    if (this.videoTransceiver && this.cameraStream) {
      teardownTasks.push(settleWithin(this.videoTransceiver.sender.replaceTrack(null), TEARDOWN_TIMEOUT_MS));
    }
    teardownTasks.push(this.stopCameraTracks());
    teardownTasks.push(this.stopAppAudioTracks());
    const bridge = getNativeLiveVoiceMediaBridge();
    if (bridge) {
      teardownTasks.push(settleWithin(bridge.stopAll().catch(() => {}), TEARDOWN_TIMEOUT_MS));
    }
    if (mixer) {
      teardownTasks.push(settleWithin(mixer.dispose(), TEARDOWN_TIMEOUT_MS));
    }

    this.emitCameraState({ active: false, source: "off", switching: false, stream: null, label: null });
    this.emitAppAudioState({ active: false, switching: false, label: null });
    await Promise.allSettled(teardownTasks);
  }

  private monitorVolume(stream: MediaStream): void {
    clearInterval(this.volumeTimer);
    this.volumeSource?.disconnect();
    const source = this.audioContext.createMediaStreamSource(stream);
    this.volumeSource = source;
    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    this.volumeTimer = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      const speaking = !this.audio.paused && samples.some((sample) => Math.abs(sample - 128) > 4);
      if (speaking !== this.lastSpeaking) { this.lastSpeaking = speaking; this.update.speaking(speaking); }
    }, 100);
  }

  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.nativeSourceEndedUnsub?.();
    this.nativeSourceEndedUnsub = undefined;
    navigator.mediaDevices?.removeEventListener?.("devicechange", this.handleDeviceChange);
    clearInterval(this.volumeTimer);
    try { await this.releaseMicrophone(); }
    finally {
      this.attachCaptureVideo(null);
      this.captureVideo = undefined;
      this.videoTransceiver = undefined;
      this.silentInput?.getTracks().forEach((track) => track.stop());
      try { this.oscillator?.stop(); } catch { /* Already stopped. */ }
      this.oscillator?.disconnect();
      this.oscillator = undefined;
      this.volumeSource?.disconnect();
      this.remoteStream?.getTracks().forEach((track) => track.stop());
      this.peer.ontrack = this.peer.onconnectionstatechange = null;
      if (this.events) {
        this.events.onopen = this.events.onmessage = this.events.onclose = null;
        this.events.close();
      }
      this.peer.close();
      this.audio.pause();
      this.audio.srcObject = null;
      if (this.audioContext.state !== "closed") {
        await settleWithin(this.audioContext.close(), TEARDOWN_TIMEOUT_MS);
      }
    }
  }
}
