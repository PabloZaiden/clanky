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
const ICE_GATHER_TIMEOUT_MS = 10_000;
const ICE_DIRECT_HOST_SETTLE_MS = 100;
const ICE_MDNS_HOST_SETTLE_MS = 250;
const ICE_SRFLX_SETTLE_MS = 150;
const ICE_MICLESS_HOST_FALLBACK_MS = 800;
const TEARDOWN_TIMEOUT_MS = 1_500;
const CAMERA_SNAPSHOT_MAX_EDGE = 1024;
const SCREEN_SNAPSHOT_MAX_EDGE = 1440;
const CAMERA_ON_INSTRUCTIONS = "Sharing has resumed with the user's camera. Use new frames to describe the current view. Don't announce this change.";
const SCREEN_ON_INSTRUCTIONS = "Screen sharing is active. Use new frames to read and describe the user's shared screen, code, UI, or errors accurately. Don't announce this change.";
const VIDEO_OFF_INSTRUCTIONS = "Live video is off. Treat earlier images as history. If asked what's visible now, say you have no live view. Don't announce this change.";

// Singleton macOS native media bridge ownership counters and cleanup chains so late
// teardown from an ended call cannot stop a replacement call's active capture.
let nativeScreenOwner = 0;
let nativeScreenCleanup: Promise<void> = Promise.resolve();
let nativeAppAudioOwner = 0;
let nativeAppAudioCleanup: Promise<void> = Promise.resolve();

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
  if (!bridge) {
    return { supported: false, native: false };
  }
  return {
    supported: Boolean(bridge.systemAudioSupported && typeof bridge.startSystemAudio === "function"),
    native: true,
  };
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

function encodeSnapshot(
  source: HTMLCanvasElement | HTMLVideoElement,
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number,
  qualities: readonly number[],
): { mimeType: "image/jpeg"; data: string } | null {
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, width, height);
  for (const quality of qualities) {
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

type IceGatherReason =
  | "complete"
  | "direct_host_settle"
  | "host_settle"
  | "srflx_settle"
  | "micless_host_fallback";

interface IceGatherResult {
  reason: IceGatherReason;
  candidateCount: number;
}

function classifyIceCandidate(candidate: string): "srflx_or_relay" | "direct_host" | "other" {
  if (/\btyp (?:srflx|relay)\b/u.test(candidate)) return "srflx_or_relay";
  const match = /^candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+\s+typ\s+host\b/u.exec(candidate.trim());
  if (match?.[1] && !match[1].toLowerCase().endsWith(".local")) {
    return "direct_host";
  }
  return "other";
}

async function waitForIce(
  peer: RTCPeerConnection,
  signal: AbortSignal,
  allowEarlySrflx = false,
): Promise<IceGatherResult> {
  if (peer.iceGatheringState === "complete") {
    return { reason: "complete", candidateCount: 0 };
  }
  return await new Promise<IceGatherResult>((resolve, reject) => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let settleDeadline = Number.POSITIVE_INFINITY;
    let candidateCount = 0;
    const finish = (result: IceGatherResult | undefined, error?: Error): void => {
      clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
      peer.removeEventListener("icegatheringstatechange", changed);
      peer.removeEventListener("icecandidate", onCandidate);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve(result ?? { reason: "complete", candidateCount });
    };
    const scheduleSettle = (delayMs: number, reason: IceGatherReason): void => {
      const nextDeadline = Date.now() + delayMs;
      if (nextDeadline >= settleDeadline) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleDeadline = nextDeadline;
      settleTimer = setTimeout(() => finish({ reason, candidateCount }), delayMs);
    };
    const changed = (): void => {
      if (peer.iceGatheringState === "complete") finish({ reason: "complete", candidateCount });
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent): void => {
      if (!event.candidate || !event.candidate.candidate) {
        finish({ reason: "complete", candidateCount });
        return;
      }
      candidateCount += 1;
      const kind = classifyIceCandidate(event.candidate.candidate);
      if (allowEarlySrflx) {
        if (kind === "srflx_or_relay") {
          scheduleSettle(ICE_SRFLX_SETTLE_MS, "srflx_settle");
        } else {
          scheduleSettle(ICE_MICLESS_HOST_FALLBACK_MS, "micless_host_fallback");
        }
        return;
      }
      if (kind === "direct_host" || kind === "srflx_or_relay") {
        scheduleSettle(ICE_DIRECT_HOST_SETTLE_MS, "direct_host_settle");
      } else {
        scheduleSettle(ICE_MDNS_HOST_SETTLE_MS, "host_settle");
      }
    };
    const aborted = (): void => finish(undefined, createAbortError());
    const timer = setTimeout(() => finish(undefined, new Error("Voice network negotiation timed out.")), ICE_GATHER_TIMEOUT_MS);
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
): Promise<{ sdp: string; offerMs: number; iceMs: number; ice: IceGatherResult }> {
  if (signal.aborted) throw createAbortError();
  const offerStartedAt = performance.now();
  const offer = await raceWithAbort(peer.createOffer(), signal);
  if (signal.aborted) throw createAbortError();
  await raceWithAbort(peer.setLocalDescription(offer), signal);
  const iceStartedAt = performance.now();
  const ice = await waitForIce(peer, signal, allowEarlySrflx);
  const iceMs = Math.round(performance.now() - iceStartedAt);
  const offerMs = Math.round(iceStartedAt - offerStartedAt);
  const sdp = peer.localDescription?.sdp;
  if (!sdp) throw new Error("The voice connection could not be prepared.");
  return { sdp, offerMs, iceMs, ice };
}

export async function createLiveVoiceValidationOffer(signal: AbortSignal): Promise<string> {
  const peer = new RTCPeerConnection();
  try {
    peer.addTransceiver("audio", { direction: "sendrecv" });
    peer.createDataChannel("oai-events");
    return (await createAndGatherOffer(peer, signal)).sdp;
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
  private nativeScreenToken: number | null = null;
  private pendingNativeScreenShare = false;
  private nativeAppAudioUnsub?: () => void;
  private nativeAppAudioToken: number | null = null;
  private nativeSourceEndedUnsub?: () => void;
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

  private resumeSpeakingAnalyser(): void {
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume().catch((error) => {
        log.warn("Optional speaking analyser could not resume", {
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    }
  }

  async connect(getContext: () => ControlClientContext, signal: AbortSignal, previousCallId?: string): Promise<void> {
    if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
    const connectStartedAt = performance.now();
    this.resumeSpeakingAnalyser();
    const micStartedAt = performance.now();
    let microphone: MediaStream | null = this.microphone ?? null;
    if (!microphone && !this.miclessMode) {
      try {
        microphone = await this.acquireMicrophone(signal);
      } catch (error) {
        if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
        if (isMissingMicrophoneError(error) && isAppAudioCapable().supported) {
          this.miclessMode = true;
          this.peer.close();
          this.peer = this.createPeer();
          log.info("No physical microphone found; starting Live Voice in macOS app-audio-capable mode.");
        } else {
          throw error;
        }
      }
    }
    const micMs = Math.round(performance.now() - micStartedAt);
    if (this.stopped || this.releasing || signal.aborted) {
      microphone?.getTracks().forEach((track) => track.stop());
      throw createAbortError();
    }
    const audioSetupStartedAt = performance.now();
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
    const audioSetupMs = Math.round(performance.now() - audioSetupStartedAt);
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
    const { sdp, offerMs, iceMs, ice } = await createAndGatherOffer(this.peer, signal, this.miclessMode);
    const serverExchangeStartedAt = performance.now();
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
    const serverExchangeMs = Math.round(performance.now() - serverExchangeStartedAt);
    this.callId = session.call.id;
    this.callState = session.call;
    if (channelOpen && this.callState.paused) ready.resolve();
    if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
    const remoteDescStartedAt = performance.now();
    await raceWithAbort(this.peer.setRemoteDescription({ type: "answer", sdp: session.sdp }), signal);
    if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
    const remoteDescMs = Math.round(performance.now() - remoteDescStartedAt);
    const videoSupported = this.videoTransceiver?.currentDirection === "sendonly";
    this.emitCameraState({
      supported: videoSupported,
      screenShareSupported: videoSupported && isScreenShareCapable(),
    });
    this.emitAppAudioState(isAppAudioCapable());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sessionStartedWaitAt = performance.now();
    const abort = (): void => ready.reject(createAbortError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      await Promise.race([
        ready.promise,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Live did not start in time.")), 10_000); }),
      ]);
      if (this.stopped || this.releasing || signal.aborted) throw createAbortError();
      const sessionStartedMs = Math.round(performance.now() - sessionStartedWaitAt);
      log.info("Live voice connect timing", {
        callId: session.call.id,
        mode: session.call.mode,
        isNewConversation: Boolean(previousCallId),
        miclessMode: this.miclessMode,
        micMs,
        audioSetupMs,
        offerMs,
        iceMs,
        iceReason: ice.reason,
        iceCandidates: ice.candidateCount,
        serverExchangeMs,
        remoteDescMs,
        sessionStartedMs,
        totalMs: Math.round(performance.now() - connectStartedAt),
      });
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
    if (this.stopped || this.cameraState.source !== "camera") return;
    const devices = await this.listVideoDevices();
    if (this.stopped || this.cameraState.source !== "camera") return;
    this.videoDevices = devices;
    const canSwitch = devices.length > 1;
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

  private stopOwnedNativeScreenShare(token: number | null = this.nativeScreenToken): Promise<void> {
    if (token !== null && this.nativeScreenToken === token) {
      this.nativeScreenToken = null;
    }
    if (token === null || nativeScreenOwner !== token) return Promise.resolve();
    nativeScreenOwner += 1;
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge) return Promise.resolve();
    const task = settleWithin(bridge.stopScreenShare().catch(() => {}), TEARDOWN_TIMEOUT_MS).then(() => undefined);
    nativeScreenCleanup = nativeScreenCleanup.then(() => task, () => task);
    return task;
  }

  private stopOwnedNativeSystemAudio(token: number | null = this.nativeAppAudioToken): Promise<void> {
    if (token !== null && this.nativeAppAudioToken === token) {
      this.nativeAppAudioToken = null;
    }
    if (token === null || nativeAppAudioOwner !== token) return Promise.resolve();
    nativeAppAudioOwner += 1;
    const bridge = getNativeLiveVoiceMediaBridge();
    if (!bridge || typeof bridge.stopSystemAudio !== "function") return Promise.resolve();
    const task = settleWithin(bridge.stopSystemAudio().catch(() => {}), TEARDOWN_TIMEOUT_MS).then(() => undefined);
    nativeAppAudioCleanup = nativeAppAudioCleanup.then(() => task, () => task);
    return task;
  }

  private async stopCameraTracks(): Promise<void> {
    this.cameraTransitioning = true;
    this.nativeScreenFrameUnsub?.();
    this.nativeScreenFrameUnsub = undefined;
    this.latestNativeScreenJpeg = null;
    this.screenCanvas = undefined;
    await this.stopOwnedNativeScreenShare();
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
    await this.stopOwnedNativeSystemAudio();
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

  private emitCameraOff(): void {
    this.emitCameraState({
      active: false,
      source: "off",
      switching: false,
      stream: null,
      deviceId: null,
      label: null,
      canSwitch: this.videoDevices.length > 1,
    });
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
      this.emitCameraOff();
      if (disableRequested) {
        this.sendVisualContextUpdate(VIDEO_OFF_INSTRUCTIONS);
      }
    }
  }

  private activateCamera(stream: MediaStream, track: MediaStreamTrack, fallbackDeviceId: string | null): void {
    this.cameraStream = stream;
    this.bindCameraTrackEnded(track);
    this.attachCaptureVideo(stream);
    const meta = this.resolveCameraMetadata(track, this.videoDevices);
    this.activeDeviceId = meta.deviceId ?? fallbackDeviceId;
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
      this.activateCamera(stream, track, requestedDeviceId);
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

  private announceScreenShare(stream: MediaStream, label: string): void {
    this.emitCameraState({
      active: true,
      source: "screen",
      switching: false,
      stream,
      deviceId: null,
      label,
      canSwitch: false,
      mirrored: false,
    });
    this.sendVisualContextUpdate(SCREEN_ON_INSTRUCTIONS);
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
    let nativeToken: number | null = null;
    const earlyState: { frame: { jpegBase64: string; width: number; height: number } | null } = { frame: null };
    let drawFrame: ((jpegBase64: string, width: number, height: number) => void) | null = null;
    try {
      await this.stopCameraTracks();
      if (this.shouldAbortCameraOp()) {
        await this.cleanupAbortedCameraOp(undefined, false);
        return false;
      }
      nativeToken = ++nativeScreenOwner;
      this.nativeScreenToken = nativeToken;
      await nativeScreenCleanup;
      if (this.shouldAbortCameraOp() || nativeScreenOwner !== nativeToken) {
        await this.stopOwnedNativeScreenShare(nativeToken);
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
      if (this.shouldAbortCameraOp() || nativeScreenOwner !== nativeToken) {
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await this.stopOwnedNativeScreenShare(nativeToken);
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
        await this.stopOwnedNativeScreenShare(nativeToken);
        throw new Error("Unable to initialize screen share canvas.");
      }
      ctx.fillStyle = "#111";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let drawing = false;
      drawFrame = (jpegBase64, width, height) => {
        if (this.stopped || this.releasing || this.screenCanvas !== canvas) return;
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
        await this.stopOwnedNativeScreenShare(nativeToken);
        throw new Error("No video track was created for screen sharing.");
      }
      await this.videoTransceiver.sender.replaceTrack(track);
      replacedTrack = true;
      if (this.shouldAbortCameraOp() || nativeScreenOwner !== nativeToken) {
        earlyFrameUnsub();
        earlyFrameUnsub = undefined;
        await this.stopOwnedNativeScreenShare(nativeToken);
        await this.cleanupAbortedCameraOp(stream, true);
        return false;
      }
      this.cameraStream = stream;
      this.activeDeviceId = null;
      this.activeFacingMode = null;
      this.nativeScreenFrameUnsub = earlyFrameUnsub;
      earlyFrameUnsub = undefined;

      this.bindCameraTrackEnded(track, "Screen sharing stopped.");
      this.announceScreenShare(stream, started.label);
      return true;
    } catch (error) {
      earlyFrameUnsub?.();
      earlyFrameUnsub = undefined;
      const disableRequested = this.cameraDisableRequested;
      await this.stopOwnedNativeScreenShare(nativeToken);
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
      this.announceScreenShare(stream, track.label.trim() || "Shared screen");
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
      this.emitCameraOff();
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
      this.activateCamera(nextStream, nextTrack, nextDevice.deviceId);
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
    let nativeToken: number | null = null;
    try {
      await this.stopAppAudioTracks();
      if (this.stopped || this.releasing || !this.audioMixer) return false;
      nativeToken = ++nativeAppAudioOwner;
      this.nativeAppAudioToken = nativeToken;
      await nativeAppAudioCleanup;
      if (this.stopped || this.releasing || !this.audioMixer || nativeAppAudioOwner !== nativeToken) {
        await this.stopOwnedNativeSystemAudio(nativeToken);
        return false;
      }
      this.audioMixer.resume();
      this.audioMixer.prepareExternalAudio();
      audioUnsub = bridge.onSystemAudioPcm((sampleRate, pcmBase64) => {
        if (this.stopped || this.releasing || !this.audioMixer) return;
        const samples = decodeInt16PcmBase64ToFloat32(pcmBase64);
        if (samples.length > 0) {
          this.audioMixer.pushExternalPcm(samples, sampleRate);
        }
      });
      const started = await bridge.startSystemAudio();
      if (this.stopped || this.releasing || nativeAppAudioOwner !== nativeToken) {
        audioUnsub();
        audioUnsub = undefined;
        await this.stopOwnedNativeSystemAudio(nativeToken);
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
      await this.stopOwnedNativeSystemAudio(nativeToken);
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
      return encodeSnapshot(sourceCanvas, sourceCanvas.width, sourceCanvas.height, maxEdge, [0.85, 0.7, 0.55]);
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
    return encodeSnapshot(video, video.videoWidth, video.videoHeight, maxEdge, [0.82, 0.65, 0.5]);
  }

  async playAudio(): Promise<void> {
    if (this.stopped) return;
    this.audioMixer?.resume();
    this.resumeSpeakingAnalyser();
    try {
      await this.audio.play();
      if (!this.stopped) this.update.playbackBlocked(false);
    } catch {
      if (!this.stopped) this.update.playbackBlocked(true);
    }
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

  dispose(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    this.releasing = true;

    this.nativeSourceEndedUnsub?.();
    this.nativeSourceEndedUnsub = undefined;
    this.nativeScreenFrameUnsub?.();
    this.nativeScreenFrameUnsub = undefined;
    this.nativeAppAudioUnsub?.();
    this.nativeAppAudioUnsub = undefined;
    this.latestNativeScreenJpeg = null;
    this.screenCanvas = undefined;
    navigator.mediaDevices?.removeEventListener?.("devicechange", this.handleDeviceChange);
    clearInterval(this.volumeTimer);
    this.volumeTimer = undefined;

    this.audio.pause();
    this.audio.srcObject = null;
    this.volumeSource?.disconnect();
    this.volumeSource = undefined;
    this.remoteStream?.getTracks().forEach((track) => track.stop());
    this.remoteStream = undefined;

    const microphone = this.microphone;
    this.microphone = undefined;
    if (microphone) {
      microphone.getTracks().forEach((input) => { input.onended = null; input.enabled = false; input.stop(); });
    }

    const mixer = this.audioMixer;
    this.audioMixer = undefined;
    if (mixer) {
      mixer.setMuted(true);
      mixer.outputStream.getAudioTracks().forEach((track) => { track.enabled = false; track.stop(); });
    }

    this.cameraTransitioning = true;
    const cameraStream = this.cameraStream;
    this.cameraStream = undefined;
    this.attachCaptureVideo(null);
    this.captureVideo = undefined;
    if (cameraStream) {
      cameraStream.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    }
    this.cameraTransitioning = false;

    this.videoTransceiver = undefined;
    this.peer.ontrack = this.peer.onconnectionstatechange = null;
    if (this.events) {
      this.events.onopen = this.events.onmessage = this.events.onclose = null;
      this.events.close();
      this.events = undefined;
    }
    this.peer.close();

    const teardownTasks: Array<Promise<unknown>> = [
      this.stopOwnedNativeScreenShare(),
      this.stopOwnedNativeSystemAudio(),
    ];
    if (mixer) {
      teardownTasks.push(settleWithin(mixer.dispose(), TEARDOWN_TIMEOUT_MS));
    }
    if (this.audioContext.state !== "closed") {
      teardownTasks.push(settleWithin(this.audioContext.close(), TEARDOWN_TIMEOUT_MS));
    }
    return Promise.allSettled(teardownTasks).then(() => undefined);
  }
}
