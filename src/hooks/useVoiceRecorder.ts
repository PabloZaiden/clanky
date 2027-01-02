import { useCallback, useEffect, useRef, useState } from "react";
import { getVoiceAudioExtension } from "@/shared";
import { apiRequest } from "../lib/api-client";
import { getErrorName, isAbortError } from "../lib/request-lifecycle";
import { acquireVoiceAudio } from "../lib/voice-audio-ownership";

export const VOICE_MAX_RECORDING_MS = 10 * 60 * 1_000;
const VOICE_RECORDING_MAX_BYTES = 20 * 1024 * 1024;

export type VoiceRecorderStatus =
  | "idle"
  | "requesting"
  | "listening"
  | "transcribing"
  | "error";

export type VoiceTranscriptAction = "draft" | "send" | "create_draft" | "send_as_side_chat";

interface UseVoiceRecorderOptions {
  enabled: boolean;
  canStart?: () => boolean;
  onTranscript: (text: string, action: VoiceTranscriptAction) => void;
}

export interface UseVoiceRecorderResult {
  status: VoiceRecorderStatus;
  stream: MediaStream | null;
  elapsedMs: number;
  error: string | null;
  canRetryTranscription: boolean;
  start: () => Promise<void>;
  retry: () => Promise<void>;
  stop: () => void;
  stopAndSend: () => void;
  stopAndCreateDraft: () => void;
  stopAndSendAsSideChat: () => void;
  cancel: () => void;
  dismissError: () => void;
}

function getRecordingMimeType(): string {
  if (typeof MediaRecorder === "undefined") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? "";
}

function getRecordingErrorMessage(error: unknown): string {
  switch (getErrorName(error)) {
    case "NotAllowedError":
      return "Microphone access was blocked or is unavailable. Check your browser or device permissions, then try again.";
    case "NotReadableError":
    case "AbortError":
      return "The microphone is temporarily unavailable. Try again.";
    case "SecurityError":
      return "Microphone access is blocked by browser or device settings. Check permissions and try again.";
    default:
      return String(error);
  }
}

export function useVoiceRecorder({
  enabled,
  canStart,
  onTranscript,
}: UseVoiceRecorderOptions): UseVoiceRecorderResult {
  const [status, setStatus] = useState<VoiceRecorderStatus>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [canRetryTranscription, setCanRetryTranscription] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const generationRef = useRef(0);
  const startLockGenerationRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const retainedAudioRef = useRef<Blob | null>(null);
  const pendingActionRef = useRef<VoiceTranscriptAction>("draft");
  const stopRequestedRef = useRef(false);
  const recordedBytesRef = useRef(0);
  const recordingErrorRef = useRef<string | null>(null);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onTranscriptRef = useRef(onTranscript);
  const canStartRef = useRef(canStart);
  const releaseAudioRef = useRef<(() => void) | null>(null);
  const releaseOwnership = useCallback((expected = releaseAudioRef.current): void => {
    expected?.();
    if (releaseAudioRef.current === expected) releaseAudioRef.current = null;
  }, []);

  const releaseStartLock = useCallback((generation: number): void => {
    if (startLockGenerationRef.current === generation) {
      startLockGenerationRef.current = null;
    }
  }, []);

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
    canStartRef.current = canStart;
  }, [canStart, onTranscript]);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopStream = useCallback((): void => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const clearRecorder = useCallback((): void => {
    recorderRef.current = null;
    chunksRef.current = [];
    recordedBytesRef.current = 0;
    clearTimer();
    stopStream();
  }, [clearTimer, stopStream]);

  const fail = useCallback((message: string): void => {
    clearRecorder();
    releaseOwnership();
    if (!mountedRef.current) {
      return;
    }
    setError(message);
    setStatus("error");
  }, [clearRecorder, releaseOwnership]);

  const transcribeAudio = useCallback(async (audio: Blob): Promise<void> => {
    try { releaseAudioRef.current ??= acquireVoiceAudio("talk"); }
    catch (error) { fail(String(error)); return; }
    const release = releaseAudioRef.current;
    if (audio.size <= 0) {
      pendingActionRef.current = "draft";
      retainedAudioRef.current = null;
      setCanRetryTranscription(false);
      fail("No audio was captured.");
      return;
    }
    if (audio.size > VOICE_RECORDING_MAX_BYTES) {
      pendingActionRef.current = "draft";
      retainedAudioRef.current = null;
      setCanRetryTranscription(false);
      fail("The recording exceeds the 20 MB limit.");
      return;
    }

    const controller = new AbortController();
    requestControllerRef.current = controller;
    setError(null);
    setStatus("transcribing");
    try {
      const form = new FormData();
      const mimeType = audio.type || "audio/webm";
      const filename = `clanky-voice-recording.${getVoiceAudioExtension(mimeType)}`;
      form.append("file", new File([audio], filename, {
        type: mimeType,
      }));
      const result = await apiRequest<{ text: string }>("/api/voice/transcribe", {
        method: "POST",
        body: form,
        signal: controller.signal,
        action: "Transcribe recording",
        fallbackMessage: "Failed to transcribe recording",
      });
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      const text = result.text.trim();
      if (!text) {
        fail("No speech was detected in the recording.");
        return;
      }
      const action = pendingActionRef.current;
      pendingActionRef.current = "draft";
      retainedAudioRef.current = null;
      setCanRetryTranscription(false);
      setError(null);
      setStatus("idle");
      onTranscriptRef.current(text, action);
    } catch (transcriptionError) {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      fail(isAbortError(transcriptionError)
        ? "Transcription was interrupted."
        : transcriptionError instanceof Error ? transcriptionError.message : String(transcriptionError));
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null;
      }
      releaseOwnership(release);
    }
  }, [fail, releaseOwnership]);

  const finalizeRecording = useCallback((recorder: MediaRecorder): void => {
    if (recorderRef.current !== recorder) {
      return;
    }
    stopRequestedRef.current = false;
    const chunks = chunksRef.current;
    const mimeType = recorder?.mimeType ?? "audio/webm";
    const recordingError = recordingErrorRef.current;
    clearRecorder();
    recordingErrorRef.current = null;
    if (recordingError) {
      pendingActionRef.current = "draft";
      releaseOwnership();
      retainedAudioRef.current = null;
      if (mountedRef.current) {
        setElapsedMs(0);
        setCanRetryTranscription(false);
        setError(recordingError);
        setStatus("error");
      }
      return;
    }
    if (!mountedRef.current) {
      pendingActionRef.current = "draft";
      releaseOwnership();
      return;
    }
    const audio = new Blob(chunks, { type: mimeType || "audio/webm" });
    retainedAudioRef.current = audio.size > 0 && audio.size <= VOICE_RECORDING_MAX_BYTES
      ? audio
      : null;
    setCanRetryTranscription(retainedAudioRef.current !== null);
    void transcribeAudio(audio);
  }, [clearRecorder, transcribeAudio, releaseOwnership]);

  const stopWithAction = useCallback((action: VoiceTranscriptAction): void => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive" || stopRequestedRef.current) {
      return;
    }
    stopRequestedRef.current = true;
    pendingActionRef.current = action;
    setStatus("transcribing");
    recorder.stop();
  }, []);

  const stop = useCallback((): void => {
    stopWithAction("draft");
  }, [stopWithAction]);

  const stopAndSend = useCallback((): void => {
    stopWithAction("send");
  }, [stopWithAction]);

  const stopAndCreateDraft = useCallback((): void => {
    stopWithAction("create_draft");
  }, [stopWithAction]);

  const stopAndSendAsSideChat = useCallback((): void => {
    stopWithAction("send_as_side_chat");
  }, [stopWithAction]);

  const cancel = useCallback((): void => {
    generationRef.current += 1;
    startLockGenerationRef.current = null;
    stopRequestedRef.current = false;
    pendingActionRef.current = "draft";
    recordingErrorRef.current = null;
    requestControllerRef.current?.abort();
    retainedAudioRef.current = null;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    }
    clearRecorder();
    releaseOwnership();
    if (mountedRef.current) {
      setStatus("idle");
      setCanRetryTranscription(false);
      setError(null);
      setElapsedMs(0);
    }
  }, [clearRecorder, releaseOwnership]);

  const start = useCallback(async (): Promise<void> => {
    if (
      startLockGenerationRef.current !== null
      || (status !== "idle" && status !== "error")
    ) {
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    startLockGenerationRef.current = generation;
    stopRequestedRef.current = false;
    pendingActionRef.current = "draft";
    retainedAudioRef.current = null;
    setCanRetryTranscription(false);
    if (!enabled) {
      releaseStartLock(generation);
      setError("Voice transcription is not configured and validated.");
      setStatus("error");
      return;
    }
    if (canStartRef.current && !canStartRef.current()) {
      releaseStartLock(generation);
      setError("The message editor is unavailable.");
      setStatus("error");
      return;
    }
    if (
      typeof navigator === "undefined"
      || !navigator.mediaDevices?.getUserMedia
      || typeof MediaRecorder === "undefined"
    ) {
      releaseStartLock(generation);
      setError("This browser does not support audio recording.");
      setStatus("error");
      return;
    }

    setError(null);
    setElapsedMs(0);
    setStatus("requesting");
    recordingErrorRef.current = null;
    chunksRef.current = [];
    recordedBytesRef.current = 0;
    let release: (() => void) | null = null;
    try {
      release = acquireVoiceAudio("talk");
      releaseAudioRef.current = release;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current || generationRef.current !== generation) {
        stream.getTracks().forEach((track) => track.stop());
        releaseStartLock(generation);
        releaseOwnership(release);
        return;
      }
      streamRef.current = stream;
      const mimeType = getRecordingMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;
      releaseStartLock(generation);
      startedAtRef.current = Date.now();
      recorder.ondataavailable = (event: BlobEvent) => {
        if (recorderRef.current !== recorder) {
          return;
        }
        if (event.data.size > 0) {
          if (recordedBytesRef.current + event.data.size > VOICE_RECORDING_MAX_BYTES) {
            recordingErrorRef.current = "The recording exceeds the 20 MB limit.";
            try {
              if (recorder.state !== "inactive") {
                recorder.stop();
              }
            } catch {
              fail("The recording exceeds the 20 MB limit.");
            }
            return;
          }
          recordedBytesRef.current += event.data.size;
          chunksRef.current.push(event.data);
        }
      };
      recorder.onerror = () => {
        if (recorderRef.current !== recorder) {
          return;
        }
        const message = "The browser could not record audio.";
        recordingErrorRef.current = message;
        try {
          if (recorder.state !== "inactive") {
            recorder.stop();
            return;
          }
        } catch {
          // Fall through to the explicit error state if stopping the recorder fails.
        }
        fail(message);
      };
      recorder.onstop = () => finalizeRecording(recorder);
      recorder.start(1_000);
      setStatus("listening");
      timerRef.current = window.setInterval(() => {
        const nextElapsed = Date.now() - startedAtRef.current;
        setElapsedMs(Math.min(nextElapsed, VOICE_MAX_RECORDING_MS));
        if (nextElapsed >= VOICE_MAX_RECORDING_MS) {
          stop();
        }
      }, 1_000);
    } catch (recordingError) {
      if (generationRef.current !== generation || !mountedRef.current) {
        releaseStartLock(generation);
        return;
      }
      releaseStartLock(generation);
      clearRecorder();
      releaseOwnership(release);
      setError(getRecordingErrorMessage(recordingError));
      setStatus("error");
    }
  }, [clearRecorder, enabled, fail, finalizeRecording, releaseStartLock, status, stop, releaseOwnership]);

  const retry = useCallback(async (): Promise<void> => {
    if (requestControllerRef.current) {
      return;
    }
    const audio = retainedAudioRef.current;
    if (audio) {
      await transcribeAudio(audio);
      return;
    }
    await start();
  }, [start, transcribeAudio]);

  const dismissError = useCallback((): void => {
    if (status === "error") {
      pendingActionRef.current = "draft";
      retainedAudioRef.current = null;
      setCanRetryTranscription(false);
      setStatus("idle");
      setError(null);
      setElapsedMs(0);
    }
  }, [status]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancel();
    };
  }, [cancel]);

  return {
    status,
    stream: status === "listening" ? streamRef.current : null,
    elapsedMs,
    error,
    canRetryTranscription,
    start,
    retry,
    stop,
    stopAndSend,
    stopAndCreateDraft,
    stopAndSendAsSideChat,
    cancel,
    dismissError,
  };
}
