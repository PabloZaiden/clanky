import { useEffect, useRef, type KeyboardEvent } from "react";
import { CloseIcon } from "../common";
import { ArrowUpIcon } from "../common/Icons";
import { VOICE_MAX_RECORDING_MS, type UseVoiceRecorderResult } from "../../hooks/useVoiceRecorder";
import { ComposerSendButton } from "./composer-send-button";

function formatElapsed(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const WAVEFORM_HEIGHT = 28;
const WAVEFORM_CENTER_Y = WAVEFORM_HEIGHT / 2;
const WAVEFORM_BAR_STROKE = 3;
const WAVEFORM_BAR_OFFSET = 2;
const WAVEFORM_BAR_STEP = 6;

function getWaveformBarCount(width: number): number {
  if (width < WAVEFORM_BAR_OFFSET * 2) return 0;
  return Math.floor((width - WAVEFORM_BAR_OFFSET * 2) / WAVEFORM_BAR_STEP) + 1;
}

function MicrophoneLevels({ stream }: { stream: MediaStream }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !window.AudioContext || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let context: AudioContext | undefined;
    let frame = 0;
    let observer: ResizeObserver | undefined;
    const history: number[] = [];
    let barCount = 0;
    let maxBarCount = 0;

    const renderPath = () => {
      const target = pathRef.current;
      if (!target) return;
      if (barCount <= 0) {
        target.setAttribute("d", "");
        return;
      }
      const pad = Math.max(0, barCount - history.length);
      const start = Math.max(0, history.length - barCount);
      let d = "";
      for (let i = 0; i < barCount; i++) {
        const level = i < pad ? 0 : history[start + (i - pad)]!;
        d += `M${i * WAVEFORM_BAR_STEP + WAVEFORM_BAR_OFFSET} ${WAVEFORM_CENTER_Y - level}v${2 * level}`;
      }
      target.setAttribute("d", d);
    };

    const syncSize = (measuredWidth: number) => {
      const width = Number.isFinite(measuredWidth) && measuredWidth > 0 ? measuredWidth : 0;
      const nextBarCount = getWaveformBarCount(width);
      if (width > 0) {
        svg.setAttribute("viewBox", `0 0 ${width} ${WAVEFORM_HEIGHT}`);
      }
      if (nextBarCount > maxBarCount) maxBarCount = nextBarCount;
      if (nextBarCount !== barCount) {
        barCount = nextBarCount;
        renderPath();
      }
    };

    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);

      syncSize(svg.getBoundingClientRect().width);
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect.width ?? svg.getBoundingClientRect().width;
          syncSize(width);
        });
        observer.observe(svg);
      }

      let last = 0;
      const draw = (time: number) => {
        frame = requestAnimationFrame(draw);
        if (time - last < 50) return;
        last = time;
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        history.push(Math.min(12, 1 + Math.sqrt(peak) * 13));
        const cap = Math.max(maxBarCount, 64);
        if (history.length > cap) {
          history.splice(0, history.length - cap);
        }
        renderPath();
      };
      frame = requestAnimationFrame(draw);
    } catch {
      // The recorder can run even when Web Audio metering isn't supported.
    }
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      void context?.close();
    };
  }, [stream]);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      className="block w-full motion-reduce:hidden"
      height={WAVEFORM_HEIGHT}
      preserveAspectRatio="xMinYMid meet"
      stroke="var(--wapp-primary)"
      strokeWidth={WAVEFORM_BAR_STROKE}
      strokeLinecap="round"
    >
      <path ref={pathRef} />
    </svg>
  );
}

export interface VoiceListeningPanelProps {
  voice: UseVoiceRecorderResult;
  sendLabel?: string;
  sendDisabled?: boolean;
  onCreateDraft?: () => void;
  onSendAsSideChat?: () => void;
}

export function VoiceListeningPanel({
  voice,
  sendLabel = "Send",
  sendDisabled = false,
  onCreateDraft,
  onSendAsSideChat,
}: VoiceListeningPanelProps) {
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
    } else if (
      listening
      && !sendDisabled
      && event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && event.key === "Enter"
      && onSendAsSideChat
    ) {
      event.preventDefault();
      onSendAsSideChat();
    } else if (listening && !sendDisabled && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      voice.stopAndSend();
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
          <div className="clanky-composer-voice-actions">
            <button
              type="button"
              aria-label="Stop and transcribe"
              title="Stop and transcribe"
              onClick={voice.stop}
            >
              <span className="clanky-composer-submit clanky-composer-submit-secondary" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 20 20">
                  <rect x="4" y="4" width="12" height="12" rx="2" fill="currentColor" />
                </svg>
              </span>
            </button>
            <ComposerSendButton
              disabled={sendDisabled}
              empty={false}
              label={sendLabel}
              onPress={voice.stopAndSend}
              onCreateDraft={onCreateDraft}
              onSendAsSideChat={onSendAsSideChat}
            >
              <ArrowUpIcon size="h-5 w-5" />
            </ComposerSendButton>
          </div>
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
