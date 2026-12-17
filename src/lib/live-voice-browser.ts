/**
 * Browser-owned microphone, WebRTC media and deterministic media disposal.
 */

import type { LiveVoiceCallState, LiveVoiceSessionResponse } from "@/shared";
import { getClankyClientId } from "./clanky-client-id";
import { parseApiError } from "./api-error";
import { appFetch } from "./public-path";
import type { ControlClientContext } from "@/shared/control-interactions";
import { createLogger } from "@pablozaiden/webapp/web";

const log = createLogger("live-voice-browser");
const CONNECT_FETCH_TIMEOUT_MS = 30_000;
const TEARDOWN_TIMEOUT_MS = 1_500;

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
    failure: (message: string) => void;
    closed: () => void;
  }) {
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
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
        if (event.type === "session.started") { ready.resolve(); return; }
        if (event.type === "session.paused") { this.update.paused(true); return; }
        if (event.type === "session.resumed") { ready.resolve(); this.update.paused(false); return; }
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
    this.remoteStream = undefined;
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
    clearInterval(this.volumeTimer);
    try { await this.releaseMicrophone(); }
    finally {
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
