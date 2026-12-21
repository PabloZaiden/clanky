/**
 * Brief synthesized Web Audio cues for Live Voice listening start and session close.
 * Uses an independent AudioContext so LiveVoiceBrowser teardown never clips the close cue.
 */

export type LiveVoiceCueKind = "start" | "close";

interface CueNote {
  offsetSeconds: number;
  frequencyHz: number;
  peakGain: number;
  attackSeconds: number;
  decaySeconds: number;
  harmonicRatio: number;
  harmonicGain: number;
}

const START_NOTES: readonly CueNote[] = [
  {
    offsetSeconds: 0,
    frequencyHz: 698.46, // F5
    peakGain: 0.18,
    attackSeconds: 0.008,
    decaySeconds: 0.095,
    harmonicRatio: 2,
    harmonicGain: 0.10,
  },
  {
    offsetSeconds: 0.068,
    frequencyHz: 1046.50, // C6
    peakGain: 0.16,
    attackSeconds: 0.008,
    decaySeconds: 0.115,
    harmonicRatio: 2,
    harmonicGain: 0.08,
  },
];

const CLOSE_NOTES: readonly CueNote[] = [
  {
    offsetSeconds: 0,
    frequencyHz: 783.99, // G5
    peakGain: 0.15,
    attackSeconds: 0.008,
    decaySeconds: 0.090,
    harmonicRatio: 2,
    harmonicGain: 0.08,
  },
  {
    offsetSeconds: 0.072,
    frequencyHz: 587.33, // D5
    peakGain: 0.14,
    attackSeconds: 0.008,
    decaySeconds: 0.120,
    harmonicRatio: 2,
    harmonicGain: 0.06,
  },
];

const SCHEDULE_LEAD_SECONDS = 0.01;
const STOP_TAIL_SECONDS = 0.02;
const MAX_RESUME_DELAY_MS = 500;
const IDLE_SUSPEND_BUFFER_MS = 350;

type AudioContextConstructor = typeof AudioContext;

let cueContext: AudioContext | null = null;
let cueSequence = 0;
let cuesCancelled = false;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;
const activeCueNodes = new Set<{ osc: OscillatorNode; gain: GainNode }>();

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof globalThis === "undefined") return null;
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: AudioContextConstructor };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

function getOrCreateCueContext(): AudioContext | null {
  if (cueContext && cueContext.state !== "closed") return cueContext;
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;
  try {
    cueContext = new AudioCtx();
    return cueContext;
  } catch {
    cueContext = null;
    return null;
  }
}

function cancelPendingSuspend(): void {
  if (suspendTimer !== undefined) {
    clearTimeout(suspendTimer);
    suspendTimer = undefined;
  }
}

function scheduleIdleSuspend(context: AudioContext, sequence: number, delayMs: number): void {
  cancelPendingSuspend();
  suspendTimer = setTimeout(() => {
    suspendTimer = undefined;
    if (cueSequence !== sequence || cueContext !== context || context.state !== "running") return;
    void context.suspend().catch(() => {});
  }, delayMs);
}

function stopActiveCueNodes(): void {
  for (const entry of activeCueNodes) {
    entry.osc.onended = null;
    try { entry.osc.stop(); } catch { /* Best-effort cleanup. */ }
    try { entry.osc.disconnect(); } catch { /* Best-effort cleanup. */ }
    try { entry.gain.disconnect(); } catch { /* Best-effort cleanup. */ }
  }
  activeCueNodes.clear();
}

function scheduleTone(
  context: AudioContext,
  startTime: number,
  frequencyHz: number,
  peakGain: number,
  attackSeconds: number,
  decaySeconds: number,
): void {
  const osc = context.createOscillator();
  const gain = context.createGain();
  const entry = { osc, gain };
  osc.type = "sine";
  osc.frequency.setValueAtTime(frequencyHz, startTime);
  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(peakGain, startTime + attackSeconds);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + attackSeconds + decaySeconds);
  osc.connect(gain);
  gain.connect(context.destination);
  activeCueNodes.add(entry);
  osc.onended = () => {
    activeCueNodes.delete(entry);
    try { osc.disconnect(); } catch { /* Best-effort cleanup. */ }
    try { gain.disconnect(); } catch { /* Best-effort cleanup. */ }
  };
  osc.start(startTime);
  osc.stop(startTime + attackSeconds + decaySeconds + STOP_TAIL_SECONDS);
}

function scheduleCueNotes(context: AudioContext, kind: LiveVoiceCueKind): number {
  const notes = kind === "start" ? START_NOTES : CLOSE_NOTES;
  const t0 = context.currentTime + SCHEDULE_LEAD_SECONDS;
  let maxDurationSeconds = 0;

  try {
    for (const note of notes) {
      const startTime = t0 + note.offsetSeconds;
      scheduleTone(
        context,
        startTime,
        note.frequencyHz,
        note.peakGain,
        note.attackSeconds,
        note.decaySeconds,
      );
      if (note.harmonicRatio > 0 && note.harmonicGain > 0) {
        scheduleTone(
          context,
          startTime,
          note.frequencyHz * note.harmonicRatio,
          note.peakGain * note.harmonicGain,
          note.attackSeconds,
          note.decaySeconds * 0.7,
        );
      }
      const noteEnd = note.offsetSeconds + note.attackSeconds + note.decaySeconds + STOP_TAIL_SECONDS;
      if (noteEnd > maxDurationSeconds) maxDurationSeconds = noteEnd;
    }
  } catch {
    return 0;
  }

  return Math.ceil((SCHEDULE_LEAD_SECONDS + maxDurationSeconds) * 1000);
}

/**
 * Unlocks or resumes the dedicated cue AudioContext inside a user gesture
 * so later async start or remote close cues can play reliably.
 */
export function primeLiveVoiceCues(): void {
  const sequence = ++cueSequence;
  cuesCancelled = false;
  cancelPendingSuspend();
  const context = getOrCreateCueContext();
  if (!context) return;
  if (context.state === "suspended") {
    void context.resume()
      .then(() => {
        if (cuesCancelled && cueSequence > sequence && cueContext === context && context.state === "running") {
          void context.suspend().catch(() => {});
        }
      })
      .catch(() => {});
  }
}

export function playLiveVoiceCue(kind: LiveVoiceCueKind): void {
  const sequence = ++cueSequence;
  cuesCancelled = false;
  cancelPendingSuspend();
  const context = getOrCreateCueContext();
  if (!context) return;

  const requestedAt = Date.now();
  const playNow = (): void => {
    if (cueSequence !== sequence || cueContext !== context || context.state !== "running") return;
    const durationMs = scheduleCueNotes(context, kind);
    if (kind === "close" && durationMs > 0) {
      scheduleIdleSuspend(context, sequence, durationMs + IDLE_SUSPEND_BUFFER_MS);
    }
  };

  if (context.state === "running") {
    playNow();
    return;
  }

  if (context.state === "suspended") {
    void context.resume()
      .then(() => {
        if (cuesCancelled && cueSequence > sequence && cueContext === context && context.state === "running") {
          void context.suspend().catch(() => {});
          return;
        }
        if (Date.now() - requestedAt <= MAX_RESUME_DELAY_MS) {
          playNow();
        }
      })
      .catch(() => {});
  }
}

export function playLiveVoiceStartCue(): void {
  playLiveVoiceCue("start");
}

export function playLiveVoiceCloseCue(): void {
  playLiveVoiceCue("close");
}

/**
 * Invalidates pending cues, stops scheduled cue audio, and suspends the cue
 * AudioContext for silent teardown paths such as pagehide or unmount.
 */
export function cancelLiveVoiceCues(): void {
  cueSequence += 1;
  cuesCancelled = true;
  cancelPendingSuspend();
  stopActiveCueNodes();
  if (cueContext && cueContext.state !== "closed") {
    void cueContext.suspend().catch(() => {});
  }
}
