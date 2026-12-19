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

const log = createLogger("live-voice-browser");
const CONNECT_FETCH_TIMEOUT_MS = 30_000;
const TEARDOWN_TIMEOUT_MS = 1_500;
const SNAPSHOT_MAX_EDGE = 1024;
const CAMERA_ON_INSTRUCTIONS = "Sharing has resumed. Use new frames to describe the current view. Don't announce this change.";
const CAMERA_OFF_INSTRUCTIONS = "The camera is off. Treat earlier images as history. If asked what's visible now, say you have no live view. Don't announce this change.";

export interface LiveVoiceCameraState {
  supported: boolean;
  active: boolean;
  switching: boolean;
  stream: MediaStream | null;
  label: string | null;
  canSwitch: boolean;
  mirrored: boolean;
}

export const INITIAL_CAMERA_STATE: LiveVoiceCameraState = {
  supported: false,
  active: false,
  switching: false,
  stream: null,
  label: null,
  canSwitch: false,
  mirrored: true,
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

async function waitForIce(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === "complete") return;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", changed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve();
    };
    const changed = (): void => { if (peer.iceGatheringState === "complete") finish(); };
    const aborted = (): void => finish(createAbortError());
    const timer = setTimeout(() => finish(new Error("Voice network negotiation timed out.")), 10_000);
    peer.addEventListener("icegatheringstatechange", changed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted(); else changed();
  });
}

async function createAndGatherOffer(peer: RTCPeerConnection, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw createAbortError();
  const offer = await raceWithAbort(peer.createOffer(), signal);
  if (signal.aborted) throw createAbortError();
  await raceWithAbort(peer.setLocalDescription(offer), signal);
  await waitForIce(peer, signal);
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
  private peer = this.createPeer();
  private readonly audio = new Audio();
  private readonly audioContext = new AudioContext();
  private microphone?: MediaStream;
  private videoTransceiver?: RTCRtpTransceiver;
  private cameraStream?: MediaStream;
  private captureVideo?: HTMLVideoElement;
  private videoDevices: MediaDeviceInfo[] = [];
  private activeDeviceId: string | null = null;
  private preferredDeviceId: string | null = null;
  private activeFacingMode: "user" | "environment" | null = null;
  private cameraState: LiveVoiceCameraState = { ...INITIAL_CAMERA_STATE };
  private cameraOpInFlight = false;
  private cameraDisableRequested = false;
  private cameraTransitioning = false;
  private sessionPaused = false;
  private visualContextDirty = false;
  private readonly handleDeviceChange = (): void => { void this.refreshVideoDevices(); };
  private events?: RTCDataChannel;
  private volumeTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private releasing = false;
  private lastSpeaking = false;
  private silentInput?: MediaStream;
  private oscillator?: OscillatorNode;
  private volumeSource?: MediaStreamAudioSourceNode;
  private remoteStream?: MediaStream;

  constructor(private readonly update: {
    speaking: (speaking: boolean) => void;
    paused: (paused: boolean) => void;
    playbackBlocked: (blocked: boolean) => void;
    camera: (camera: LiveVoiceCameraState) => void;
    cameraError: (message: string) => void;
    failure: (message: string) => void;
    closed: () => void;
  }) {
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
    navigator.mediaDevices?.addEventListener?.("devicechange", this.handleDeviceChange);
  }

  private emitCameraState(patch: Partial<LiveVoiceCameraState>): void {
    this.cameraState = { ...this.cameraState, ...patch };
    if (!this.stopped) this.update.camera(this.cameraState);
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
    const peer = new RTCPeerConnection();
    peer.ontrack = (event) => {
      if (this.stopped || this.peer !== peer) return;
      const stream = new MediaStream([event.track]);
      this.remoteStream?.getTracks().forEach((track) => track.stop());
      this.remoteStream = stream;
      this.audio.srcObject = stream;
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
    const microphone = this.microphone ?? await this.acquireMicrophone(signal);
    if (this.stopped || this.releasing || signal.aborted) {
      microphone.getTracks().forEach((track) => track.stop());
      throw createAbortError();
    }
    this.microphone = microphone;
    for (const track of microphone.getAudioTracks()) {
      track.onended = () => {
        if (!this.stopped) this.update.failure("The microphone is no longer available.");
      };
      this.peer.addTrack(track, microphone);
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
            this.sendVisualContextUpdate(this.cameraState.active ? CAMERA_ON_INSTRUCTIONS : CAMERA_OFF_INSTRUCTIONS);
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
    const sdp = await createAndGatherOffer(this.peer, signal);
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
    this.emitCameraState({ supported: videoSupported });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = (): void => ready.reject(createAbortError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      await Promise.race([
        ready.promise,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Live did not start in time.")), 10_000); }),
      ]);
      if (!microphone.getAudioTracks().some((track) => track.enabled)) this.mute(true);
      const liveVideoTrack = this.cameraStream?.getVideoTracks().find((track) => track.readyState === "live");
      if (liveVideoTrack) {
        if (videoSupported && this.videoTransceiver) {
          await this.videoTransceiver.sender.replaceTrack(liveVideoTrack);
          this.sendVisualContextUpdate(CAMERA_ON_INSTRUCTIONS);
        } else {
          await this.stopCameraTracks();
          this.emitCameraState({ active: false, switching: false, stream: null, label: null, canSwitch: false });
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async startNewConversation(getContext: () => ControlClientContext, signal: AbortSignal): Promise<void> {
    const previousCallId = this.callId;
    if (!previousCallId || !this.microphone || this.stopped) throw new Error("The Live microphone is no longer available.");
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
    const request = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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

  private bindCameraTrackEnded(track: MediaStreamTrack): void {
    track.onended = () => {
      if (this.stopped || this.releasing || this.cameraTransitioning) return;
      if (this.cameraStream?.getVideoTracks().includes(track)) {
        void this.disableCamera().then(() => {
          if (!this.stopped && !this.releasing) {
            this.update.cameraError("The camera is no longer available.");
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
        switching: false,
        stream: null,
        label: null,
        canSwitch: this.videoDevices.length > 1,
      });
      if (disableRequested) {
        this.sendVisualContextUpdate(CAMERA_OFF_INSTRUCTIONS);
      }
    }
  }

  async enableCamera(): Promise<boolean> {
    if (this.stopped || this.releasing || !this.videoTransceiver || !this.cameraState.supported) return false;
    if (this.cameraState.active && !this.cameraDisableRequested) return true;
    if (this.cameraOpInFlight) return false;
    this.cameraOpInFlight = true;
    this.cameraDisableRequested = false;
    this.emitCameraState({ switching: true });
    let stream: MediaStream | undefined;
    let replacedTrack = false;
    try {
      const preferred = this.preferredDeviceId;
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
      this.activeDeviceId = meta.deviceId;
      this.preferredDeviceId = meta.deviceId ?? this.preferredDeviceId;
      this.activeFacingMode = meta.facingMode;
      this.emitCameraState({
        active: true,
        switching: false,
        stream,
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
        switching: false,
        stream: null,
        label: null,
        canSwitch: this.videoDevices.length > 1,
      });
      if (!this.stopped && !this.releasing) {
        this.sendVisualContextUpdate(CAMERA_OFF_INSTRUCTIONS);
      }
    } finally {
      this.cameraOpInFlight = false;
      this.cameraDisableRequested = false;
    }
  }

  async switchCamera(): Promise<boolean> {
    if (this.stopped || this.releasing || !this.videoTransceiver || !this.cameraState.active) return false;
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
        switching: false,
        stream: nextStream,
        label: meta.label,
        canSwitch: this.videoDevices.length > 1,
        mirrored: meta.mirrored,
      });
      return true;
    } catch (error) {
      const disableRequested = this.cameraDisableRequested;
      await this.cleanupAbortedCameraOp(nextStream, true);
      if (!this.stopped && !this.releasing && !disableRequested) {
        this.sendVisualContextUpdate(CAMERA_OFF_INSTRUCTIONS);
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

  async captureVideoFrame(): Promise<{ mimeType: "image/jpeg"; data: string } | null> {
    if (this.stopped || this.releasing || !this.cameraState.active || !this.cameraStream) return null;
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
    const scale = Math.min(1, SNAPSHOT_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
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
    if (this.videoTransceiver && this.cameraStream) {
      await settleWithin(this.videoTransceiver.sender.replaceTrack(null), TEARDOWN_TIMEOUT_MS);
    }
    await this.stopCameraTracks();
    this.emitCameraState({ active: false, switching: false, stream: null, label: null });
    const microphone = this.microphone;
    this.microphone = undefined;
    if (!microphone) {
      this.audio.pause();
      return;
    }
    // Keep the negotiated media clock alive while sideband drains and closes,
    // but release the physical microphone immediately. When no call has been
    // established yet, stop the microphone tracks without touching WebRTC.
    if (!this.stopped && this.callId) {
      try {
        const destination = this.audioContext.createMediaStreamDestination();
        const oscillator = this.audioContext.createOscillator();
        this.oscillator = oscillator;
        oscillator.frequency.value = 0;
        oscillator.connect(destination);
        oscillator.start();
        this.silentInput = destination.stream;
        const track = destination.stream.getAudioTracks()[0]!;
        microphone.getTracks().forEach((input) => { input.onended = null; input.stop(); });
        const senders = this.peer.getSenders().filter((sender) => sender.track?.kind === "audio");
        if (senders.length > 0) {
          await settleWithin(Promise.all(senders.map((sender) => sender.replaceTrack(track))), TEARDOWN_TIMEOUT_MS);
        }
      } catch {
        microphone.getTracks().forEach((input) => { input.onended = null; input.stop(); });
      }
    } else {
      microphone.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    }
    this.audio.pause();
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
