import { useEffect, useRef, type KeyboardEvent } from "react";
import { CloseIcon } from "../common";
import { VOICE_MAX_RECORDING_MS } from "../../hooks/useVoiceRecorder";
import type { ConversationComposerVoice } from "./types";

function formatElapsed(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function MicrophoneLevels({ stream }: { stream: MediaStream }) {
  const path = useRef<SVGPathElement>(null);

  useEffect(() => {
    if (!window.AudioContext || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let context: AudioContext | undefined;
    let frame = 0;
    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const levels = new Array<number>(27).fill(0);
      let last = 0;
      const draw = (time: number) => {
        frame = requestAnimationFrame(draw);
        if (time - last < 50) return;
        last = time;
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        levels.shift();
        levels.push(Math.min(12, 1 + Math.sqrt(peak) * 13));
        path.current?.setAttribute("d", levels.map((level, i) => `M${i * 6 + 2} ${14 - level}v${2 * level}`).join(""));
      };
      frame = requestAnimationFrame(draw);
    } catch {
      // The recorder can run even when Web Audio metering isn't supported.
    }
    return () => {
      cancelAnimationFrame(frame);
      void context?.close();
    };
  }, [stream]);

  return (
    <svg aria-hidden="true" className="max-w-full motion-reduce:hidden" width="160" height="28"
      viewBox="0 0 160 28" stroke="var(--wapp-primary)" strokeWidth="3" strokeLinecap="round">
      <path ref={path} />
    </svg>
  );
}

export function VoiceListeningPanel({ voice }: { voice: ConversationComposerVoice }) {
  const { status, elapsedMs, stream, error, canRetryTranscription } = voice;
  const panelRef = useRef<HTMLElement>(null);
  const listening = status === "listening";
  const failed = status === "error";
  const cancel = failed ? voice.dismissError : voice.cancel;
  const cancelLabel = failed ? "Dismiss voice input error" : "Cancel voice input";

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [status]);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();
    }
  }

  return (
    <div className="clanky-composer-dock">
      <section
        ref={panelRef}
        aria-label="Voice input"
        aria-busy={status === "requesting" || status === "transcribing"}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="clanky-composer-box clanky-composer-voice"
      >
        <button type="button" aria-label={cancelLabel} title={cancelLabel} onClick={cancel}>
          <CloseIcon size="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          {listening ? (
            <>
              <p>Listening · <span title={`Limit: ${formatElapsed(VOICE_MAX_RECORDING_MS)}`}>{formatElapsed(elapsedMs)}</span></p>
              {stream && <MicrophoneLevels stream={stream} />}
            </>
          ) : failed ? (
            <p role="alert" className="max-h-24 overflow-auto break-words text-sm text-red-600 dark:text-red-400">
              {error ?? "The recording could not be transcribed."}
            </p>
          ) : (
            <p role="status">{status === "requesting" ? "Requesting microphone…" : "Transcribing…"}</p>
          )}
        </div>
        {listening && (
          <button type="button" aria-label="Confirm recording" title="Confirm recording" onClick={voice.stop}>
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m4 12 5 5L20 6" />
            </svg>
          </button>
        )}
        {failed && (
          <button type="button" aria-label={canRetryTranscription ? "Retry transcription" : "Retry microphone"}
            onClick={() => void voice.retry()}>
            Retry
          </button>
        )}
      </section>
    </div>
  );
}
